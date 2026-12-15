//! The two release modes share transport, never their trust decisions.
use super::{add_log, validate_github_asset_url, UpdateAssetKind};
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::{header, Client, Response, StatusCode};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use tokio::{
    fs,
    io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt},
};

const RETRIES: u8 = 3;
const SAMPLE: Duration = Duration::from_millis(250);

#[derive(Clone, Debug, Serialize)]
pub(crate) struct UpdateProgress {
    pub phase: &'static str,
    pub downloaded: u64,
    pub total: Option<u64>,
    pub bytes_per_second: u64,
    pub retry: u8,
    pub message: String,
}

pub(super) struct Progress<'a> {
    send: &'a (dyn Fn(UpdateProgress) + Sync),
    last: Instant,
    previous: u64,
    retry: u8,
    pub downloaded: u64,
    pub total: Option<u64>,
}

impl<'a> Progress<'a> {
    pub fn new(send: &'a (dyn Fn(UpdateProgress) + Sync)) -> Self {
        Self {
            send,
            last: Instant::now(),
            previous: 0,
            retry: 0,
            downloaded: 0,
            total: None,
        }
    }

    fn emit(&mut self, phase: &'static str, message: String, speed: u64) {
        (self.send)(UpdateProgress {
            phase,
            message,
            downloaded: self.downloaded,
            total: self.total,
            bytes_per_second: speed,
            retry: self.retry,
        });
        self.last = Instant::now();
        self.previous = self.downloaded;
    }

    pub fn phase(&mut self, phase: &'static str, message: &str) {
        self.emit(phase, message.into(), 0);
    }

    fn received(&mut self, length: usize) {
        self.downloaded += length as u64;
        let elapsed = self.last.elapsed();
        if elapsed >= SAMPLE || self.total == Some(self.downloaded) {
            let delta = self.downloaded.saturating_sub(self.previous);
            let speed = (delta as f64 / elapsed.as_secs_f64().max(0.001)) as u64;
            self.emit("downloading", String::new(), speed);
        }
    }
}

pub(super) enum Verification<'a> {
    Release {
        kind: UpdateAssetKind,
        digest: Option<&'a str>,
    },
    Signed {
        public_key: &'a str,
        signature: &'a str,
    },
}

impl Verification<'_> {
    fn identity(&self) -> Option<&str> {
        match self {
            Self::Release { digest, .. } => *digest,
            Self::Signed { signature, .. } => Some(signature),
        }
    }

    fn verify(&self, bytes: &[u8]) -> Result<(), String> {
        if bytes.is_empty() {
            return Err("下载的更新包为空，请重新检查更新".into());
        }
        match self {
            Self::Release { kind, digest } => {
                if let Some(digest) = digest {
                    let actual = format!("sha256:{:x}", Sha256::digest(bytes));
                    if !digest.eq_ignore_ascii_case(&actual) {
                        return Err("更新包 SHA-256 校验失败，已丢弃文件，请重新下载".into());
                    }
                }
                let valid = match kind {
                    UpdateAssetKind::MacosArm64AppZip => bytes.starts_with(b"PK\x03\x04"),
                    UpdateAssetKind::WindowsX64Setup => bytes.starts_with(b"MZ"),
                };
                if !valid {
                    return Err("下载内容不是当前平台的安装包，请检查网络或代理".into());
                }
                Ok(())
            }
            Self::Signed {
                public_key,
                signature,
            } => verify_signature(bytes, public_key, signature),
        }
    }
}

// Equivalent to tauri-plugin-updater's download verification. Its install()
// accepts bytes without checking them, so verification is required here before
// any bytes from the resumable transport can be handed to the installer.
fn verify_signature(bytes: &[u8], public_key: &str, signature: &str) -> Result<(), String> {
    let decode = |value: &str| {
        STANDARD
            .decode(value.trim())
            .ok()
            .and_then(|data| String::from_utf8(data).ok())
    };
    let key = decode(public_key)
        .and_then(|text| minisign_verify::PublicKey::decode(&text).ok())
        .ok_or("更新签名公钥无效，已停止安装")?;
    let signature = decode(signature)
        .and_then(|text| minisign_verify::Signature::decode(&text).ok())
        .ok_or("更新签名格式无效，已停止安装")?;
    key.verify(bytes, &signature, true)
        .map_err(|_| "更新包签名验证失败，已停止安装".into())
}

