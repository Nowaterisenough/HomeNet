use crate::config::{add_log, normalize_reverse_proxy_protocol, ReverseProxyRule};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fmt;
use std::fs;
use std::sync::Arc;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;
use tokio_rustls::rustls::server::{ClientHello, ResolvesServerCert};
use tokio_rustls::rustls::sign::CertifiedKey;
use tokio_rustls::rustls::{self, ServerConfig};
use tokio_rustls::TlsAcceptor;

const MAX_HTTP_HEADER_SIZE: usize = 64 * 1024;
const MAX_TLS_CLIENT_HELLO_SIZE: usize = 64 * 1024;

struct ActiveListener {
    task: tokio::task::JoinHandle<()>,
    config: watch::Sender<ListenerConfig>,
}

impl Drop for ActiveListener {
    fn drop(&mut self) {
        self.task.abort();
    }
}

#[derive(Clone)]
struct ListenerConfig {
    routes: Arc<[RouteRule]>,
    tls: Option<TlsAcceptor>,
}

#[derive(Debug, Clone)]
struct LoadedCertificate {
    fingerprint: [u8; 32],
    key: Arc<CertifiedKey>,
}

impl PartialEq for LoadedCertificate {
    fn eq(&self, other: &Self) -> bool {
        self.fingerprint == other.fingerprint
    }
}

#[derive(Debug, PartialEq)]
struct RouteRule {
    id: String,
    domain: String,
    backend_ip: String,
    backend_port: u16,
    tls: String,
    certificate_path: String,
    private_key_path: String,
    remark: String,
    certificate: Option<LoadedCertificate>,
}

#[derive(Clone)]
pub struct ReverseProxyApplyResult {
    pub rule_id: String,
    pub status: String,
}

pub struct ReverseProxyManager {
    active: HashMap<String, ActiveListener>,
}

fn format_socket_endpoint(host: &str, port: u16, default_host: &str) -> String {
    let normalized = if host.trim().is_empty() {
        default_host
    } else {
        host.trim()
    };
    if normalized.contains(':') && !normalized.starts_with('[') {
        format!("[{}]:{}", normalized, port)
    } else {
        format!("{}:{}", normalized, port)
    }
}

fn rule_label(rule: &ReverseProxyRule) -> String {
    if rule.remark.trim().is_empty() {
        rule.domain.trim().to_string()
    } else {
        rule.remark.trim().to_string()
    }
}

fn rule_to_route(rule: &ReverseProxyRule) -> RouteRule {
    RouteRule {
        id: rule.id.clone(),
        domain: normalize_domain(&rule.domain),
        backend_ip: rule.backend_ip.trim().to_string(),
        backend_port: rule.backend_port,
        tls: rule.tls.trim().to_ascii_lowercase(),
        certificate_path: rule.certificate_path.trim().to_string(),
        private_key_path: rule.private_key_path.trim().to_string(),
        remark: rule_label(rule),
        certificate: None,
    }
}

fn listener_key(rule: &ReverseProxyRule) -> String {
    let protocol = normalize_reverse_proxy_protocol(&rule.protocol);
    let mode = listener_mode(&protocol, &rule.tls);
    let listen_addr = if rule.listen_addr.trim().is_empty() {
        "::"
    } else {
        rule.listen_addr.trim()
    };
    format!("{}|{}|{}|{}", protocol, mode, listen_addr, rule.listen_port)
}

fn rule_requires_local_certificate(tls: &str) -> bool {
    matches!(tls.trim().to_ascii_lowercase().as_str(), "auto" | "manual")
}

fn listener_mode(protocol: &str, tls: &str) -> String {
    if protocol == "HTTPS" && rule_requires_local_certificate(tls) {
        "https-terminate".to_string()
    } else if protocol == "HTTPS" {
        "https-passthrough".to_string()
    } else {
        "http".to_string()
    }
}

fn route_matches(rule_domain: &str, host: &str) -> bool {
    if rule_domain == host {
        return true;
    }
    let Some(suffix) = rule_domain.strip_prefix("*.") else {
        return false;
    };
    host.ends_with(suffix) && host.len() > suffix.len()
}

