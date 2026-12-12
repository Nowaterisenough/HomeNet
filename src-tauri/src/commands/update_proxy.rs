//! Only the updater follows desktop proxy settings. In particular, public-IP
//! detection for DDNS must not accidentally publish the proxy's IP address.
use super::{Duration, Url, UPDATE_USER_AGENT};
use reqwest::{Client, NoProxy, Proxy};

#[derive(Default)]
pub(super) struct UpdateNetwork {
    proxy: Option<Url>,
    exceptions: Vec<String>,
}

impl UpdateNetwork {
    pub async fn detect() -> Self {
        // Leave explicit environment proxy selection (including ALL_PROXY)
        // to both HTTP clients, preserving the user's NO_PROXY overrides.
        if ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"]
            .iter()
            .any(|name| std::env::var_os(name).is_some_and(|s| !s.is_empty()))
        {
            return Self::default();
        }
        let mut network = system_settings().await.unwrap_or_default();
        if let Some(exceptions) =
            std::env::var_os("NO_PROXY").or_else(|| std::env::var_os("no_proxy"))
        {
            network
                .exceptions
                .extend(exceptions.to_string_lossy().split(',').map(str::to_owned));
        }
        network
    }

    pub fn client(&self) -> Result<Client, String> {
        let mut builder = Client::builder()
            .https_only(true)
            .user_agent(UPDATE_USER_AGENT)
            .connect_timeout(Duration::from_secs(15))
            // Reset for every read. A continuous slow transfer has no total deadline.
            .read_timeout(Duration::from_secs(45));
        if let Some(url) = &self.proxy {
            let proxy = Proxy::https(url.as_str())
                .map_err(|_| "系统 HTTPS 代理配置无效")?
                .no_proxy(NoProxy::from_string(&self.exceptions.join(",")));
            builder = builder.proxy(proxy);
        }
        builder
            .build()
            .map_err(|_| "无法初始化更新连接，请检查网络和系统代理设置".into())
    }

    pub fn manifest_proxy(&self) -> Option<Url> {
        let bypass = self.exceptions.iter().any(|s| {
            let suffix = s.trim().trim_start_matches('.').to_ascii_lowercase();
            suffix == "*" || suffix == "github.com" || suffix == "com"
        });
        if bypass {
            None
        } else {
            self.proxy.clone()
        }
    }
}

fn settings(address: &str, exceptions: impl Iterator<Item = String>) -> Option<UpdateNetwork> {
    let address = address.trim();
    if address.is_empty() {
        return None;
    }
    let proxy = if address.contains("://") {
        Url::parse(address).ok()?
    } else {
        Url::parse(&format!("http://{address}")).ok()?
    };
    if !matches!(proxy.scheme(), "http" | "https")
        || proxy.host_str().is_none()
        || !proxy.username().is_empty()
        || proxy.password().is_some()
        || proxy.query().is_some()
        || proxy.fragment().is_some()
        || proxy.path() != "/"
        || proxy.port() == Some(0)
    {
        return None;
    }
    Some(UpdateNetwork {
        proxy: Some(proxy),
        exceptions: exceptions
            .map(|s| s.trim().trim_start_matches("*.").to_owned())
            .filter(|s| !s.is_empty() && s != "<local>")
            .collect(),
    })
}

#[cfg(target_os = "macos")]
async fn system_settings() -> Option<UpdateNetwork> {
    // Read the active network service, not a hard-coded interface or proxy port.
    let output = tokio::time::timeout(
        Duration::from_secs(3),
        tokio::process::Command::new("/usr/sbin/scutil")
            .arg("--proxy")
            .kill_on_drop(true)
            .output(),
    )
    .await
    .ok()?
    .ok()?;
    if !output.status.success() {
        return None;
    }
    mac_settings(&String::from_utf8_lossy(&output.stdout))
}

#[cfg(any(target_os = "macos", test))]
fn mac_settings(text: &str) -> Option<UpdateNetwork> {
    let get = |key: &str| {
        text.lines()
            .filter_map(|line| line.trim().split_once(" : "))
            .find(|(k, _)| *k == key)
            .map(|(_, value)| value.trim())
    };
    if get("HTTPSEnable")? != "1" {
        return None;
    }
    let host = get("HTTPSProxy")?;
    let port = get("HTTPSPort")?.parse::<u16>().ok()?;
    let address = if let Ok(ip) = host.parse::<std::net::Ipv6Addr>() {
        format!("[{ip}]:{port}")
    } else {
        format!("{host}:{port}")
    };
    let exceptions = text
        .lines()
        .skip_while(|s| !s.trim().starts_with("ExceptionsList :"))
        .skip(1)
        .take_while(|s| s.trim() != "}")
        .filter_map(|s| s.split_once(" : ").map(|(_, value)| value.to_owned()));
    settings(&address, exceptions)
}

#[cfg(windows)]
async fn system_settings() -> Option<UpdateNetwork> {
    use winreg::{enums::HKEY_CURRENT_USER, RegKey};
    let key = RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Internet Settings")
        .ok()?;
    if key.get_value::<u32, _>("ProxyEnable").ok()? != 1 {
        return None;
    }
    let server: String = key.get_value("ProxyServer").ok()?;
    let bypass: String = key.get_value("ProxyOverride").unwrap_or_default();
    windows_settings(&server, &bypass)
}

#[cfg(any(windows, test))]
fn windows_settings(server: &str, bypass: &str) -> Option<UpdateNetwork> {
    let address = if server.contains('=') {
        server
            .split(';')
            .filter_map(|s| s.trim().split_once('='))
            .find(|(k, _)| k.trim().eq_ignore_ascii_case("https"))?
            .1
    } else {
        server
    };
    settings(address, bypass.split(';').map(str::to_owned))
}

#[cfg(not(any(windows, target_os = "macos")))]
async fn system_settings() -> Option<UpdateNetwork> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mac_uses_enabled_secure_web_proxy_and_respects_exceptions() {
        let input = "  ExceptionsList : <array> {\n 0 : *.local\n 1 : github.com\n }\n  HTTPSEnable : 1\n HTTPSPort : 3128\n HTTPSProxy : 127.0.0.1\n";
        let network = mac_settings(input).unwrap();
        assert_eq!(
            network.proxy.as_ref().unwrap().as_str(),
            "http://127.0.0.1:3128/"
        );
        assert!(network.manifest_proxy().is_none());
        assert!(mac_settings(&input.replace("Enable : 1", "Enable : 0")).is_none());
        assert!(mac_settings(&input.replace("3128", "99999")).is_none());
        assert_eq!(
            mac_settings(&input.replace("127.0.0.1", "::1"))
                .unwrap()
                .proxy
                .unwrap()
                .as_str(),
            "http://[::1]:3128/"
        );
    }

    #[test]
    fn windows_supports_both_shared_and_per_protocol_proxies() {
        assert_eq!(
            windows_settings("example.test:8080", "<local>")
                .unwrap()
                .manifest_proxy()
                .unwrap()
                .port(),
            Some(8080)
        );
        let network =
            windows_settings("http=host:123;https=localhost:4312", "*.local;intranet").unwrap();
        assert_eq!(
            network.manifest_proxy().unwrap().as_str(),
            "http://localhost:4312/"
        );
        assert!(windows_settings("http=host:123", "").is_none());
        assert!(windows_settings("file:///bad", "").is_none());
    }
}