pub(super) fn network_error(error: &reqwest::Error) -> String {
    if error.is_timeout() {
        "网络请求超时，请检查网络或系统代理".into()
    } else if error.is_connect() {
        "无法连接更新服务，请检查网络和系统代理".into()
    } else if error.is_redirect() {
        "更新服务重定向异常，请稍后重试".into()
    } else if error.is_decode() || error.is_body() {
        "未能读取完整的服务器响应，请检查网络或代理".into()
    } else {
        "更新服务请求失败，请检查网络或系统代理".into()
    }
}

#[derive(Debug)]
enum Failure {
    Retry(String),
    Restart(String),
    Stop(String),
}

fn disk_error(error: std::io::Error) -> Failure {
    Failure::Stop(format!(
        "保存更新包失败，请检查磁盘空间和写入权限（{error}）"
    ))
}

fn content_range(value: &str) -> Option<(u64, u64, u64)> {
    let (range, total) = value.strip_prefix("bytes ")?.split_once('/')?;
    let (start, end) = range.split_once('-')?;
    let (start, end, total) = (start.parse().ok()?, end.parse().ok()?, total.parse().ok()?);
    (start <= end && end < total).then_some((start, end, total))
}

struct Transfer<'a> {
    client: &'a Client,
    url: &'a str,
    expected: Option<u64>,
    authenticated: bool,
    etag: Option<header::HeaderValue>,
    file: fs::File,
}

impl Transfer<'_> {
    async fn reset(&mut self, progress: &mut Progress<'_>) -> Result<(), Failure> {
        self.file.set_len(0).await.map_err(disk_error)?;
        self.file.rewind().await.map_err(disk_error)?;
        self.etag = None;
        progress.downloaded = 0;
        progress.total = self.expected;
        Ok(())
    }

    async fn request(&self, offset: u64) -> Result<Response, Failure> {
        let mut request = self
            .client
            .get(self.url)
            .header(header::ACCEPT, "application/octet-stream")
            .header(header::ACCEPT_ENCODING, "identity");
        if offset > 0 {
            request = request.header(header::RANGE, format!("bytes={offset}-"));
            if let Some(etag) = &self.etag {
                request = request.header(header::IF_RANGE, etag);
            }
        }
        let response = request
            .send()
            .await
            .map_err(|e| Failure::Retry(network_error(&e)))?;
        let code = response.status();
        let message = format!("下载更新包时服务器返回 HTTP {}", code.as_u16());
        match code {
            StatusCode::OK | StatusCode::PARTIAL_CONTENT => Ok(response),
            StatusCode::RANGE_NOT_SATISFIABLE if offset > 0 => {
                Err(Failure::Restart("服务器已更换更新包，重新下载".into()))
            }
            StatusCode::REQUEST_TIMEOUT | StatusCode::TOO_MANY_REQUESTS => {
                Err(Failure::Retry(message))
            }
            _ if code.is_server_error() => Err(Failure::Retry(message)),
            _ => Err(Failure::Stop(message)),
        }
    }

    async fn receive(&mut self, progress: &mut Progress<'_>) -> Result<(), Failure> {
        // Without a digest or signature, only a strong, matching ETag makes
        // joining two response bodies safe. Never mix release revisions.
        if !self.authenticated && self.etag.is_none() {
            self.reset(progress).await?;
        }
        progress.phase(
            "downloading",
            if progress.downloaded > 0 {
                "正在恢复下载"
            } else {
                "正在连接下载服务"
            },
        );
        let mut response = self.request(progress.downloaded).await?;
        let etag = response
            .headers()
            .get(header::ETAG)
            .filter(|v| v.as_bytes().starts_with(b"\""))
            .cloned();
        let length = response.content_length();
        let expected_end = if response.status() == StatusCode::PARTIAL_CONTENT {
            let (start, end, total) = response
                .headers()
                .get(header::CONTENT_RANGE)
                .and_then(|v| v.to_str().ok())
                .and_then(content_range)
                .ok_or_else(|| Failure::Restart("服务器返回的续传范围无效".into()))?;
            if start != progress.downloaded
                || progress.total.is_some_and(|n| n != total)
                || length.is_some_and(|n| n != end - start + 1)
                || (self.etag.is_some() && self.etag != etag)
            {
                return Err(Failure::Restart("续传内容已变化，重新下载".into()));
            }
            progress.total = Some(total);
            Some(end + 1)
        } else {
            // Some servers ignore Range or return a fresh 200 after If-Range.
            // Truncate before accepting any bytes from that response.
            self.reset(progress).await?;
            if self.expected.zip(length).is_some_and(|(a, b)| a != b) {
                return Err(Failure::Stop(
                    "更新包大小与发布信息不符，请重新检查更新".into(),
                ));
            }
            progress.total = self.expected.or(length);
            progress.total
        };
        self.etag = etag;
        progress.phase("downloading", "");
        while let Some(chunk) = response.chunk().await.map_err(|e| {
            Failure::Retry(if e.is_timeout() {
                "下载超时，长时间未收到新数据".into()
            } else {
                "下载连接中断，未收到完整的更新包".into()
            })
        })? {
            if expected_end.is_some_and(|end| progress.downloaded + chunk.len() as u64 > end) {
                return Err(Failure::Restart("收到的更新包超出预期大小".into()));
            }
            self.file.write_all(&chunk).await.map_err(disk_error)?;
            progress.received(chunk.len());
        }
        if expected_end.is_some_and(|end| end != progress.downloaded)
            || progress
                .total
                .is_some_and(|total| total != progress.downloaded)
        {
            return Err(Failure::Retry("更新包尚未下载完整".into()));
        }
        Ok(())
    }
}