fn normalize_domain(value: &str) -> String {
    let mut normalized = value.trim().trim_end_matches('.').to_ascii_lowercase();
    if normalized.starts_with('[') {
        if let Some(end) = normalized.find(']') {
            normalized = normalized[1..end].to_string();
        }
    } else if let Some((host, port)) = normalized.rsplit_once(':') {
        if !host.contains(':') && port.chars().all(|ch| ch.is_ascii_digit()) {
            normalized = host.to_string();
        }
    }
    normalized
}

struct RouteCertResolver {
    entries: Vec<(String, Arc<CertifiedKey>)>,
    fallback: Option<Arc<CertifiedKey>>,
}

impl fmt::Debug for RouteCertResolver {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RouteCertResolver")
            .field(
                "domains",
                &self
                    .entries
                    .iter()
                    .map(|(domain, _)| domain)
                    .collect::<Vec<_>>(),
            )
            .finish()
    }
}

impl ResolvesServerCert for RouteCertResolver {
    fn resolve(&self, client_hello: ClientHello<'_>) -> Option<Arc<CertifiedKey>> {
        let Some(server_name) = client_hello.server_name().map(normalize_domain) else {
            return self.fallback.clone();
        };
        self.entries
            .iter()
            .find(|(domain, _)| route_matches(domain, &server_name))
            .map(|(_, key)| key.clone())
            .or_else(|| self.fallback.clone())
    }
}

fn load_certificate(
    route: &RouteRule,
    previous: Option<&LoadedCertificate>,
) -> Result<LoadedCertificate, String> {
    let chain = fs::read(&route.certificate_path).map_err(|e| format!("读取证书失败：{e}"))?;
    let key = fs::read(&route.private_key_path).map_err(|e| format!("读取私钥失败：{e}"))?;
    let fingerprint: [u8; 32] = Sha256::new()
        .chain_update(Sha256::digest(&chain))
        .chain_update(Sha256::digest(&key))
        .finalize()
        .into();
    if let Some(cached) = previous.filter(|cert| cert.fingerprint == fingerprint) {
        return Ok(cached.clone());
    }
    let chain = rustls_pemfile::certs(&mut chain.as_slice())
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("解析证书失败：{e}"))?;
    let key = rustls_pemfile::private_key(&mut key.as_slice())
        .map_err(|e| format!("解析私钥失败：{e}"))?
        .ok_or_else(|| "未找到私钥".to_string())?;
    let key = CertifiedKey::from_der(chain, key, &rustls::crypto::ring::default_provider())
        .map_err(|e| format!("加载证书失败：{e}"))?;
    key.keys_match()
        .map_err(|e| format!("证书和私钥不匹配：{e}"))?;
    Ok(LoadedCertificate {
        fingerprint,
        key: Arc::new(key),
    })
}

// Read and validate both files as one snapshot. A partially written renewal must
// not take down the last working certificate or other domains on this listener.
fn prepare_tls_routes(
    mut routes: Vec<RouteRule>,
    previous: Option<Arc<[RouteRule]>>,
) -> (Vec<RouteRule>, HashMap<String, &'static str>) {
    let mut errors = HashMap::new();
    routes.retain_mut(|route| {
        let cached = previous
            .as_deref()
            .unwrap_or_default()
            .iter()
            .find(|old| {
                old.id == route.id
                    && old.domain == route.domain
                    && old.certificate_path == route.certificate_path
                    && old.private_key_path == route.private_key_path
            })
            .and_then(|old| old.certificate.as_ref());
        match load_certificate(route, cached) {
            Ok(cert) => route.certificate = Some(cert),
            Err(error) => {
                let missing = !std::path::Path::new(&route.certificate_path).exists()
                    || !std::path::Path::new(&route.private_key_path).exists();
                errors.insert(
                    route.id.clone(),
                    if missing {
                        "证书缺失"
                    } else {
                        "证书错误"
                    },
                );
                crate::config::add_service_log(
                    format!("proxy:{}", route.id),
                    "warn",
                    "反代",
                    &format!("{} 证书加载失败：{error}", route.domain),
                );
                route.certificate = cached.cloned();
            }
        }
        route.certificate.is_some()
    });
    (routes, errors)
}

fn build_tls_acceptor(routes: &[RouteRule]) -> Result<TlsAcceptor, String> {
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let entries: Vec<_> = routes
        .iter()
        .filter_map(|route| {
            Some((
                route.domain.clone(),
                route.certificate.as_ref()?.key.clone(),
            ))
        })
        .collect();
    let fallback = entries.first().map(|(_, key)| key.clone());

    let resolver = RouteCertResolver { entries, fallback };
    let config = ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| format!("初始化 TLS 协议失败: {}", e))?
        .with_no_client_auth()
        .with_cert_resolver(Arc::new(resolver));
    Ok(TlsAcceptor::from(Arc::new(config)))
}

fn find_route<'a>(routes: &'a [RouteRule], host: &str) -> Option<&'a RouteRule> {
    let host = normalize_domain(host);
    routes
        .iter()
        .find(|rule| route_matches(&rule.domain, &host))
}

fn find_http_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4)
        .position(|window| window == b"\r\n\r\n")
        .map(|index| index + 4)
}

fn extract_http_host(buf: &[u8], header_end: usize) -> Option<String> {
    let headers = std::str::from_utf8(&buf[..header_end]).ok()?;
    headers.lines().find_map(|line| {
        let (name, value) = line.split_once(':')?;
        if name.eq_ignore_ascii_case("host") {
            Some(value.trim().to_string())
        } else {
            None
        }
    })
}

async fn read_http_preamble<S>(stream: &mut S) -> Result<(Vec<u8>, String), String>
where
    S: AsyncRead + Unpin,
{
    let mut buf = Vec::with_capacity(4096);
    let mut chunk = [0_u8; 4096];

    loop {
        let size = stream
            .read(&mut chunk)
            .await
            .map_err(|e| format!("read HTTP request failed: {}", e))?;
        if size == 0 {
            return Err("client closed before sending HTTP headers".to_string());
        }
        buf.extend_from_slice(&chunk[..size]);
        if buf.len() > MAX_HTTP_HEADER_SIZE {
            return Err("HTTP headers are too large".to_string());
        }
        if let Some(header_end) = find_http_header_end(&buf) {
            let host = extract_http_host(&buf, header_end)
                .ok_or_else(|| "missing Host header".to_string())?;
            return Ok((buf, host));
        }
    }
}

async fn read_tls_preamble(stream: &mut TcpStream) -> Result<(Vec<u8>, String), String> {
    let mut buf = Vec::with_capacity(4096);
    let mut chunk = [0_u8; 4096];

    loop {
        let size = stream
            .read(&mut chunk)
            .await
            .map_err(|e| format!("read TLS ClientHello failed: {}", e))?;
        if size == 0 {
            return Err("client closed before sending TLS ClientHello".to_string());
        }
        buf.extend_from_slice(&chunk[..size]);
        if buf.len() > MAX_TLS_CLIENT_HELLO_SIZE {
            return Err("TLS ClientHello is too large".to_string());
        }
        if buf.len() >= 5 {
            if buf[0] != 0x16 {
                return Err("first TLS record is not a handshake".to_string());
            }
            let record_len = u16::from_be_bytes([buf[3], buf[4]]) as usize;
            let required = 5 + record_len;
            if required > MAX_TLS_CLIENT_HELLO_SIZE {
                return Err("TLS ClientHello record is too large".to_string());
            }
            if buf.len() >= required {
                let sni = extract_tls_sni(&buf[..required])
                    .ok_or_else(|| "TLS ClientHello does not contain SNI".to_string())?;
                return Ok((buf, sni));
            }
        }
    }
}

fn take_u8(data: &[u8], pos: &mut usize) -> Option<u8> {
    let value = *data.get(*pos)?;
    *pos += 1;
    Some(value)
}

fn take_u16(data: &[u8], pos: &mut usize) -> Option<u16> {
    let bytes = [*data.get(*pos)?, *data.get(*pos + 1)?];
    *pos += 2;
    Some(u16::from_be_bytes(bytes))
}

fn skip(data: &[u8], pos: &mut usize, len: usize) -> Option<()> {
    if *pos + len > data.len() {
        return None;
    }
    *pos += len;
    Some(())
}