// Only a cryptographic identity makes a completed file reusable. An ETag
// alone is sufficient for a retry within the same transfer, never for staging.
pub(super) fn ready_path(
    cache: &Path,
    url: &str,
    verification: &Verification<'_>,
) -> Option<PathBuf> {
    let identity = verification.identity().filter(|id| !id.trim().is_empty())?;
    let key = Sha256::digest(format!("{url}\n{identity}"));
    Some(cache.join(format!("{key:x}.ready")))
}

pub(super) async fn stage_verified(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let path = path.to_owned();
    let cache = path.parent().ok_or("找不到更新目录")?;
    let mut temporary = tempfile::NamedTempFile::new_in(cache).map_err(|_| "无法创建预下载文件")?;
    std::io::Write::write_all(&mut temporary, bytes).map_err(|_| "无法保存预下载文件")?;
    temporary.persist(&path).map_err(|_| "无法保存更新包")?;
    if let Ok(mut dir) = fs::read_dir(cache).await {
        while let Ok(Some(item)) = dir.next_entry().await {
            let file = item.path();
            if file != path && file.extension().is_some_and(|ext| ext == "ready") {
                let _ = fs::remove_file(file).await;
            }
        }
    }
    Ok(())
}

pub(super) async fn download(
    client: &Client,
    url: &str,
    size: Option<u64>,
    verification: Verification<'_>,
    cache: &Path,
    progress: &mut Progress<'_>,
) -> Result<Vec<u8>, String> {
    validate_github_asset_url(url)?;
    if let Some(path) = ready_path(cache, url, &verification) {
        if let Ok(bytes) = fs::read(&path).await {
            progress.phase("verifying", "正在重新校验已下载的更新包");
            let result = if size.is_some_and(|expected| expected != bytes.len() as u64) {
                Err("已下载的更新包大小已变更，请重新下载".to_string())
            } else {
                verification.verify(&bytes)
            };
            if let Err(error) = result {
                let _ = fs::remove_file(&path).await;
                return Err(error);
            }
            return Ok(bytes);
        }
    }
    transfer(
        client,
        url,
        size,
        verification,
        cache,
        progress,
        Duration::from_secs(1),
    )
    .await
}