fn extract_tls_sni(data: &[u8]) -> Option<String> {
    if data.len() < 9 || data[0] != 0x16 {
        return None;
    }
    let record_len = u16::from_be_bytes([data[3], data[4]]) as usize;
    if data.len() < 5 + record_len {
        return None;
    }

    let mut pos = 5;
    if take_u8(data, &mut pos)? != 0x01 {
        return None;
    }
    let handshake_len = ((take_u8(data, &mut pos)? as usize) << 16)
        | ((take_u8(data, &mut pos)? as usize) << 8)
        | (take_u8(data, &mut pos)? as usize);
    let handshake_end = pos.checked_add(handshake_len)?.min(5 + record_len);

    skip(data, &mut pos, 2)?;
    skip(data, &mut pos, 32)?;

    let session_id_len = take_u8(data, &mut pos)? as usize;
    skip(data, &mut pos, session_id_len)?;

    let cipher_suites_len = take_u16(data, &mut pos)? as usize;
    skip(data, &mut pos, cipher_suites_len)?;

    let compression_len = take_u8(data, &mut pos)? as usize;
    skip(data, &mut pos, compression_len)?;

    let extensions_len = take_u16(data, &mut pos)? as usize;
    let extensions_end = pos.checked_add(extensions_len)?.min(handshake_end);

    while pos + 4 <= extensions_end {
        let extension_type = take_u16(data, &mut pos)?;
        let extension_len = take_u16(data, &mut pos)? as usize;
        let extension_end = pos.checked_add(extension_len)?;
        if extension_end > extensions_end {
            return None;
        }

        if extension_type == 0 {
            let mut sni_pos = pos;
            let list_len = take_u16(data, &mut sni_pos)? as usize;
            let list_end = sni_pos.checked_add(list_len)?;
            while sni_pos + 3 <= list_end && list_end <= extension_end {
                let name_type = take_u8(data, &mut sni_pos)?;
                let name_len = take_u16(data, &mut sni_pos)? as usize;
                let name_end = sni_pos.checked_add(name_len)?;
                if name_end > list_end {
                    return None;
                }
                if name_type == 0 {
                    return std::str::from_utf8(&data[sni_pos..name_end])
                        .ok()
                        .map(normalize_domain);
                }
                sni_pos = name_end;
            }
        }

        pos = extension_end;
    }

    None
}

async fn send_http_response<S>(mut stream: S, status: &str, body: &str)
where
    S: AsyncWrite + Unpin,
{
    let response = format!(
        "HTTP/1.1 {}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\n\r\n{}",
        status,
        body.len(),
        body
    );
    let _ = stream.write_all(response.as_bytes()).await;
}

async fn relay_to_backend<S>(mut client: S, initial_bytes: Vec<u8>, route: &RouteRule, source: &str)
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let backend_addr = format_socket_endpoint(&route.backend_ip, route.backend_port, "");
    let mut backend = match TcpStream::connect(&backend_addr).await {
        Ok(stream) => stream,
        Err(e) => {
            crate::config::add_service_log(format!("proxy:{}", route.id),
                "error",
                "反代",
                &format!(
                    "reverse proxy [{}] connect backend {} failed: {}",
                    route.remark, backend_addr, e
                ),
            );
            if source != "HTTPS-PASSTHROUGH" {
                send_http_response(client, "502 Bad Gateway", "backend unavailable").await;
            }
            return;
        }
    };

    if let Err(e) = backend.write_all(&initial_bytes).await {
        crate::config::add_service_log(format!("proxy:{}", route.id),
            "debug",
            "反代",
            &format!(
                "reverse proxy [{}] write preamble failed: {}",
                route.remark, e
            ),
        );
        return;
    }

    drop(initial_bytes);
    if let Err(e) = tokio::io::copy_bidirectional(&mut client, &mut backend).await {
        crate::config::add_service_log(format!("proxy:{}", route.id),
            "debug",
            "反代",
            &format!(
                "reverse proxy [{}] relay ended with error: {}",
                route.remark, e
            ),
        );
    }
}

async fn handle_http_stream<S>(mut client: S, routes: Arc<[RouteRule]>, source: &str)
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let (preamble, host) = match read_http_preamble(&mut client).await {
        Ok(value) => value,
        Err(e) => {
            send_http_response(client, "400 Bad Request", &e).await;
            return;
        }
    };

    let Some(route) = find_route(&routes, &host) else {
        send_http_response(client, "404 Not Found", "no reverse proxy rule for host").await;
        return;
    };

    relay_to_backend(client, preamble, route, source).await;
}

async fn handle_http_client(client: TcpStream, routes: Arc<[RouteRule]>) {
    handle_http_stream(client, routes, "HTTP").await;
}

async fn handle_https_client(mut client: TcpStream, routes: Arc<[RouteRule]>) {
    let (preamble, sni) = match read_tls_preamble(&mut client).await {
        Ok(value) => value,
        Err(e) => {
            add_log("debug", "反代", &format!("TLS passthrough rejected: {}", e));
            return;
        }
    };

    let Some(route) = find_route(&routes, &sni) else {
        add_log(
            "debug",
            "反代",
            &format!("no HTTPS passthrough rule for SNI {}", sni),
        );
        return;
    };

    relay_to_backend(client, preamble, route, "HTTPS-PASSTHROUGH").await;
}

async fn handle_https_terminated_client(
    client: TcpStream,
    routes: Arc<[RouteRule]>,
    acceptor: TlsAcceptor,
) {
    let tls_stream = match acceptor.accept(client).await {
        Ok(stream) => stream,
        Err(e) => {
            add_log("debug", "反代", &format!("TLS termination rejected: {}", e));
            return;
        }
    };
    handle_http_stream(tls_stream, routes, "HTTPS-TERMINATED").await;
}

async fn accept_loop(listener: TcpListener, mode: String, config: watch::Receiver<ListenerConfig>) {
    loop {
        match listener.accept().await {
            Ok((client, _)) => {
                // Existing connections keep their snapshot. The next handshake
                // sees the new routes and certificate without rebinding the port.
                let ListenerConfig { routes, tls } = config.borrow().clone();
                match mode.as_str() {
                    "https-passthrough" => {
                        tokio::spawn(handle_https_client(client, routes));
                    }
                    "https-terminate" => {
                        if let Some(acceptor) = tls {
                            tokio::spawn(handle_https_terminated_client(client, routes, acceptor));
                        }
                    }
                    _ => {
                        tokio::spawn(handle_http_client(client, routes));
                    }
                }
            }
            Err(error) => {
                add_log("error", "反代", &format!("接收连接失败：{error}"));
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            }
        }
    }
}

impl ReverseProxyManager {
    pub fn new() -> Self {
        Self {
            active: HashMap::new(),
        }
    }

    async fn stop_listener(&mut self, key: &str) {
        if let Some(mut listener) = self.active.remove(key) {
            listener.task.abort();
            let _ = (&mut listener.task).await;
        }
    }

    async fn apply_listener(
        &mut self,
        key: &str,
        mode: String,
        addr: String,
        port: u16,
        routes: Vec<RouteRule>,
    ) -> &'static str {
        if routes.is_empty() {
            self.stop_listener(key).await;
            return "证书缺失";
        }
        if let Some(active) = self.active.get(key) {
            if active.task.is_finished() {
                self.stop_listener(key).await;
            } else if active.config.borrow().routes.as_ref() == routes.as_slice() {
                return "正常";
            }
        }
        // A shared listener can serve multiple domains. Only link unambiguous events.
        let single_id = (routes.len() == 1).then(|| routes[0].id.clone());
        let listener_log = |level: &str, message: &str| {
            if let Some(id) = &single_id {
                crate::config::add_service_log(format!("proxy:{id}"),level,"反代",message);
            } else {
                add_log(level,"反代",message);
            }
        };
        let tls = if mode == "https-terminate" {
            match build_tls_acceptor(&routes) {
                Ok(acceptor) => Some(acceptor),
                Err(error) => {
                    listener_log("error", &error);
                    return "证书错误";
                }
            }
        } else {
            None
        };
        let snapshot = ListenerConfig {
            routes: routes.into(),
            tls,
        };
        if let Some(active) = self.active.get(key) {
            active.config.send_replace(snapshot);
            return "正常";
        }