async fn transfer(
    client: &Client,
    url: &str,
    size: Option<u64>,
    verification: Verification<'_>,
    cache: &Path,
    progress: &mut Progress<'_>,
    backoff: Duration,
) -> Result<Vec<u8>, String> {
    let identity = verification.identity();
    let key = Sha256::digest(format!("{url}\n{}", identity.unwrap_or_default()));
    fs::create_dir_all(cache)
        .await
        .map_err(|e| format!("无法创建更新缓存目录：{e}"))?;
    // Hold a separate file lock during retries, verification and cleanup, so
    // two running copies of the app cannot append to the same partial file.
    let lock = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(cache.join("update.lock"))
        .map_err(|e| format!("无法访问更新缓存：{e}"))?;
    lock.try_lock()
        .map_err(|_| "另一个 HomeNet 实例正在下载更新")?;
    let path = cache.join(format!("{key:x}.part"));
    let file = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(&path)
        .await
        .map_err(|e| format!("无法打开更新缓存：{e}"))?;
    let mut transfer = Transfer {
        client,
        url,
        expected: size,
        authenticated: identity.is_some(),
        etag: None,
        file,
    };
    let saved = transfer
        .file
        .seek(std::io::SeekFrom::End(0))
        .await
        .map_err(|e| format!("无法读取下载进度：{e}"))?;
    progress.total = size;
    progress.downloaded = saved;
    if !transfer.authenticated || size.is_some_and(|n| saved >= n) {
        transfer
            .reset(progress)
            .await
            .map_err(|_| "无法重置更新缓存")?;
    }
    let mut complete = false;
    let mut resumable_failure = false;
    let mut error = String::new();
    for attempt in 0..=RETRIES {
        progress.retry = attempt;
        let result = transfer.receive(progress).await;
        transfer
            .file
            .flush()
            .await
            .map_err(|e| format!("写入更新缓存失败：{e}"))?;
        match result {
            Ok(()) => {
                complete = true;
                break;
            }
            Err(Failure::Stop(reason)) => {
                error = reason;
                break;
            }
            Err(Failure::Restart(reason)) => {
                transfer
                    .reset(progress)
                    .await
                    .map_err(|_| "无法重置更新缓存")?;
                error = reason;
            }
            Err(Failure::Retry(reason)) => {
                error = reason;
                resumable_failure = attempt == RETRIES;
            }
        }
        if attempt == RETRIES {
            break;
        }
        let delay = backoff * (1 << attempt);
        progress.retry = attempt + 1;
        let message = format!(
            "{error}，{} 秒后重试（{}/{RETRIES}）",
            delay.as_secs(),
            attempt + 1
        );
        add_log(
            "warn",
            "更新",
            &format!("{message}，已收到 {} 字节", progress.downloaded),
        );
        progress.phase("retrying", &message);
        tokio::time::sleep(delay).await;
    }
    if !complete {
        let keep = transfer.authenticated && progress.downloaded > 0 && resumable_failure;
        drop(transfer);
        if !keep {
            let _ = fs::remove_file(&path).await;
        }
        return Err(if keep {
            format!("{error}，已保留下载进度，请检查网络或系统代理后重试")
        } else {
            error
        });
    }
    progress.phase("verifying", "正在校验更新包");
    transfer
        .file
        .rewind()
        .await
        .map_err(|e| format!("无法读取更新缓存：{e}"))?;
    let mut bytes = Vec::new();
    transfer
        .file
        .read_to_end(&mut bytes)
        .await
        .map_err(|e| format!("读取更新包失败：{e}"))?;
    drop(transfer);
    let _ = fs::remove_file(&path).await;
    if bytes.len() as u64 != progress.downloaded {
        return Err("更新包写入不完整，已停止安装".into());
    }
    verification.verify(&bytes)?;
    Ok(bytes)
}

#[cfg(test)]
#[path = "update_download_tests.rs"]
mod tests;