        let endpoint = format_socket_endpoint(&addr, port, "::");
        match TcpListener::bind(&endpoint).await {
            Ok(listener) => {
                let (config, receiver) = watch::channel(snapshot);
                let task = tokio::spawn(accept_loop(listener, mode, receiver));
                self.active
                    .insert(key.to_string(), ActiveListener { config, task });
                listener_log("info", &format!("反代监听已启动：{endpoint}"));
                "正常"
            }
            Err(error) => {
                listener_log("error",
                    &format!("反代监听 {endpoint} 失败：{error}"),
                );
                if error.kind() == std::io::ErrorKind::AddrInUse {
                    "冲突"
                } else {
                    "错误"
                }
            }
        }
    }

    pub async fn apply_rules(
        &mut self,
        rules: &[ReverseProxyRule],
    ) -> Vec<ReverseProxyApplyResult> {
        let mut results = Vec::new();
        let mut grouped: HashMap<String, (String, String, u16, Vec<RouteRule>)> = HashMap::new();

        for rule in rules {
            if !rule.enabled {
                if !rule.id.trim().is_empty() {
                    results.push(ReverseProxyApplyResult {
                        rule_id: rule.id.clone(),
                        status: "已禁用".into(),
                    });
                }
                continue;
            }

            let protocol = normalize_reverse_proxy_protocol(&rule.protocol);
            let mode = listener_mode(&protocol, &rule.tls);
            if rule.id.trim().is_empty()
                || rule.domain.trim().is_empty()
                || rule.listen_port == 0
                || rule.backend_ip.trim().is_empty()
                || rule.backend_port == 0
            {
                results.push(ReverseProxyApplyResult {
                    rule_id: rule.id.clone(),
                    status: "错误".into(),
                });
                continue;
            }
            let listen_addr = if rule.listen_addr.trim().is_empty() {
                "::".to_string()
            } else {
                rule.listen_addr.trim().to_string()
            };
            let key = listener_key(rule);
            grouped
                .entry(key)
                .or_insert_with(|| (mode, listen_addr, rule.listen_port, Vec::new()))
                .3
                .push(rule_to_route(rule));
        }

        let desired_keys = grouped.keys().cloned().collect::<HashSet<_>>();
        let to_stop = self
            .active
            .keys()
            .filter(|key| !desired_keys.contains(*key))
            .cloned()
            .collect::<Vec<_>>();
        for key in to_stop {
            self.stop_listener(&key).await;
        }

        for (key, (mode, addr, port, routes)) in grouped {
            let ids: Vec<_> = routes.iter().map(|route| route.id.clone()).collect();
            let previous = self
                .active
                .get(&key)
                .map(|listener| listener.config.borrow().routes.clone());
            let (routes, errors) = if mode == "https-terminate" {
                match tokio::task::spawn_blocking(move || prepare_tls_routes(routes, previous))
                    .await
                {
                    Ok(prepared) => prepared,
                    Err(error) => {
                        add_log("error", "反代", &format!("加载 TLS 配置失败：{error}"));
                        results.extend(ids.into_iter().map(|rule_id| ReverseProxyApplyResult {
                            rule_id,
                            status: "证书错误".into(),
                        }));
                        continue;
                    }
                }
            } else {
                (routes, HashMap::new())
            };
            let status = self.apply_listener(&key, mode, addr, port, routes).await;
            for rule_id in ids {
                let status = errors.get(&rule_id).copied().unwrap_or(status);
                results.push(ReverseProxyApplyResult {
                    rule_id,
                    status: status.into(),
                });
            }
        }
        results
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_domain_strips_port_and_case() {
        assert_eq!(normalize_domain("Example.COM:8080"), "example.com");
        assert_eq!(normalize_domain("example.com."), "example.com");
    }

    #[test]
    fn wildcard_route_matches_subdomain_only() {
        assert!(route_matches("*.example.com", "nas.example.com"));
        assert!(!route_matches("*.example.com", "example.com"));
    }

    #[test]
    fn auto_and_manual_tls_modes_require_local_certificates() {
        assert!(rule_requires_local_certificate("auto"));
        assert!(rule_requires_local_certificate("manual"));
        assert!(!rule_requires_local_certificate("passthrough"));
        assert!(!rule_requires_local_certificate("off"));
    }

    #[tokio::test]
    async fn concurrent_host_routes_forward_to_their_own_backends() {
        async fn exchange(backend: TcpListener, host: &str, routes: Arc<[RouteRule]>) {
            let (mut client, incoming) = tokio::io::duplex(1024);
            let proxy = handle_http_stream(incoming, routes, "HTTP");
            let request = format!("GET / HTTP/1.1\r\nHost: {host}\r\n\r\n");
            let server = async {
                let (mut connection, _) = backend.accept().await.unwrap();
                let mut received = vec![0; request.len()];
                connection.read_exact(&mut received).await.unwrap();
                assert_eq!(received, request.as_bytes());
                connection.write_all(host.as_bytes()).await.unwrap();
            };
            let caller = async {
                client.write_all(request.as_bytes()).await.unwrap();
                client.shutdown().await.unwrap();
                let mut response = String::new();
                client.read_to_string(&mut response).await.unwrap();
                assert_eq!(response, host);
            };
            tokio::join!(proxy, server, caller);
        }

        let first = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let second = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let route = |host: &str, listener: &TcpListener| {
            rule_to_route(&ReverseProxyRule {
                domain: host.into(),
                backend_ip: "127.0.0.1".into(),
                backend_port: listener.local_addr().unwrap().port(),
                ..Default::default()
            })
        };
        let routes: Arc<[_]> = [route("a.test", &first), route("b.test", &second)].into();
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            tokio::join!(
                exchange(first, "a.test", routes.clone()),
                exchange(second, "b.test", routes)
            );
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn auto_tls_rule_without_certificate_is_marked_missing_certificate() {
        let mut manager = ReverseProxyManager::new();
        let rule = ReverseProxyRule {
            id: "rule-1".to_string(),
            enabled: true,
            protocol: "HTTPS".to_string(),
            domain: "proxy.example.com".to_string(),
            listen_addr: "127.0.0.1".to_string(),
            listen_port: 43199,
            backend_ip: "127.0.0.1".to_string(),
            backend_port: 8080,
            tls: "auto".to_string(),
            ..ReverseProxyRule::default()
        };

        let results = manager.apply_rules(&[rule]).await;

        assert_eq!(results.len(), 1);
        assert_eq!(results[0].rule_id, "rule-1");
        assert_eq!(results[0].status, "证书缺失");
        assert!(manager.active.is_empty());
    }

    #[tokio::test]
    async fn same_path_renewal_keeps_working_tls_until_the_new_pair_is_valid() {
        use rustls::{ClientConfig, RootCertStore};
        use tokio_rustls::TlsConnector;

        let dir = std::env::temp_dir().join(format!("homenet-tls-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        let first = rcgen::generate_simple_self_signed(vec!["localhost".into()]).unwrap();
        let next = rcgen::generate_simple_self_signed(vec!["localhost".into()]).unwrap();
        let mut roots = RootCertStore::empty();
        roots.add(first.cert.der().clone()).unwrap();
        roots.add(next.cert.der().clone()).unwrap();
        let port = TcpListener::bind("127.0.0.1:0")
            .await
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let rule = ReverseProxyRule {
            id: "rotate".into(),
            enabled: true,
            protocol: "HTTPS".into(),
            tls: "auto".into(),
            domain: "localhost".into(),
            listen_addr: "127.0.0.1".into(),
            listen_port: port,
            backend_ip: "127.0.0.1".into(),
            backend_port: 8080,
            certificate_path: dir.join("fullchain.pem").display().to_string(),
            private_key_path: dir.join("key.pem").display().to_string(),
            ..Default::default()
        };
        let mut manager = ReverseProxyManager::new();
        for (cert, key, expected, status) in [
            (&first, &first, &first, "正常"),
            (&next, &first, &first, "证书错误"),
            (&next, &next, &next, "正常"),
        ] {
            fs::write(&rule.certificate_path, cert.cert.pem()).unwrap();
            fs::write(&rule.private_key_path, key.signing_key.serialize_pem()).unwrap();
            let results = manager.apply_rules(std::slice::from_ref(&rule)).await;
            assert_eq!(results[0].status, status);
            let client = ClientConfig::builder_with_provider(Arc::new(
                rustls::crypto::ring::default_provider(),
            ))
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_root_certificates(roots.clone())
            .with_no_client_auth();
            let socket = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            let connection = TlsConnector::from(Arc::new(client))
                .connect("localhost".try_into().unwrap(), socket);
            let stream = tokio::time::timeout(std::time::Duration::from_secs(5), connection)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(
                &stream.get_ref().1.peer_certificates().unwrap()[0],
                expected.cert.der()
            );
        }
        manager.apply_rules(&[]).await;
        fs::remove_dir_all(dir).unwrap();
    }
}
