pub(crate) mod device_sync;
pub(crate) mod renewals;
pub(crate) mod rules;
pub(crate) mod update_download;
pub(crate) mod update_notes;
mod update_proxy;
use crate::config_store::{read_config, update_config};
use chrono::Local;
use semver::Version;
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::Mutex,
    time::Duration,
};
use tauri::{ipc::Channel, AppHandle, Manager, State};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_updater::{Update, Updater, UpdaterExt};
use tokio::sync::Mutex as TokioMutex;
use update_download::{Progress, UpdateProgress, Verification};
use update_proxy::UpdateNetwork;
use url::Url;
use uuid::Uuid;

use crate::config::{
    add_log, normalize_forward_rule, normalize_reverse_proxy_rule, AppConfig, DdnsConfig,
    DeviceDdnsConfig, ForwardRule, LogEntry, ReverseProxyRule, RuntimeStatus, WebDavAccount,
    WebDavConfig,
};
use crate::ddns::NetworkInterfaceInfo;
use crate::device_discovery::LanDevice;
use crate::forward::manager::ForwardManager;
use crate::reverse_proxy::ReverseProxyManager;
use crate::webdav::{
    hash_webdav_password, probe_webdav_listener, validate_webdav_config, WebDavManager,
    WebDavRuntimeStatus,
};

// ---------------------------------------------------------------------------
// App state shared across all Tauri commands
// ---------------------------------------------------------------------------

pub struct AppState {
    pub ddns_config_changed: tokio::sync::watch::Sender<()>,
    pub config: Mutex<AppConfig>,
    pub renewals: TokioMutex<renewals::RenewalSchedule>,
    pub scans: crate::scan_coordinator::ScanCoordinator,
    pub forward_manager: TokioMutex<ForwardManager>,
    pub reverse_proxy_manager: TokioMutex<ReverseProxyManager>,
    pub webdav_manager: TokioMutex<WebDavManager>,
}

const UPDATE_MANIFEST_URL: &str =
    "https://github.com/Nowaterisenough/HomeNet/releases/latest/download/latest.json";
const GITHUB_LATEST_RELEASE_API: &str =
    "https://api.github.com/repos/Nowaterisenough/HomeNet/releases/latest";
const GITHUB_REPOSITORY_URL: &str = "https://github.com/Nowaterisenough/HomeNet/";
const UPDATE_USER_AGENT: &str = concat!("HomeNet/", env!("CARGO_PKG_VERSION"));
#[cfg(any(target_os = "macos", test))]
const MACOS_APPLICATION_PATH: &str = "/Applications/HomeNet.app";
#[cfg(any(target_os = "macos", test))]
const MACOS_QUARANTINE_ATTRIBUTE: &str = "com.apple.quarantine";

#[derive(Debug, Clone, serde::Serialize)]
pub struct AppUpdateResult {
    pub status: String,
    pub current_version: String,
    pub latest_version: String,
    pub message: String,
    pub notes: String,
    pub verification: String,
    pub staged: bool,
    pub can_stage: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SaveWebDavConfigRequest {
    pub enabled: bool,
    pub listen_addr: String,
    pub listen_port: u16,
    pub root_path: String,
    pub global_read_only: bool,
    #[serde(default)]
    pub accounts: Vec<SaveWebDavAccountRequest>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SaveWebDavAccountRequest {
    #[serde(default)]
    pub id: String,
    pub username: String,
    #[serde(default)]
    pub password: String,
    pub read_only: bool,
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct WebDavConfigView {
    pub enabled: bool,
    pub listen_addr: String,
    pub listen_port: u16,
    pub root_path: String,
    pub global_read_only: bool,
    pub accounts: Vec<WebDavAccountView>,
    pub status: WebDavRuntimeStatus,
}

#[derive(Debug, Clone, Serialize)]
pub struct WebDavAccountView {
    pub id: String,
    pub username: String,
    pub read_only: bool,
    pub enabled: bool,
    pub password_configured: bool,
    pub last_used: String,
}

#[derive(Debug, Clone, Deserialize)]
struct GithubRelease {
    tag_name: String,
    #[serde(default)]
    body: String,
    #[serde(default)]
    assets: Vec<GithubReleaseAsset>,
    #[serde(skip)]
    asset_urls_inferred: bool,
}

#[derive(Debug, Clone, Deserialize)]
struct GithubReleaseAsset {
    name: String,
    browser_download_url: String,
    #[serde(default)]
    size: Option<u64>,
    #[serde(default)]
    digest: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum UpdateAssetKind {
    WindowsX64Setup,
    MacosArm64AppZip,
}

impl UpdateAssetKind {
    fn asset_suffix(self) -> &'static str {
        match self {
            Self::WindowsX64Setup => "_windows-x64-setup.exe",
            Self::MacosArm64AppZip => "_macos-arm64-app.zip",
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::WindowsX64Setup => "Windows x64 安装包",
            Self::MacosArm64AppZip => "macOS ARM64 应用包",
        }
    }
}

fn parse_release_version(value: &str) -> Option<Version> {
    let value = value.trim();
    Version::parse(value.strip_prefix('v').unwrap_or(value)).ok()
}

pub(crate) fn is_release_version_newer(current_version: &str, latest_version: &str) -> bool {
    let Some(current) = parse_release_version(current_version) else {
        return false;
    };
    let Some(latest) = parse_release_version(latest_version) else {
        return false;
    };
    latest > current
}

fn update_error_message(error: impl std::fmt::Display) -> String {
    error.to_string()
}

fn ensure_update_platform_supported() -> Result<(), String> {
    if (cfg!(target_os = "windows") && cfg!(target_arch = "x86_64"))
        || (cfg!(target_os = "macos") && cfg!(target_arch = "aarch64"))
    {
        Ok(())
    } else {
        Err("当前平台暂不支持应用内更新".to_string())
    }
}

fn embedded_updater_public_key() -> Option<&'static str> {
    let public_key = option_env!("HOMENET_UPDATER_PUBLIC_KEY")
        .unwrap_or_default()
        .trim();
    if public_key.is_empty() {
        None
    } else {
        Some(public_key)
    }
}

fn configured_app_updater(
    app: &AppHandle,
    network: &UpdateNetwork,
    tag: Option<&str>,
) -> Result<Updater, String> {
    ensure_update_platform_supported()?;
    let endpoint = match tag {
        Some(tag) => Url::parse(&format!(
            "{GITHUB_REPOSITORY_URL}releases/download/{tag}/latest.json"
        )),
        None => Url::parse(UPDATE_MANIFEST_URL),
    }
    .map_err(update_error_message)?;
    let mut builder = app
        .updater_builder()
        .endpoints(vec![endpoint])
        .map_err(update_error_message)?
        .pubkey(embedded_updater_public_key().ok_or("当前构建未嵌入更新签名公钥")?)
        .timeout(Duration::from_secs(30));
    if let Some(proxy) = network.manifest_proxy() {
        builder = builder.proxy(proxy);
    }
    builder.build().map_err(update_error_message)
}

async fn available_app_update(
    app: &AppHandle,
    network: &UpdateNetwork,
    tag: Option<&str>,
) -> Result<Option<Update>, String> {
    use tauri_plugin_updater::Error;
    configured_app_updater(app, network, tag)?
        .check()
        .await
        .map_err(|error| match error {
            Error::Reqwest(e) if e.is_timeout() => {
                "获取签名更新清单超时，请检查网络或系统代理".into()
            }
            Error::Reqwest(e) if e.is_decode() => "未能读取完整的签名更新清单，请稍后重试".into(),
            Error::Reqwest(_) | Error::Network(_) => {
                "无法获取签名更新清单，请检查网络或系统代理".into()
            }
            Error::Serialization(_) | Error::ReleaseNotFound => {
                "签名更新清单不存在或格式无效".into()
            }
            _ => "无法检查当前平台的签名更新，请稍后重试".into(),
        })
}

fn current_update_asset_kind() -> Result<UpdateAssetKind, String> {
    if cfg!(target_os = "windows") && cfg!(target_arch = "x86_64") {
        return Ok(UpdateAssetKind::WindowsX64Setup);
    }
    if cfg!(target_os = "macos") && cfg!(target_arch = "aarch64") {
        return Ok(UpdateAssetKind::MacosArm64AppZip);
    }
    Err("当前平台暂不支持应用内更新".to_string())
}

fn select_github_update_asset(
    release: &GithubRelease,
    kind: UpdateAssetKind,
) -> Option<&GithubReleaseAsset> {
    release
        .assets
        .iter()
        .find(|asset| asset.name.ends_with(kind.asset_suffix()))
}

async fn fetch_latest_github_release(client: &reqwest::Client) -> Result<GithubRelease, String> {
    let repository = Url::parse(GITHUB_REPOSITORY_URL).map_err(update_error_message)?;
    fetch_github_release_from(client, GITHUB_LATEST_RELEASE_API, &repository).await
}

async fn fetch_github_release_from(
    client: &reqwest::Client,
    api_url: &str,
    repository: &Url,
) -> Result<GithubRelease, String> {
    match fetch_github_release_api(client, api_url).await {
        Ok(release) => return Ok(release),
        Err(api_error) => {
            add_log("warn", "更新", &format!("{api_error}，尝试官方发布页"));
            let result = async {
                let response = client
                    .head(
                        repository
                            .join("releases/latest")
                            .map_err(update_error_message)?,
                    )
                    .header(reqwest::header::USER_AGENT, UPDATE_USER_AGENT)
                    .timeout(Duration::from_secs(15))
                    .send()
                    .await
                    .map_err(|e| update_download::network_error(&e))?;
                if !response.status().is_success() {
                    return Err(format!("官方发布页返回 HTTP {}", response.status()));
                }
                release_from_official_page(response.url(), repository)
            }
            .await;
            result.map_err(|error| {
                format!("{api_error}；官方发布页回退失败：{error}。请检查网络或代理后重试")
            })
        }
    }
}

async fn fetch_github_release_api(
    client: &reqwest::Client,
    api_url: &str,
) -> Result<GithubRelease, String> {
    let response = client
        .get(api_url)
        .header(reqwest::header::USER_AGENT, UPDATE_USER_AGENT)
        .header(reqwest::header::ACCEPT, "application/vnd.github+json")
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|e| update_download::network_error(&e))?;
    let status = response.status();
    if !status.is_success() {
        let limited = status.as_u16() == 429
            || response
                .headers()
                .get("x-ratelimit-remaining")
                .is_some_and(|value| value == "0");
        return Err(if limited {
            format!("GitHub 版本接口请求额度已用尽（HTTP {status}）")
        } else {
            format!("GitHub 版本接口返回 HTTP {status}")
        });
    }
    let bytes = response
        .bytes()
        .await
        .map_err(|e| update_download::network_error(&e))?;
    let release: GithubRelease =
        serde_json::from_slice(&bytes).map_err(|_| "GitHub 版本接口返回的数据格式无效")?;
    if parse_release_version(&release.tag_name).is_none() {
        return Err("GitHub 版本接口返回了无效版本号".into());
    }
    Ok(release)
}

fn release_from_official_page(url: &Url, repository: &Url) -> Result<GithubRelease, String> {
    let prefix = format!("{}releases/tag/", repository.path());
    let tag = url.path().strip_prefix(&prefix).unwrap_or_default();
    if url.origin() != repository.origin()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || parse_release_version(tag).is_none()
        || tag.contains('/')
    {
        return Err("官方发布页未返回有效的本仓库版本地址".into());
    }
    // These names are defined by our release workflow. Verify the selected asset
    // before offering installation; a tag alone does not prove an upload exists.
    let assets = [
        UpdateAssetKind::WindowsX64Setup,
        UpdateAssetKind::MacosArm64AppZip,
    ]
    .into_iter()
    .map(|kind| {
        let name = format!("HomeNet_{tag}{}", kind.asset_suffix());
        let url = repository
            .join(&format!("releases/download/{tag}/{name}"))
            .map_err(update_error_message)?;
        Ok(GithubReleaseAsset {
            name,
            browser_download_url: url.into(),
            size: None,
            digest: None,
        })
    })
    .collect::<Result<Vec<_>, String>>()?;
    Ok(GithubRelease {
        tag_name: tag.into(),
        body: String::new(),
        assets,
        asset_urls_inferred: true,
    })
}

async fn verify_inferred_update_asset(
    client: &reqwest::Client,
    release: &GithubRelease,
    asset: &GithubReleaseAsset,
) -> Result<(), String> {
    if !release.asset_urls_inferred {
        return Ok(());
    }
    let response = client
        .head(&asset.browser_download_url)
        .header(reqwest::header::USER_AGENT, UPDATE_USER_AGENT)
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|e| update_download::network_error(&e))?;
    if !response.status().is_success() {
        return Err(format!(
            "版本 {} 的安装包 {} 暂不可用（HTTP {}），请稍后重试",
            release.tag_name,
            asset.name,
            response.status()
        ));
    }
    Ok(())
}

fn validate_github_asset_url(value: &str) -> Result<(), String> {
    let url = Url::parse(value).map_err(update_error_message)?;
    if url.scheme() != "https"
        || url.host_str() != Some("github.com")
        || url.port_or_known_default() != Some(443)
        || url.query().is_some()
        || url.fragment().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || !url
            .path()
            .starts_with("/Nowaterisenough/HomeNet/releases/download/")
    {
        return Err("更新包地址不属于 HomeNet 官方 HTTPS 发布源".into());
    }
    Ok(())
}

async fn stage_installer(name: &str, bytes: &[u8]) -> Result<(tempfile::TempDir, PathBuf), String> {
    let dir = tempfile::Builder::new()
        .prefix("homenet-update-")
        .tempdir()
        .map_err(|e| format!("创建更新临时目录失败：{e}"))?;
    let target = dir.path().join(sanitize_update_asset_filename(name));
    tokio::fs::write(&target, bytes)
        .await
        .map_err(|e| format!("写入更新包失败：{e}"))?;
    Ok((dir, target))
}

fn sanitize_update_asset_filename(name: &str) -> String {
    let sanitized = name
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() || matches!(character, '.' | '-' | '_') {
                character
            } else {
                '_'
            }
        })
        .collect::<String>();
    if sanitized.trim_matches('_').is_empty() {
        "HomeNet-update.bin".to_string()
    } else {
        sanitized
    }
}

fn start_unsigned_update_installer(
    kind: UpdateAssetKind,
    package_path: &Path,
) -> Result<(), String> {
    match kind {
        UpdateAssetKind::WindowsX64Setup => start_unsigned_windows_installer(package_path),
        UpdateAssetKind::MacosArm64AppZip => start_unsigned_macos_installer(package_path),
    }
}

#[cfg(target_os = "windows")]
fn start_unsigned_windows_installer(package_path: &Path) -> Result<(), String> {
    Command::new(package_path)
        .arg("/S")
        .spawn()
        .map_err(|error| format!("启动 Windows 静默安装失败：{}", error))?;
    Ok(())
}

#[cfg(not(target_os = "windows"))]
fn start_unsigned_windows_installer(_package_path: &Path) -> Result<(), String> {
    Err("当前平台不能运行 Windows 安装包".to_string())
}

#[cfg(target_os = "macos")]
fn start_unsigned_macos_installer(package_path: &Path) -> Result<(), String> {
    let script = build_unsigned_macos_update_script(package_path);
    let script_path = package_path.with_file_name("install-homenet-update.sh");
    fs::write(&script_path, script)
        .map_err(|error| format!("写入 macOS 更新脚本失败：{}", error))?;
    Command::new("sh")
        .arg(&script_path)
        .spawn()
        .map_err(|error| format!("启动 macOS 更新脚本失败：{}", error))?;
    Ok(())
}

#[cfg(not(target_os = "macos"))]
fn start_unsigned_macos_installer(_package_path: &Path) -> Result<(), String> {
    Err("当前平台不能运行 macOS 更新脚本".to_string())
}

#[cfg(any(target_os = "macos", test))]
fn build_unsigned_macos_update_script(package_path: &Path) -> String {
    let package_path = shell_quote(&package_path.to_string_lossy());
    format!(
        r#"#!/bin/bash
set -e

ZIP_PATH={package_path}
APP_PATH="{MACOS_APPLICATION_PATH}"
WORK_DIR="$(mktemp -d /tmp/homenet-update.XXXXXX)"

cleanup() {{
  rm -rf "$WORK_DIR"
  rm -f "$ZIP_PATH"
}}
trap cleanup EXIT

while pgrep -x "HomeNet" >/dev/null 2>&1; do
  sleep 1
done

ditto -x -k "$ZIP_PATH" "$WORK_DIR"
FOUND_APP="$(find "$WORK_DIR" -maxdepth 3 -name 'HomeNet.app' -type d | head -n 1)"
if [ -z "$FOUND_APP" ]; then
  exit 1
fi

if ! {{ rm -rf "$APP_PATH" && ditto "$FOUND_APP" "$APP_PATH"; }}; then
  export FOUND_APP
  osascript <<'APPLESCRIPT'
set sourceApp to system attribute "FOUND_APP"
do shell script "rm -rf /Applications/HomeNet.app && ditto " & quoted form of sourceApp & " /Applications/HomeNet.app" with administrator privileges
APPLESCRIPT
fi

if ! xattr -dr {MACOS_QUARANTINE_ATTRIBUTE} {MACOS_APPLICATION_PATH} 2>/dev/null; then
  if sudo -n true 2>/dev/null; then
    sudo xattr -dr {MACOS_QUARANTINE_ATTRIBUTE} {MACOS_APPLICATION_PATH} || true
  else
    osascript -e '{apple_script}' || true
  fi
fi

ATTEMPT=1
while [ "$ATTEMPT" -le 5 ]; do
  open -n "$APP_PATH" >/dev/null 2>&1 || true
  sleep 1
  if pgrep -x "HomeNet" >/dev/null 2>&1; then
    exit 0
  fi
  ATTEMPT=$((ATTEMPT + 1))
done
exit 1
"#,
        apple_script = macos_quarantine_apple_script().replace('\'', "'\\''")
    )
}

#[cfg(any(target_os = "macos", test))]
fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

fn update_versions_match(expected_version: &str, actual_version: &str) -> bool {
    match (
        parse_release_version(expected_version),
        parse_release_version(actual_version),
    ) {
        (Some(expected), Some(actual)) => expected == actual,
        _ => false,
    }
}

#[cfg(any(target_os = "macos", test))]
fn macos_quarantine_apple_script() -> String {
    format!(
        "do shell script \"xattr -dr {MACOS_QUARANTINE_ATTRIBUTE} {MACOS_APPLICATION_PATH}\" with administrator privileges"
    )
}

#[cfg(target_os = "macos")]
fn clear_macos_application_quarantine() -> Result<(), String> {
    let sudo_available = Command::new("sudo")
        .args(["-n", "true"])
        .status()
        .is_ok_and(|status| status.success());

    if sudo_available {
        let status = Command::new("sudo")
            .args([
                "xattr",
                "-dr",
                MACOS_QUARANTINE_ATTRIBUTE,
                MACOS_APPLICATION_PATH,
            ])
            .status()
            .map_err(|error| format!("执行 sudo xattr 失败：{}", error))?;
        if status.success() {
            return Ok(());
        }
    }

    let status = Command::new("osascript")
        .args(["-e", &macos_quarantine_apple_script()])
        .status()
        .map_err(|error| format!("请求管理员授权解除应用隔离失败：{}", error))?;
    if status.success() {
        Ok(())
    } else {
        Err(format!(
            "解除应用隔离失败，请手动执行：sudo xattr -dr {} {}",
            MACOS_QUARANTINE_ATTRIBUTE, MACOS_APPLICATION_PATH
        ))
    }
}

fn ddns_domain(config: &DdnsConfig) -> String {
    let domain = config.domain.trim();
    let sub_domain = config.sub_domain.trim();
    if domain.is_empty() {
        "未配置域名".to_string()
    } else if sub_domain.is_empty() || sub_domain == "@" {
        domain.to_string()
    } else {
        format!("{}.{}", sub_domain, domain)
    }
}

fn validate_ddns_config(config: &DdnsConfig) -> Result<(), String> {
    if config.access_key_id.trim().is_empty() || config.access_key_secret.trim().is_empty() {
        return Err("AccessKey ID 或 Secret 未配置".to_string());
    }
    if config.domain.trim().is_empty() {
        return Err("主域名未配置".to_string());
    }
    Ok(())
}

pub(crate) fn device_ddns_domain(config: &DeviceDdnsConfig) -> String {
    let domain = config.domain.trim();
    let sub_domain = config.sub_domain.trim();
    if domain.is_empty() {
        "未配置域名".to_string()
    } else if sub_domain.is_empty() || sub_domain == "@" {
        domain.to_string()
    } else {
        format!("{}.{}", sub_domain, domain)
    }
}

pub(crate) fn validate_device_ddns_config(config: &DeviceDdnsConfig) -> Result<(), String> {
    if config.access_key_id.trim().is_empty() || config.access_key_secret.trim().is_empty() {
        return Err("AccessKey ID 或 Secret 未配置".to_string());
    }
    if config.domain.trim().is_empty() {
        return Err("主域名未配置".to_string());
    }
    let record_type = config.record_type.trim().to_uppercase();
    if record_type != "A" && record_type != "AAAA" {
        return Err("记录类型仅支持 A 或 AAAA".to_string());
    }
    if !valid_binding_mac(&config.device_mac) {
        return Err("请填写真实设备 MAC 地址，不能使用系统占位值、全零、广播或组播地址".to_string());
    }
    if config.domain.contains([',', '/', '\\', ':', '?', '#'])
        || config.domain.trim().chars().any(char::is_whitespace)
        || config.sub_domain.contains([',', '/', '\\', ':', '?', '#'])
        || config.sub_domain.trim().chars().any(char::is_whitespace)
    {
        return Err("请填写有效的主域名和单个子域名，不要包含协议或路径".into());
    }
    if !config.provider.trim().eq_ignore_ascii_case("aliyun") {
        return Err("目前仅支持阿里云 DNS".into());
    }
    if !(60..=86400).contains(&config.ttl)
        || !(1..=1440).contains(&config.interval_minutes)
        || config.ip_candidate_index == 0
    {
        return Err("请检查 TTL、同步间隔和候选顺位的取值范围".into());
    }
    Ok(())
}

fn valid_binding_mac(value: &str) -> bool {
    crate::device_discovery::normalize_mac(value).is_some_and(|mac| {
        mac != "00:00:00:00:00:00"
            && u8::from_str_radix(&mac[..2], 16).is_ok_and(|first| first & 1 == 0)
    })
}

pub(crate) fn to_device_ddns_aliyun_config(config: &DeviceDdnsConfig) -> DdnsConfig {
    DdnsConfig {
        enabled: config.enabled,
        cloud_account_id: config.cloud_account_id.clone(),
        provider: config.provider.clone(),
        access_key_id: config.access_key_id.clone(),
        access_key_secret: config.access_key_secret.clone(),
        domain: config.domain.clone(),
        sub_domain: config.sub_domain.clone(),
        record_type: config.record_type.trim().to_uppercase(),
        ttl: config.ttl,
        interval_minutes: config.interval_minutes,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct DeviceDdnsOperationIdentity {
    enabled: bool,
    provider: String,
    access_key_id: String,
    access_key_secret: String,
    domain: String,
    sub_domain: String,
    ttl: u32,
    interval_minutes: u32,
    ip_candidate_index: u32,
    device_id: String,
    device_mac: String,
    record_type: String,
    selected_ip: String,
    selected_ipv6: String,
}

pub(crate) fn device_ddns_identity(config: &DeviceDdnsConfig) -> DeviceDdnsOperationIdentity {
    DeviceDdnsOperationIdentity {
        enabled: config.enabled,
        provider: config.provider.trim().to_string(),
        access_key_id: config.access_key_id.trim().to_string(),
        access_key_secret: config.access_key_secret.trim().to_string(),
        domain: config.domain.trim().to_string(),
        sub_domain: config.sub_domain.trim().to_string(),
        ttl: config.ttl,
        interval_minutes: config.interval_minutes,
        ip_candidate_index: config.ip_candidate_index.max(1),
        device_id: config.device_id.trim().to_string(),
        device_mac: config.device_mac.trim().to_ascii_lowercase(),
        record_type: config.record_type.trim().to_uppercase(),
        selected_ip: config.selected_ip.trim().to_string(),
        selected_ipv6: config.selected_ipv6.trim().to_string(),
    }
}

pub(crate) fn device_ddns_identity_matches(
    config: &DeviceDdnsConfig,
    identity: &DeviceDdnsOperationIdentity,
) -> bool {
    device_ddns_identity(config) == *identity
}

pub(crate) fn device_binding_is_current(
    state: &AppState,
    binding: &DeviceDdnsConfig,
    identity: &DeviceDdnsOperationIdentity,
) -> bool {
    let config = state.config.lock().unwrap();
    if config.device_ddns_configs.is_empty() {
        return device_ddns_identity_matches(&config.device_ddns, identity);
    }
    config.device_ddns_configs.iter().rev()
        .find(|item| crate::config::device_ddns_bindings_conflict(item, binding))
        .is_some_and(|item| device_ddns_identity_matches(item, identity))
}

fn device_ddns_has_device_selector(config: &DeviceDdnsConfig) -> bool {
    !config.device_id.trim().is_empty() || !config.device_mac.trim().is_empty()
}

fn device_ddns_selector_matches(
    config: &DeviceDdnsConfig,
    device_id: &str,
    device_mac: &str,
) -> bool {
    if generated_local_machine_config(config)
        && config.device_id.trim() == "local-machine"
        && device_id.trim() == "local-machine"
    {
        return true;
    }

    device_selectors_match(&config.device_id, &config.device_mac, device_id, device_mac)
}

fn generated_local_machine_config(config: &DeviceDdnsConfig) -> bool {
    config.device_name.trim().starts_with("本机设备")
}

fn device_selectors_match(left_id: &str, left_mac: &str, right_id: &str, right_mac: &str) -> bool {
    if let (Some(left), Some(right)) = (
        crate::device_discovery::normalize_mac(left_mac),
        crate::device_discovery::normalize_mac(right_mac),
    ) {
        return left == right;
    }

    let left_id = left_id.trim();
    let right_id = right_id.trim();
    !left_id.is_empty() && !right_id.is_empty() && left_id == right_id
}

pub(crate) fn active_device_ddns_configs(config: &AppConfig) -> Vec<DeviceDdnsConfig> {
    if !config.device_ddns_configs.is_empty() {
        let mut configs = config.device_ddns_configs.clone();
        crate::config::dedupe_device_ddns_configs(&mut configs);
        return configs;
    }

    if device_ddns_has_device_selector(&config.device_ddns) {
        vec![config.device_ddns.clone()]
    } else {
        Vec::new()
    }
}

pub(crate) fn device_discovery_hints(
    configs: &[DeviceDdnsConfig],
) -> Vec<crate::device_discovery::DeviceDiscoveryHint> {
    configs
        .iter()
        .filter(|config| device_ddns_has_device_selector(config))
        .map(|config| {
            let use_candidate_index = !config.record_type.trim().eq_ignore_ascii_case("A");
            crate::device_discovery::DeviceDiscoveryHint {
                device_id: config.device_id.trim().to_string(),
                device_mac: config.device_mac.trim().to_string(),
                device_name: config.device_name.trim().to_string(),
                selected_ip: if use_candidate_index {
                    String::new()
                } else {
                    config.selected_ip.trim().to_string()
                },
                selected_ipv6: if use_candidate_index {
                    String::new()
                } else {
                    config.selected_ipv6.trim().to_string()
                },
            }
        })
        .collect()
}

fn normalize_device_ddns_payload(mut config: DeviceDdnsConfig) -> DeviceDdnsConfig {
    config.provider = config.provider.trim().to_ascii_lowercase();
    config.access_key_id = config.access_key_id.trim().to_string();
    config.access_key_secret = config.access_key_secret.trim().to_string();
    if let Some(mac) = crate::device_discovery::normalize_mac(&config.device_mac) {
        config.device_mac = mac;
    }
    if config.device_id.trim().is_empty() && !config.device_mac.is_empty() {
        config.device_id = format!("mac-{}", config.device_mac.replace(':', "-"));
    }
    config.domain = config
        .domain
        .trim()
        .trim_end_matches('.')
        .to_ascii_lowercase();
    config.sub_domain = config
        .sub_domain
        .trim()
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if config.sub_domain == "@" {
        config.sub_domain.clear();
    }
    config.record_type = config.record_type.trim().to_uppercase();
    if config.record_type != "A" && config.record_type != "AAAA" {
        config.record_type = "AAAA".to_string();
    }
    if config.ip_candidate_index == 0 {
        config.ip_candidate_index = 1;
    }
    if config.selected_ip.trim().is_empty() && !config.selected_ipv6.trim().is_empty() {
        config.selected_ip = config.selected_ipv6.trim().to_string();
    }
    if config.record_type == "AAAA" {
        config.selected_ipv6 = config.selected_ip.clone();
    }
    config
}

fn upsert_device_ddns_config(config: &mut AppConfig, device_config: DeviceDdnsConfig) {
    let device_config = normalize_device_ddns_payload(device_config);
    config.device_ddns = device_config.clone();

    if !device_ddns_has_device_selector(&device_config) {
        return;
    }

    config
        .device_ddns_configs
        .retain(|item| !crate::config::device_ddns_bindings_conflict(item, &device_config));
    config.device_ddns_configs.push(device_config);
}

fn delete_device_ddns_config_from_config(
    config: &mut AppConfig,
    device_id: &str,
    device_mac: &str,
    record_key: Option<&(String, String, String)>,
) -> bool {
    let selected = |item: &DeviceDdnsConfig| {
        device_ddns_selector_matches(item, device_id, device_mac)
            && record_key
                .is_none_or(|key| crate::config::device_ddns_record_key(item).as_ref() == Some(key))
    };
    let removed: Vec<_> = active_device_ddns_configs(config)
        .into_iter()
        .filter(&selected)
        .collect();
    let matches_removed = |item: &DeviceDdnsConfig| {
        selected(item)
            || removed
                .iter()
                .any(|removed| crate::config::device_ddns_bindings_conflict(item, removed))
    };
    let original_len = config.device_ddns_configs.len();
    config
        .device_ddns_configs
        .retain(|item| !matches_removed(item));

    let mut changed = config.device_ddns_configs.len() != original_len;
    if matches_removed(&config.device_ddns) {
        config.device_ddns = DeviceDdnsConfig::default();
        changed = true;
    }
    changed
}

fn create_device_binding(
    config: &mut AppConfig,
    binding: DeviceDdnsConfig,
) -> Result<DeviceDdnsConfig, String> {
    validate_device_ddns_config(&binding)?;
    let mut binding = normalize_device_ddns_payload(binding);
    let key = crate::config::device_ddns_record_key(&binding);
    let existing = active_device_ddns_configs(config);
    if existing
        .iter()
        .any(|item| crate::config::device_ddns_record_key(item) == key)
    {
        return Err("此域名和记录类型已存在，请编辑原绑定；新增不会覆盖已有配置".into());
    }
    binding.last_synced_ip.clear();
    binding.last_update_time.clear();
    binding.last_result.clear();
    binding.last_online = false;
    config.device_ddns_configs = existing;
    upsert_device_ddns_config(config, binding.clone());
    Ok(binding)
}

fn save_device_binding(
    config: &mut AppConfig,
    binding: DeviceDdnsConfig,
    original_record_key: Option<&(String, String, String)>,
) -> Result<(), String> {
    validate_device_ddns_config(&binding)?;
    let mut binding = normalize_device_ddns_payload(binding);
    let mut existing = active_device_ddns_configs(config);
    let next_key = crate::config::device_ddns_record_key(&binding);
    // Sync state belongs to the DNS record and may have changed since the editor opened.
    let saved = existing.iter().find(|item| crate::config::device_ddns_record_key(item) == next_key);
    binding.last_synced_ip = saved.map(|item| item.last_synced_ip.clone()).unwrap_or_default();
    binding.last_result = saved.map(|item| item.last_result.clone()).unwrap_or_default();
    binding.last_update_time = saved.map(|item| item.last_update_time.clone()).unwrap_or_default();
    binding.last_online = saved.is_some_and(|item| item.last_online);
    if let Some(original) = original_record_key {
        let index = existing
            .iter()
            .position(|item| crate::config::device_ddns_record_key(item).as_ref() == Some(original))
            .ok_or_else(|| "原绑定已变更或被删除，请刷新后重试".to_string())?;
        if !device_ddns_selector_matches(&existing[index], &binding.device_id, &binding.device_mac)
        {
            return Err("绑定的目标设备已变化，请刷新后重试".into());
        }
        if existing
            .iter()
            .enumerate()
            .any(|(i, item)| i != index && crate::config::device_ddns_record_key(item) == next_key)
        {
            return Err("此域名和记录类型已被另一条绑定使用".into());
        }
        existing.remove(index);
    }
    config.device_ddns_configs = existing;
    upsert_device_ddns_config(config, binding);
    Ok(())
}

pub(crate) fn apply_device_ddns_status_if_current(
    state: &AppState,
    identity: &DeviceDdnsOperationIdentity,
    selected_ip: Option<String>,
    last_result: String,
    last_online: Option<bool>,
    touch_update_time: bool,
) -> Result<bool, String> {
    update_config(&state.config, |cfg| {
        Ok(write_device_status(
            cfg,
            identity,
            selected_ip,
            &last_result,
            last_online,
            touch_update_time,
        ))
    })
}

fn write_device_status(
    cfg: &mut AppConfig,
    identity: &DeviceDdnsOperationIdentity,
    selected_ip: Option<String>,
    last_result: &str,
    last_online: Option<bool>,
    touch_update_time: bool,
) -> bool {
    let mut updated = false;

    for device_config in &mut cfg.device_ddns_configs {
        if device_ddns_identity_matches(device_config, identity) {
            apply_device_ddns_status(
                device_config,
                selected_ip.clone(),
                last_result,
                last_online,
                touch_update_time,
            );
            updated = true;
            break;
        }
    }

    if device_ddns_identity_matches(&cfg.device_ddns, identity) {
        apply_device_ddns_status(
            &mut cfg.device_ddns,
            selected_ip,
            last_result,
            last_online,
            touch_update_time,
        );
        updated = true;
    }

    updated
}

fn apply_device_ddns_status(
    config: &mut DeviceDdnsConfig,
    selected_ip: Option<String>,
    last_result: &str,
    last_online: Option<bool>,
    touch_update_time: bool,
) {
    if let Some(selected_ip) = selected_ip {
        config.last_synced_ip.clone_from(&selected_ip);
        config.selected_ip = selected_ip.clone();
        if config.record_type.trim().eq_ignore_ascii_case("AAAA") {
            config.selected_ipv6 = selected_ip;
        }
    }
    if let Some(last_online) = last_online {
        config.last_online = last_online;
    }
    if touch_update_time {
        config.last_update_time = Local::now().format("%Y-%m-%d %H:%M:%S").to_string();
    }
    config.last_result = last_result.to_string();
}

fn device_matches_config(device: &LanDevice, config: &DeviceDdnsConfig) -> bool {
    device_selectors_match(
        &device.id,
        &device.mac,
        &config.device_id,
        &config.device_mac,
    )
}

fn matching_device_for_config<'a>(
    config: &DeviceDdnsConfig,
    devices: &'a [LanDevice],
) -> Option<&'a LanDevice> {
    let config_mac = config.device_mac.trim();
    if !config_mac.is_empty()
        && crate::device_discovery::normalize_mac(config_mac).is_none()
        && !generated_local_machine_config(config)
    {
        return None;
    }
    if !config_mac.is_empty() {
        if let Some(device) = devices.iter().find(|device| {
            !device.mac.trim().is_empty() && device.mac.trim().eq_ignore_ascii_case(config_mac)
        }) {
            return Some(device);
        }
    }

    if generated_local_machine_config(config) && config.device_id.trim() == "local-machine" {
        return devices
            .iter()
            .find(|device| device.id.trim() == "local-machine");
    }

    devices
        .iter()
        .find(|device| device_matches_config(device, config))
}

fn global_ipv6_by_candidate_index<'a>(
    config: &DeviceDdnsConfig,
    device: &'a LanDevice,
) -> Option<&'a str> {
    let candidate_index = config.ip_candidate_index.max(1) as usize;
    device
        .global_ipv6
        .iter()
        .map(|value| value.trim())
        .filter(|value| crate::device_discovery::is_global_ipv6(value))
        .nth(candidate_index - 1)
}

/// Resolve only from this scan. Saved DNS values and historical IPv6 addresses
/// are for display and must never authorize a provider request.
pub(crate) fn resolve_device_record_value<'a>(
    config: &DeviceDdnsConfig,
    devices: &'a [LanDevice],
) -> Option<&'a str> {
    let device = matching_device_for_config(config, devices).filter(|device| device.online)?;
    if config.record_type.trim().eq_ignore_ascii_case("A") {
        let mut addresses = device.ipv4.iter().map(|ip| ip.trim()).filter(|ip| !ip.is_empty());
        let selected = config.selected_ip.trim();
        addresses.clone().find(|ip| *ip == selected).or_else(|| addresses.next())
    } else {
        global_ipv6_by_candidate_index(config, device)
    }
}

pub(crate) async fn update_device_ddns_record(
    config: &DeviceDdnsConfig,
    ip: &str,
) -> Result<String, String> {
    validate_device_ddns_config(config)?;
    let client = crate::ddns::aliyun::AliyunDdns::new(to_device_ddns_aliyun_config(config));
    if config.record_type.trim().eq_ignore_ascii_case("A") {
        client.update_record(ip, "").await
    } else {
        client.update_record("", ip).await
    }
}

// Stored bindings are normalized on load and at mutation time. Read-only
// summaries need neither a second deduplication nor copies of the credentials.
pub(crate) fn device_bindings(config: &AppConfig) -> &[DeviceDdnsConfig] {
    if config.device_ddns_configs.is_empty() && device_ddns_has_device_selector(&config.device_ddns)
    {
        std::slice::from_ref(&config.device_ddns)
    } else {
        &config.device_ddns_configs
    }
}

fn runtime_ddns_status(config: &AppConfig) -> &'static str {
    if config.ddns.enabled || device_bindings(config).iter().any(|item| item.enabled) {
        "运行中"
    } else {
        "已停止"
    }
}

fn latest_enabled_device_ddns_update_time(config: &AppConfig) -> Option<String> {
    device_bindings(config)
        .iter()
        .filter(|item| item.enabled)
        .map(|item| item.last_update_time.trim())
        .filter(|time| !time.is_empty())
        .max()
        .map(str::to_owned)
}

fn latest_runtime_ddns_update_time(config: &AppConfig) -> String {
    let global_update_time = if config.ddns.enabled {
        let update_time = crate::config::latest_ddns_update_time();
        if update_time == "暂无" {
            None
        } else {
            Some(update_time)
        }
    } else {
        None
    };

    global_update_time
        .into_iter()
        .chain(latest_enabled_device_ddns_update_time(config))
        .max()
        .unwrap_or_else(|| "暂无".to_string())
}

fn forward_rule_label(rule: &ForwardRule) -> String {
    if rule.remark.trim().is_empty() {
        format!("{}:{}", rule.listen_addr.trim(), rule.listen_port)
    } else {
        rule.remark.trim().to_string()
    }
}

fn listen_endpoint(rule: &ForwardRule) -> String {
    let listen_addr = if rule.listen_addr.trim().is_empty() {
        "::"
    } else {
        rule.listen_addr.trim()
    };
    format!("[{}]:{}", listen_addr, rule.listen_port)
}

fn describe_forward_rule(rule: &ForwardRule) -> String {
    format!(
        "[{}] {} {} → {}:{}",
        forward_rule_label(rule),
        rule.protocol.to_uppercase(),
        listen_endpoint(rule),
        rule.target_ip.trim(),
        rule.target_port
    )
}

fn validate_forward_rule(rule: &ForwardRule) -> Result<(), String> {
    if rule.listen_port == 0 {
        return Err("监听端口范围：1-65535".to_string());
    }
    if rule.target_port == 0 {
        return Err("目标端口范围：1-65535".to_string());
    }
    if rule.target_ip.trim().is_empty() {
        return Err("目标设备 IP 未填写".to_string());
    }
    Ok(())
}

fn ensure_supported_forward_mode(mode: &str) -> Result<(), String> {
    let normalized = mode.trim().to_lowercase();
    if normalized.is_empty() || normalized == "relay" {
        return Ok(());
    }

    let mode_name = match normalized.as_str() {
        "nat" => "内核 NAT",
        "forward" | "transparent" | "tproxy" => "透明源地址透传",
        _ => "系统级转发",
    };
    Err(format!(
        "当前版本仅支持普通 TCP/UDP 转发，{} 模式尚未启用",
        mode_name
    ))
}

fn reverse_proxy_label(rule: &ReverseProxyRule) -> String {
    if rule.remark.trim().is_empty() {
        rule.domain.trim().to_string()
    } else {
        rule.remark.trim().to_string()
    }
}

fn describe_reverse_proxy_rule(rule: &ReverseProxyRule) -> String {
    format!(
        "[{}] {} {}:{} -> {}:{}",
        reverse_proxy_label(rule),
        rule.protocol.to_uppercase(),
        if rule.listen_addr.trim().is_empty() {
            "::"
        } else {
            rule.listen_addr.trim()
        },
        rule.listen_port,
        rule.backend_ip.trim(),
        rule.backend_port
    )
}

fn validate_reverse_proxy_rule(rule: &ReverseProxyRule) -> Result<(), String> {
    if rule.domain.trim().is_empty() {
        return Err("外部域名未填写".to_string());
    }
    if rule.listen_port == 0 {
        return Err("监听端口范围：1-65535".to_string());
    }
    if rule.backend_ip.trim().is_empty() {
        return Err("后端地址未填写".to_string());
    }
    if rule.backend_port == 0 {
        return Err("后端端口范围：1-65535".to_string());
    }
    let tls = rule.tls.trim().to_ascii_lowercase();
    if (tls == "auto" || tls == "manual") && !rule.protocol.eq_ignore_ascii_case("HTTPS") {
        return Err("自动证书和手动证书仅支持 HTTPS 反向代理".to_string());
    }
    if tls == "auto" {
        if rule.acme_email.trim().is_empty()
            || rule.acme_access_key_id.trim().is_empty()
            || rule.acme_access_key_secret.trim().is_empty()
            || rule.acme_dns_domain.trim().is_empty()
        {
            return Err("ACME 自动证书需要邮箱、阿里云 AccessKey 和 DNS 主域名".to_string());
        }
        if !rule.acme_dns_provider.trim().eq_ignore_ascii_case("aliyun") {
            return Err("ACME 自动证书当前仅支持阿里云 DNS-01".to_string());
        }
    }
    if tls == "manual"
        && (rule.certificate_path.trim().is_empty() || rule.private_key_path.trim().is_empty())
    {
        return Err("手动证书需要填写证书文件和私钥文件路径".to_string());
    }
    Ok(())
}

fn apply_issued_certificate_to_rule(
    rule: &mut ReverseProxyRule,
    issued: &crate::certificates::IssuedCertificate,
) {
    rule.certificate_path = issued.cert_path.to_string_lossy().to_string();
    rule.private_key_path = issued.key_path.to_string_lossy().to_string();
    rule.certificate_last_issued_at = issued.issued_at.clone();
    rule.certificate_expires_at = issued.expires_at.clone();
    rule.certificate_last_error.clear();
    rule.certificate = format!("自动证书，有效期至 {}", issued.expires_at);
}

// Managers return results in listener order, which may differ from configuration order.
fn changed_rule_statuses<'a>(
    rules: impl Iterator<Item = (&'a str, &'a str)>,
    results: impl Iterator<Item = (String, String)>,
) -> Vec<(usize, String)> {
    let mut statuses: std::collections::HashMap<_, _> = results.collect();
    rules.enumerate()
        .filter_map(|(index, (id, previous))| {
            let status = statuses.remove(id)?;
            (status != previous).then_some((index, status))
        })
        .collect()
}

pub(crate) async fn reapply_webdav(state: &AppState) -> WebDavRuntimeStatus {
    let mut manager = state.webdav_manager.lock().await;
    let config = {
        let config = state.config.lock().unwrap();
        config.webdav.clone()
    };
    manager.apply(&config).await
}

async fn webdav_config_from_request(
    existing: &WebDavConfig,
    request: SaveWebDavConfigRequest,
) -> Result<WebDavConfig, String> {
    let mut accounts = Vec::with_capacity(request.accounts.len());
    for input in request.accounts {
        let existing_account = existing
            .accounts
            .iter()
            .find(|account| !input.id.trim().is_empty() && account.id == input.id);
        let id = existing_account
            .map(|account| account.id.clone())
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        if accounts
            .iter()
            .any(|account: &WebDavAccount| account.id == id)
        {
            return Err("WebDAV 账号标识重复，请重新加载配置".to_string());
        }
        let password_hash = if input.password.is_empty() {
            existing_account
                .map(|account| account.password_hash.clone())
                .unwrap_or_default()
        } else {
            let password = input.password;
            tokio::task::spawn_blocking(move || hash_webdav_password(&password))
                .await
                .map_err(|error| format!("生成 WebDAV 密码哈希失败：{}", error))??
        };
        accounts.push(WebDavAccount {
            id,
            username: input.username.trim().to_string(),
            password_hash,
            read_only: input.read_only,
            enabled: input.enabled,
        });
    }

    let config = WebDavConfig {
        enabled: request.enabled,
        listen_addr: request.listen_addr.trim().to_string(),
        listen_port: request.listen_port,
        root_path: request.root_path.trim().to_string(),
        global_read_only: request.global_read_only,
        accounts,
    };
    validate_webdav_config(&config)?;
    Ok(config)
}

fn webdav_config_view(
    config: &WebDavConfig,
    status: WebDavRuntimeStatus,
    last_used: &std::collections::HashMap<String, String>,
) -> WebDavConfigView {
    WebDavConfigView {
        enabled: config.enabled,
        listen_addr: config.listen_addr.clone(),
        listen_port: config.listen_port,
        root_path: config.root_path.clone(),
        global_read_only: config.global_read_only,
        accounts: config
            .accounts
            .iter()
            .map(|account| WebDavAccountView {
                id: account.id.clone(),
                username: account.username.clone(),
                read_only: account.read_only,
                enabled: account.enabled,
                password_configured: !account.password_hash.trim().is_empty(),
                last_used: last_used.get(&account.id).cloned().unwrap_or_default(),
            })
            .collect(),
        status,
    }
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn get_runtime_status(
    state: State<'_, AppState>,
    allow_cached: Option<bool>,
) -> Result<RuntimeStatus, String> {
    let interface = read_config(&state.config)?.ipv6_interface.clone();
    let cached = allow_cached.unwrap_or(false);
    let (ipv4, ipv6) = tokio::join!(
        crate::ddns::display_public_ipv4(cached),
        crate::ddns::display_local_ipv6(interface, cached),
    );
    let cfg = read_config(&state.config)?;
    let enabled_count = cfg.forward_rules.iter().filter(|r| r.enabled).count();
    let enabled_reverse_proxy_count = cfg.reverse_proxy_rules.iter().filter(|r| r.enabled).count();
    let uptime = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs().saturating_sub(start_time_secs()))
        .unwrap_or(0);

    Ok(RuntimeStatus {
        version: env!("CARGO_PKG_VERSION").to_string(),
        public_ipv4: ipv4,
        public_ipv6: ipv6,
        ddns_status: runtime_ddns_status(&cfg).to_string(),
        last_update_time: latest_runtime_ddns_update_time(&cfg),
        rule_count: cfg.forward_rules.len() as u32,
        enabled_rule_count: enabled_count as u32,
        reverse_proxy_rule_count: cfg.reverse_proxy_rules.len() as u32,
        enabled_reverse_proxy_rule_count: enabled_reverse_proxy_count as u32,
        uptime,
    })
}

#[tauri::command]
pub async fn get_ddns_config(state: State<'_, AppState>) -> Result<DdnsConfig, String> {
    Ok(read_config(&state.config)?.ddns.clone())
}

#[tauri::command]
pub async fn save_ddns_config(
    state: State<'_, AppState>,
    config: DdnsConfig,
) -> Result<(), String> {
    let domain = ddns_domain(&config);
    update_config(&state.config, |cfg| {
        let mut next = config;
        crate::cloud::resolve_ddns(cfg, &mut next)?;
        cfg.ddns = next;
        crate::cloud::restore_accounts(cfg);
        Ok(())
    })?;
    state.ddns_config_changed.send_replace(());
    add_log("info", "DDNS", &format!("DDNS 配置已保存：{}", domain));
    Ok(())
}

#[tauri::command]
pub async fn test_ddns_connection(
    state: State<'_, AppState>,
    config: Option<DdnsConfig>,
) -> Result<String, String> {
    let ddns_config = match config {
        Some(mut config) => {
            crate::cloud::resolve_ddns(&*read_config(&state.config)?, &mut config)?;
            config
        }
        None => read_config(&state.config)?.ddns.clone(),
    };
    validate_ddns_config(&ddns_config)?;
    let client = crate::ddns::aliyun::AliyunDdns::new(ddns_config);
    let result = client.test_connection().await?;
    Ok(result)
}

#[tauri::command]
pub async fn trigger_ddns_update(
    state: State<'_, AppState>,
    config: Option<DdnsConfig>,
) -> Result<String, String> {
    let ddns_config = match config {
        Some(mut config) => {
            crate::cloud::resolve_ddns(&*read_config(&state.config)?, &mut config)?;
            config
        }
        None => read_config(&state.config)?.ddns.clone(),
    };
    if !ddns_config.enabled {
        return Err("DDNS 未启用".to_string());
    }
    validate_ddns_config(&ddns_config)?;
    let (ipv4, ipv6) = if ddns_config.record_type.eq_ignore_ascii_case("AAAA") {
        let interface = read_config(&state.config)?.ipv6_interface.clone();
        (
            String::new(),
            crate::ddns::fresh_local_ipv6(interface).await,
        )
    } else {
        (crate::ddns::get_public_ipv4().await, String::new())
    };
    let domain = ddns_domain(&ddns_config);
    let client = crate::ddns::aliyun::AliyunDdns::new(ddns_config);
    let result = client.update_record(&ipv4, &ipv6).await?;
    add_log(
        "info",
        "DDNS",
        &format!("DDNS 手动更新完成：{}，{}", domain, result),
    );
    Ok(result)
}

#[tauri::command]
pub async fn get_ddns_current_record(state: State<'_, AppState>) -> Result<String, String> {
    let ddns = read_config(&state.config)?.ddns.clone();
    validate_ddns_config(&ddns)?;
    let client = crate::ddns::aliyun::AliyunDdns::new(ddns);
    client.describe_record().await
}

#[tauri::command]
pub async fn list_network_interfaces() -> Result<Vec<NetworkInterfaceInfo>, String> {
    Ok(crate::ddns::list_network_interfaces())
}

#[tauri::command]
pub async fn get_ipv6_interface(state: State<'_, AppState>) -> Result<String, String> {
    let cfg = read_config(&state.config)?;
    Ok(cfg.ipv6_interface.clone())
}

#[tauri::command]
pub async fn set_ipv6_interface(
    state: State<'_, AppState>,
    interface_name: String,
) -> Result<(), String> {
    let normalized_name = interface_name.trim().to_string();
    update_config(&state.config, |cfg| {
        cfg.ipv6_interface.clone_from(&normalized_name);
        Ok(())
    })?;
    state.ddns_config_changed.send_replace(());
    add_log(
        "info",
        "网络",
        &format!(
            "IPv6 绑定网卡已设置为：{}",
            if normalized_name.is_empty() {
                "自动选择"
            } else {
                normalized_name.as_str()
            }
        ),
    );
    Ok(())
}

#[tauri::command]
pub async fn list_lan_devices(state: State<'_, AppState>) -> Result<Vec<LanDevice>, String> {
    let configs = active_device_ddns_configs(&*read_config(&state.config)?);
    refresh_device_addresses(&state, &configs)
        .await
        .map(std::sync::Arc::unwrap_or_clone)
}

pub(crate) async fn refresh_device_addresses(
    state: &AppState,
    configs: &[DeviceDdnsConfig],
) -> Result<std::sync::Arc<Vec<LanDevice>>, String> {
    state
        .scans
        .run(
            device_discovery_hints(configs),
            crate::device_discovery::scan_lan_devices_with_hints,
        )
        .await
}

#[tauri::command]
pub async fn get_device_ddns_config(
    state: State<'_, AppState>,
) -> Result<DeviceDdnsConfig, String> {
    let cfg = read_config(&state.config)?;
    Ok(active_device_ddns_configs(&cfg)
        .into_iter()
        .next()
        .unwrap_or_else(|| cfg.device_ddns.clone()))
}

#[tauri::command]
pub async fn list_device_ddns_configs(
    state: State<'_, AppState>,
) -> Result<Vec<DeviceDdnsConfig>, String> {
    let cfg = read_config(&state.config)?;
    Ok(active_device_ddns_configs(&cfg))
}

#[tauri::command]
pub async fn create_device_ddns_config(
    state: State<'_, AppState>,
    config: DeviceDdnsConfig,
) -> Result<DeviceDdnsConfig, String> {
    let binding = update_config(&state.config, |cfg| {
        let mut binding = config;
        crate::cloud::resolve_device(cfg, &mut binding)?;
        let saved = create_device_binding(cfg, binding)?;
        crate::cloud::restore_accounts(cfg);
        Ok(saved)
    })?;
    state.ddns_config_changed.send_replace(());
    crate::config::add_service_log(
        crate::status_snapshot::binding_id(&binding),
        "info",
        "设备DDNS",
        &format!("已新增设备 DDNS 绑定：{}", device_ddns_domain(&binding)),
    );
    Ok(binding)
}

#[tauri::command]
pub async fn save_device_ddns_config(
    state: State<'_, AppState>,
    config: DeviceDdnsConfig,
    original_record_key: Option<(String, String, String)>,
) -> Result<(), String> {
    let domain = device_ddns_domain(&config);
    let device_name = config.device_name.trim().to_string();
    let service_id = crate::status_snapshot::binding_id(&config);
    update_config(&state.config, |cfg| {
        let mut binding = config;
        crate::cloud::resolve_device(cfg, &mut binding)?;
        save_device_binding(cfg, binding, original_record_key.as_ref())?;
        crate::cloud::restore_accounts(cfg);
        Ok(())
    })?;
    state.ddns_config_changed.send_replace(());
    crate::config::add_service_log(
        service_id,
        "info",
        "设备DDNS",
        &format!(
            "设备 DDNS 配置已保存：{}{}",
            if device_name.is_empty() {
                "未命名设备".to_string()
            } else {
                device_name
            },
            if domain == "未配置域名" {
                String::new()
            } else {
                format!(" -> {}", domain)
            }
        ),
    );
    Ok(())
}

#[tauri::command]
pub async fn delete_device_ddns_config(
    state: State<'_, AppState>,
    device_id: String,
    device_mac: String,
    record_key: Option<(String, String, String)>,
) -> Result<(), String> {
    let changed = update_config(&state.config, |cfg| {
        Ok(delete_device_ddns_config_from_config(
            cfg,
            &device_id,
            &device_mac,
            record_key.as_ref(),
        ))
    })?;
    if changed {
        state.ddns_config_changed.send_replace(());
        add_log("info", "设备DDNS", "设备 DDNS 绑定已解除");
    } else if record_key.is_some() {
        return Err("原绑定已变更或被删除，请刷新后重试".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn get_device_ddns_current_record(state: State<'_, AppState>) -> Result<String, String> {
    let device_config = get_device_ddns_config(state).await?;
    validate_device_ddns_config(&device_config)?;
    let client = crate::ddns::aliyun::AliyunDdns::new(to_device_ddns_aliyun_config(&device_config));
    client.describe_record().await
}

#[derive(Serialize)]
pub struct DeviceSyncReport {
    message: String,
    offline: bool,
    devices: Vec<LanDevice>,
}

#[tauri::command]
pub async fn trigger_device_ddns_update(
    state: State<'_, AppState>,
    config: Option<DeviceDdnsConfig>,
) -> Result<DeviceSyncReport, String> {
    let (device_config, hint_configs) = {
        let cfg = read_config(&state.config)?;
        let device_config = match config {
            Some(mut config) => {
                crate::cloud::resolve_device(&cfg, &mut config)?;
                config
            }
            None => active_device_ddns_configs(&cfg)
                .into_iter()
                .find(|config| config.enabled)
                .unwrap_or_else(|| cfg.device_ddns.clone()),
        };
        let mut hint_configs = active_device_ddns_configs(&cfg);
        if let Some(existing) = hint_configs
            .iter()
            .position(|config| crate::config::device_ddns_bindings_conflict(config, &device_config))
        {
            hint_configs[existing] = device_config.clone();
        } else if device_ddns_has_device_selector(&device_config) {
            hint_configs.push(device_config.clone());
        }
        (device_config, hint_configs)
    };
    let identity = device_ddns_identity(&device_config);

    if !device_config.enabled {
        return Err("设备 DDNS 未启用".to_string());
    }
    validate_device_ddns_config(&device_config)?;

    let was_saved = device_binding_is_current(&state, &device_config, &identity);
    let devices = refresh_device_addresses(&state, &hint_configs).await?;
    if was_saved && !device_binding_is_current(&state, &device_config, &identity) {
        return Err("地址刷新期间 DDNS 绑定已变更，请重新同步".into());
    }
    let Some(ip) = resolve_device_record_value(&device_config, &devices) else {
        crate::record_device_ddns_offline(&state, &device_config, &identity)?;
        return Ok(DeviceSyncReport {
            message: crate::DEVICE_DDNS_OFFLINE_RESULT.into(),
            offline: true,
            devices: std::sync::Arc::unwrap_or_clone(devices),
        });
    };
    let domain = device_ddns_domain(&device_config);
    let update_result = update_device_ddns_record(&device_config, ip).await;

    match update_result {
        Ok(result) => {
            match apply_device_ddns_status_if_current(
                &state,
                &identity,
                Some(ip.to_owned()),
                result.clone(),
                Some(true),
                true,
            ) {
                Ok(true) => {}
                Ok(false) => add_log(
                    "warn",
                    "设备DDNS",
                    &format!("设备 DDNS 配置已变化，跳过本次手动更新结果写入：{}", domain),
                ),
                Err(error) => add_log(
                    "error",
                    "设备DDNS",
                    &format!("设备 DDNS 手动更新结果写入失败：{}，{}", domain, error),
                ),
            }

            crate::config::add_service_log(
                crate::status_snapshot::binding_id(&device_config),
                "info",
                "设备DDNS",
                &format!("设备 DDNS 手动更新完成：{} -> {}，{}", domain, ip, result),
            );
            Ok(DeviceSyncReport {
                message: result,
                offline: false,
                devices: std::sync::Arc::unwrap_or_clone(devices),
            })
        }
        Err(error) => {
            match apply_device_ddns_status_if_current(
                &state,
                &identity,
                None,
                error.clone(),
                Some(true),
                true,
            ) {
                Ok(true) => {}
                Ok(false) => add_log(
                    "warn",
                    "设备DDNS",
                    &format!("设备 DDNS 配置已变化，跳过本次手动失败结果写入：{}", domain),
                ),
                Err(save_error) => add_log(
                    "error",
                    "设备DDNS",
                    &format!("设备 DDNS 手动失败结果写入失败：{}，{}", domain, save_error),
                ),
            }

            crate::config::add_service_log(
                crate::status_snapshot::binding_id(&device_config),
                "error",
                "设备DDNS",
                &format!("设备 DDNS 手动更新失败：{}，{}", domain, error),
            );
            Err(error)
        }
    }
}

#[tauri::command]
pub async fn issue_reverse_proxy_certificate(
    webview: tauri::Webview,
    progress: Option<tauri::ipc::JavaScriptChannelId>,
    state: State<'_, AppState>,
    rule_id: String,
) -> Result<ReverseProxyRule, String> {
    let progress = progress.map(|id| id.channel_on(webview));
    renewals::issue(&state, &rule_id, true, progress).await
}

#[tauri::command]
pub async fn get_webdav_config(state: State<'_, AppState>) -> Result<WebDavConfigView, String> {
    let config = read_config(&state.config)?.webdav.clone();
    let manager = state.webdav_manager.lock().await;
    Ok(webdav_config_view(
        &config,
        manager.status(),
        &manager.account_last_used(),
    ))
}

#[tauri::command]
pub async fn save_webdav_config(
    state: State<'_, AppState>,
    request: SaveWebDavConfigRequest,
) -> Result<WebDavConfigView, String> {
    let original = read_config(&state.config)?.webdav.clone();
    let webdav_config = webdav_config_from_request(&original, request).await?;
    update_config(&state.config, |cfg| {
        if cfg.webdav != original {
            return Err("文件服务配置已变更，请刷新后重试".into());
        }
        cfg.webdav.clone_from(&webdav_config);
        Ok(())
    })?;
    add_log(
        "info",
        "WebDAV",
        &format!(
            "WebDAV 配置已保存：{}:{}，{} 个账号",
            webdav_config.listen_addr,
            webdav_config.listen_port,
            webdav_config.accounts.len()
        ),
    );
    let status = reapply_webdav(&state).await;
    let manager = state.webdav_manager.lock().await;
    Ok(webdav_config_view(
        &webdav_config,
        status,
        &manager.account_last_used(),
    ))
}

#[tauri::command]
pub async fn set_webdav_enabled(
    state: State<'_, AppState>,
    enabled: bool,
) -> Result<WebDavConfigView, String> {
    let webdav_config = update_config(&state.config, |cfg| {
        cfg.webdav.enabled = enabled;
        validate_webdav_config(&cfg.webdav)?;
        Ok(cfg.webdav.clone())
    })?;
    add_log(
        "info",
        "WebDAV",
        if enabled {
            "WebDAV 服务已启用"
        } else {
            "WebDAV 服务已停用"
        },
    );
    let status = reapply_webdav(&state).await;
    let manager = state.webdav_manager.lock().await;
    Ok(webdav_config_view(
        &webdav_config,
        status,
        &manager.account_last_used(),
    ))
}

#[tauri::command]
pub async fn test_webdav_service(state: State<'_, AppState>) -> Result<String, String> {
    let config = read_config(&state.config)?.webdav.clone();
    let status = state.webdav_manager.lock().await.status();
    if status.state != "running" {
        return Err(status.message);
    }
    let result = probe_webdav_listener(&config).await?;
    add_log("info", "WebDAV", &result);
    Ok(result)
}

#[tauri::command]
pub async fn select_webdav_directory(app: AppHandle) -> Result<Option<String>, String> {
    let selected = tokio::task::spawn_blocking(move || app.dialog().file().blocking_pick_folder())
        .await
        .map_err(|error| format!("打开目录选择器失败：{}", error))?;
    selected
        .map(|path| {
            path.into_path()
                .map(|path| path.to_string_lossy().to_string())
                .map_err(|error| format!("读取所选目录失败：{}", error))
        })
        .transpose()
}

#[tauri::command]
pub async fn get_recent_logs(limit: Option<usize>) -> Result<Vec<LogEntry>, String> {
    Ok(crate::config::get_logs(limit.unwrap_or(usize::MAX)))
}

#[tauri::command]
pub async fn get_log_changes(after_id: Option<String>) -> Result<crate::config::LogChanges, String> {
    crate::config::get_log_changes(after_id.as_deref())
}

#[tauri::command]
pub async fn clear_logs() -> Result<(), String> {
    crate::config::clear_logs();
    add_log("info", "日志", "日志已清空");
    Ok(())
}

#[tauri::command]
pub async fn restart_app(app: AppHandle) {
    add_log("info", "系统", "用户从偏好设置重启应用");
    app.restart();
}

#[tauri::command]
pub fn get_start_minimized(state: State<'_, AppState>) -> Result<bool, String> {
    Ok(read_config(&state.config)?.start_minimized)
}

#[tauri::command]
pub fn set_start_minimized(state: State<'_, AppState>, enabled: bool) -> Result<(), String> {
    update_config(&state.config, |cfg| {
        cfg.start_minimized = enabled;
        Ok(())
    })
}

#[tauri::command]
pub async fn get_auto_start() -> Result<bool, String> {
    Ok(crate::autostart::is_autostart_enabled())
}

#[tauri::command]
pub async fn set_auto_start(state: State<'_, AppState>, enabled: bool) -> Result<(), String> {
    crate::autostart::set_autostart(enabled)?;

    update_config(&state.config, |cfg| {
        cfg.auto_start = enabled;
        Ok(())
    })?;

    add_log(
        "info",
        "自启动",
        if enabled {
            "系统启动后自动运行已启用"
        } else {
            "系统启动后自动运行已关闭"
        },
    );
    Ok(())
}

#[tauri::command]
pub async fn get_auto_update_check(state: State<'_, AppState>) -> Result<bool, String> {
    Ok(read_config(&state.config)?.auto_check_updates)
}

#[tauri::command]
pub async fn set_auto_update_check(
    state: State<'_, AppState>,
    enabled: bool,
) -> Result<(), String> {
    update_config(&state.config, |cfg| {
        cfg.auto_check_updates = enabled;
        Ok(())
    })?;
    add_log(
        "info",
        "更新",
        if enabled {
            "自动检查更新已启用"
        } else {
            "自动检查更新已关闭"
        },
    );
    Ok(())
}

enum Installer {
    Signed(Box<Update>, &'static str),
    Github(GithubReleaseAsset, UpdateAssetKind),
}

struct Candidate {
    version: String,
    notes: String,
    installer: Installer,
}

impl Candidate {
    fn source(&self) -> (&str, Option<u64>, Verification<'_>) {
        match &self.installer {
            Installer::Signed(update, key) => (
                update.download_url.as_str(),
                None,
                Verification::Signed {
                    public_key: key,
                    signature: &update.signature,
                },
            ),
            Installer::Github(asset, kind) => (
                &asset.browser_download_url,
                asset.size,
                Verification::Release {
                    kind: *kind,
                    digest: asset.digest.as_deref(),
                },
            ),
        }
    }

    fn info(&self, cache: &Path) -> AppUpdateResult {
        let (url, _, verification) = self.source();
        let path = update_download::ready_path(cache, url, &verification);
        let staged = path.as_ref().is_some_and(|p| p.is_file());
        let verification = if matches!(self.installer, Installer::Signed(..)) {
            "signed"
        } else {
            "github_https"
        };
        AppUpdateResult {
            status: "available".into(),
            current_version: env!("CARGO_PKG_VERSION").into(),
            latest_version: self.version.clone(),
            notes: self.notes.clone(),
            verification: verification.into(),
            message: if staged {
                format!("{} 已下载，等待确认安装", self.version)
            } else {
                format!("发现新版本 {}", self.version)
            },
            staged,
            can_stage: path.is_some(),
        }
    }
}

fn update_cache(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_cache_dir()
        .map_err(|_| "无法定位更新缓存目录")?
        .join("updates"))
}

async fn candidate(
    app: &AppHandle,
    network: &UpdateNetwork,
    channel: update_notes::UpdateChannel,
) -> Result<Option<Candidate>, String> {
    let current = env!("CARGO_PKG_VERSION");
    let chosen = update_notes::selected(network, channel).await?;
    if chosen
        .as_ref()
        .is_some_and(|r| !is_release_version_newer(current, &r.tag_name))
    {
        return Ok(None);
    }
    if let Some(key) = embedded_updater_public_key() {
        let tag = chosen.as_ref().map(|r| r.tag_name.as_str());
        let Some(update) = available_app_update(app, network, tag).await? else {
            return Ok(None);
        };
        if tag.is_some_and(|tag| !update_versions_match(tag, &update.version)) {
            return Err("签名更新清单的版本与所选渠道不符".into());
        }
        validate_github_asset_url(update.download_url.as_str())?;
        return Ok(Some(Candidate {
            version: update.version.clone(),
            notes: update.body.clone().unwrap_or_default(),
            installer: Installer::Signed(Box::new(update), key),
        }));
    }
    let kind = current_update_asset_kind()?;
    let client = network.client()?;
    let release = match chosen {
        Some(release) => release,
        None => fetch_latest_github_release(&client).await?,
    };
    let version = release.tag_name.trim().to_string();
    if parse_release_version(&version).is_none() {
        return Err("GitHub 最新版本号无效".into());
    }
    if !is_release_version_newer(current, &version) {
        return Ok(None);
    }
    let asset = select_github_update_asset(&release, kind).ok_or_else(|| {
        format!(
            "GitHub Release {} 未找到{}（期望文件后缀 {}）",
            version,
            kind.label(),
            kind.asset_suffix()
        )
    })?;
    validate_github_asset_url(&asset.browser_download_url)?;
    verify_inferred_update_asset(&client, &release, asset).await?;
    let asset = asset.clone();
    Ok(Some(Candidate {
        version,
        notes: release.body,
        installer: Installer::Github(asset, kind),
    }))
}

#[tauri::command]
pub async fn check_app_update(
    app: AppHandle,
    channel: Option<update_notes::UpdateChannel>,
) -> Result<AppUpdateResult, String> {
    let network = UpdateNetwork::detect().await;
    let current = env!("CARGO_PKG_VERSION");
    if let Some(found) = candidate(&app, &network, channel.unwrap_or_default()).await? {
        let result = found.info(&update_cache(&app)?);
        add_log("info", "更新", &result.message);
        Ok(result)
    } else {
        Ok(AppUpdateResult {
            status: "up_to_date".into(),
            current_version: current.into(),
            latest_version: current.into(),
            message: "已是当前渠道最新版本".into(),
            notes: String::new(),
            staged: false,
            can_stage: false,
            verification: if embedded_updater_public_key().is_some() {
                "signed"
            } else {
                "github_https"
            }
            .into(),
        })
    }
}

// Serialise both paths. A background request can never launch an installer,
// and cancellation only applies to background transfers.
static UPDATE_LOCK: TokioMutex<()> = TokioMutex::const_new(());
static PREPARING: Mutex<Option<tokio_util::sync::CancellationToken>> = Mutex::new(None);

#[tauri::command]
pub fn cancel_update_download() {
    if let Some(token) = PREPARING.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
        token.cancel();
    }
}

#[tauri::command]
pub async fn prepare_app_update(
    app: AppHandle,
    expected_version: String,
    channel: Option<update_notes::UpdateChannel>,
    on_progress: Channel<UpdateProgress>,
) -> Result<AppUpdateResult, String> {
    let _guard = UPDATE_LOCK
        .try_lock()
        .map_err(|_| "已有更新正在下载或安装")?;
    let cancel = tokio_util::sync::CancellationToken::new();
    *PREPARING.lock().unwrap_or_else(|e| e.into_inner()) = Some(cancel.clone());
    let result = tokio::select! {
        _ = cancel.cancelled() => Err("已取消预下载".into()),
        result = run_update(app, expected_version, channel.unwrap_or_default(), on_progress, false) => result,
    };
    *PREPARING.lock().unwrap_or_else(|e| e.into_inner()) = None;
    result
}

#[tauri::command]
pub async fn install_app_update(
    app: AppHandle,
    expected_version: String,
    channel: Option<update_notes::UpdateChannel>,
    on_progress: Channel<UpdateProgress>,
) -> Result<AppUpdateResult, String> {
    let _guard = UPDATE_LOCK
        .try_lock()
        .map_err(|_| "已有更新正在下载或安装")?;
    run_update(
        app,
        expected_version,
        channel.unwrap_or_default(),
        on_progress,
        true,
    )
    .await
}

async fn run_update(
    app: AppHandle,
    expected_version: String,
    channel: update_notes::UpdateChannel,
    on_progress: Channel<UpdateProgress>,
    install: bool,
) -> Result<AppUpdateResult, String> {
    let send = |event| {
        let _ = on_progress.send(event);
    };
    let mut progress = Progress::new(&send);
    progress.phase("checking", "正在核对更新版本");
    let network = UpdateNetwork::detect().await;
    let cache = update_cache(&app)?;
    let found = candidate(&app, &network, channel)
        .await?
        .ok_or("当前没有可安装的新版本，请重新检查更新")?;
    if !is_release_version_newer(env!("CARGO_PKG_VERSION"), &found.version)
        || !update_versions_match(&expected_version, &found.version)
    {
        return Err(format!(
            "可用版本已从 {} 变更为 {}，请重新确认后安装",
            expected_version, found.version
        ));
    }
    let (url, size, verification) = found.source();
    let ready = update_download::ready_path(&cache, url, &verification);
    if !install && ready.is_none() {
        return Err("此版本缺少可复核的校验信息，只支持手动下载安装".into());
    }
    let mut info = found.info(&cache);
    if install {
        add_log(
            "info",
            "更新",
            &format!("用户已确认安装 {}（{}）", found.version, info.verification),
        );
    }
    let bytes = update_download::download(
        &network.client()?,
        url,
        size,
        verification,
        &cache,
        &mut progress,
    )
    .await
    .inspect_err(|error| {
        add_log(
            "error",
            "更新",
            &format!(
                "下载或校验失败（已接收 {} 字节）：{error}",
                progress.downloaded
            ),
        )
    })?;
    if !install {
        update_download::stage_verified(ready.as_deref().ok_or("不能缓存此版本")?, &bytes).await?;
        info.staged = true;
        info.message = format!("{} 已下载并校验，等待确认安装", found.version);
        add_log("info", "更新", &info.message);
        return Ok(info);
    }
    match found.installer {
        Installer::Signed(update, _) => {
            progress.phase("installing", "签名验证通过，正在安装");
            update
                .install(&bytes)
                .map_err(|_| "签名验证已通过，但无法安装更新，请检查应用目录权限和磁盘空间")?;
            #[cfg(target_os = "macos")]
            clear_macos_application_quarantine()?;
            if let Some(path) = ready {
                let _ = tokio::fs::remove_file(path).await;
            }
            add_log(
                "info",
                "更新",
                &format!("版本 {} 已安装，正在重启应用", found.version),
            );
            app.restart();
        }
        Installer::Github(asset, kind) => {
            progress.phase("installing", "更新包校验通过，正在启动安装程序");
            install_unsigned_app_update(&app, &asset, kind, &bytes).await?;
            if let Some(path) = ready {
                let _ = tokio::fs::remove_file(path).await;
            }
            info.status = "installed".into();
            info.message = format!("版本 {} 已下载，正在安装并重启应用", found.version);
            info.staged = false;
            add_log("info", "更新", &info.message);
            Ok(info)
        }
    }
}

async fn install_unsigned_app_update(
    app: &AppHandle,
    asset: &GithubReleaseAsset,
    kind: UpdateAssetKind,
    bytes: &[u8],
) -> Result<(), String> {
    let (dir, package_path) = stage_installer(&asset.name, bytes).await?;
    start_unsigned_update_installer(kind, &package_path)?;
    let _ = dir.keep();
    let app_to_exit = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(500)).await;
        app_to_exit.exit(0);
    });
    Ok(())
}

// ---------------------------------------------------------------------------
// Record process start time (used for uptime calculation)
// ---------------------------------------------------------------------------

static START_TIME: std::sync::OnceLock<u64> = std::sync::OnceLock::new();

#[cfg(test)]
#[path = "commands_regression_tests.rs"]
mod regression_tests;

pub fn record_start_time() {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    START_TIME.get_or_init(|| secs);
}

fn start_time_secs() -> u64 {
    START_TIME.get().copied().unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lan_device(id: &str, mac: &str, global_ipv6: Vec<&str>) -> LanDevice {
        let global_ipv6 = global_ipv6
            .into_iter()
            .map(|value| value.to_string())
            .collect::<Vec<_>>();

        LanDevice {
            id: id.to_string(),
            display_name: id.to_string(),
            hostname: String::new(),
            mac: mac.to_string(),
            ipv4: vec!["192.168.110.95".to_string()],
            ipv6: global_ipv6.clone(),
            global_ipv6,
            online: true,
            source: "test".to_string(),
            last_seen: "2026-05-18T00:00:00Z".to_string(),
        }
    }

    #[test]
    fn resolve_device_ipv6_uses_first_candidate_by_default() {
        let config = DeviceDdnsConfig {
            device_id: "device-1".to_string(),
            selected_ipv6: "2408:8200::11".to_string(),
            selected_ip: "2408:8200::11".to_string(),
            ..DeviceDdnsConfig::default()
        };
        let devices = vec![lan_device(
            "device-1",
            "aa:bb:cc:dd:ee:ff",
            vec!["2408:8200::10", "2408:8200::11"],
        )];

        assert_eq!(
            resolve_device_record_value(&config, &devices),
            Some("2408:8200::10")
        );
    }

    #[test]
    fn resolve_device_ipv6_uses_configured_candidate_index() {
        let config = DeviceDdnsConfig {
            device_id: "device-1".to_string(),
            ip_candidate_index: 2,
            selected_ipv6: "2408:8200::10".to_string(),
            selected_ip: "2408:8200::10".to_string(),
            ..DeviceDdnsConfig::default()
        };
        let devices = vec![lan_device(
            "device-1",
            "aa:bb:cc:dd:ee:ff",
            vec!["2408:8200::10", "2408:8200::11"],
        )];

        assert_eq!(
            resolve_device_record_value(&config, &devices),
            Some("2408:8200::11")
        );
    }

    #[test]
    fn resolve_device_ipv6_falls_back_to_first_global_ipv6_for_device_id_match() {
        let config = DeviceDdnsConfig {
            device_id: "device-1".to_string(),
            ..DeviceDdnsConfig::default()
        };
        let devices = vec![lan_device(
            "device-1",
            "aa:bb:cc:dd:ee:ff",
            vec!["2408:8200::10", "2408:8200::11"],
        )];

        assert_eq!(
            resolve_device_record_value(&config, &devices),
            Some("2408:8200::10")
        );
    }

    #[test]
    fn resolve_device_ipv6_returns_error_when_device_is_missing() {
        let config = DeviceDdnsConfig {
            device_id: "missing-device".to_string(),
            ..DeviceDdnsConfig::default()
        };
        let devices = vec![lan_device(
            "device-1",
            "aa:bb:cc:dd:ee:ff",
            vec!["2408:8200::10"],
        )];

        assert!(resolve_device_record_value(&config, &devices).is_none());
    }

    #[test]
    fn resolve_device_ipv6_falls_back_when_selected_ipv6_disappeared() {
        let config = DeviceDdnsConfig {
            device_id: "device-1".to_string(),
            selected_ipv6: "2408:8200::10".to_string(),
            ..DeviceDdnsConfig::default()
        };
        let devices = vec![lan_device(
            "device-1",
            "aa:bb:cc:dd:ee:ff",
            vec!["2408:8200::20"],
        )];

        assert_eq!(
            resolve_device_record_value(&config, &devices),
            Some("2408:8200::20")
        );
    }

    #[test]
    fn resolve_device_ipv6_ignores_selected_ipv6_outside_stable_candidates() {
        let config = DeviceDdnsConfig {
            device_id: "device-1".to_string(),
            selected_ipv6: "2408:8200::1".to_string(),
            selected_ip: "2408:8200::1".to_string(),
            ..DeviceDdnsConfig::default()
        };
        let mut device = lan_device("device-1", "aa:bb:cc:dd:ee:ff", vec!["2408:8200::2"]);
        device.ipv6.insert(0, "2408:8200::1".to_string());
        let devices = vec![device];

        assert_eq!(
            resolve_device_record_value(&config, &devices),
            Some("2408:8200::2")
        );
    }

    #[test]
    fn refreshed_ipv6_replaces_a_stale_selected_address() {
        let config = DeviceDdnsConfig {
            device_id: "device-1".to_string(),
            selected_ipv6: "2408:8200::10".to_string(),
            selected_ip: "2408:8200::10".to_string(),
            ..DeviceDdnsConfig::default()
        };
        let devices = vec![lan_device(
            "device-1",
            "aa:bb:cc:dd:ee:ff",
            vec!["2408:8200::20"],
        )];

        assert_eq!(resolve_device_record_value(&config, &devices).unwrap(), "2408:8200::20");
    }

    #[test]
    fn refreshed_ipv6_keeps_the_current_candidate() {
        let config = DeviceDdnsConfig {
            device_id: "device-1".to_string(),
            selected_ipv6: "2408:8200::10".to_string(),
            selected_ip: "2408:8200::10".to_string(),
            ..DeviceDdnsConfig::default()
        };
        let devices = vec![lan_device(
            "device-1",
            "aa:bb:cc:dd:ee:ff",
            vec!["2408:8200::10"],
        )];

        assert_eq!(resolve_device_record_value(&config, &devices).unwrap(), "2408:8200::10");
    }

    #[test]
    fn resolve_device_record_value_uses_ipv4_for_a_record() {
        let config = DeviceDdnsConfig {
            device_mac: "aa:bb:cc:dd:ee:ff".to_string(),
            record_type: "A".to_string(),
            ..DeviceDdnsConfig::default()
        };
        let devices = vec![lan_device(
            "device-1",
            "aa:bb:cc:dd:ee:ff",
            vec!["2408:8200::10"],
        )];

        assert_eq!(
            resolve_device_record_value(&config, &devices),
            Some("192.168.110.95")
        );
    }

    #[test]
    fn device_ddns_device_is_online_matches_bound_mac_case_insensitively() {
        let config = DeviceDdnsConfig {
            device_mac: "AA:BB:CC:DD:EE:FF".to_string(),
            ..DeviceDdnsConfig::default()
        };
        let devices = vec![lan_device(
            "device-1",
            "aa:bb:cc:dd:ee:ff",
            vec!["2408:8200::10"],
        )];

        assert!(resolve_device_record_value(&config, &devices).is_some());
    }

    #[test]
    fn device_matching_prefers_mac_when_local_machine_id_conflicts() {
        let config = DeviceDdnsConfig {
            device_id: "local-machine".to_string(),
            device_mac: "8c:a6:82:71:b2:19".to_string(),
            ..DeviceDdnsConfig::default()
        };
        let local = lan_device(
            "local-machine",
            "d0:11:e5:a1:cb:dd",
            vec!["240e:358:1a2:df00::699"],
        );
        let target = lan_device(
            "mac-8c-a6-82-71-b2-19",
            "8c:a6:82:71:b2:19",
            vec!["240e:358:1a2:df00::cf0"],
        );

        assert!(!device_matches_config(&local, &config));
        assert!(device_matches_config(&target, &config));
        assert_eq!(
            resolve_device_record_value(&config, &[local, target]),
            Some("240e:358:1a2:df00::cf0")
        );
    }

    #[test]
    fn config_selector_does_not_merge_same_id_with_different_macs() {
        let config = DeviceDdnsConfig {
            device_id: "local-machine".to_string(),
            device_mac: "8c:a6:82:71:b2:19".to_string(),
            ..DeviceDdnsConfig::default()
        };

        assert!(!device_ddns_selector_matches(
            &config,
            "local-machine",
            "d0:11:e5:a1:cb:dd"
        ));
        assert!(device_ddns_selector_matches(
            &config,
            "mac-8c-a6-82-71-b2-19",
            "8C:A6:82:71:B2:19"
        ));
    }

    #[test]
    fn device_ddns_device_is_online_ignores_offline_discovery_rows() {
        let config = DeviceDdnsConfig {
            device_mac: "aa:bb:cc:dd:ee:ff".to_string(),
            ..DeviceDdnsConfig::default()
        };
        let mut device = lan_device("device-1", "aa:bb:cc:dd:ee:ff", vec!["2408:8200::10"]);
        device.online = false;

        assert!(resolve_device_record_value(&config, &[device]).is_none());
    }

    #[test]
    fn device_ddns_identity_ignores_runtime_result_fields() {
        let original = DeviceDdnsConfig {
            enabled: true,
            provider: "aliyun".to_string(),
            access_key_id: "ak".to_string(),
            access_key_secret: "secret".to_string(),
            domain: "example.com".to_string(),
            sub_domain: "host".to_string(),
            ttl: 600,
            interval_minutes: 10,
            device_id: "device-1".to_string(),
            device_mac: "AA:BB:CC:DD:EE:FF".to_string(),
            selected_ipv6: "2408:8200::1".to_string(),
            last_update_time: "old".to_string(),
            last_result: "old result".to_string(),
            last_online: true,
            ..DeviceDdnsConfig::default()
        };
        let current = DeviceDdnsConfig {
            selected_ipv6: "2408:8200::2".to_string(),
            last_update_time: "new".to_string(),
            last_result: "new result".to_string(),
            last_online: false,
            ..original.clone()
        };

        let identity = device_ddns_identity(&original);

        assert!(!device_ddns_identity_matches(&current, &identity));

        let current_same_identity = DeviceDdnsConfig {
            last_update_time: "new".to_string(),
            last_result: "new result".to_string(),
            last_online: false,
            ..original.clone()
        };

        assert!(device_ddns_identity_matches(
            &current_same_identity,
            &identity
        ));
    }

    #[test]
    fn device_ddns_identity_tracks_ip_candidate_index() {
        let original = DeviceDdnsConfig {
            device_id: "device-1".to_string(),
            ip_candidate_index: 1,
            ..DeviceDdnsConfig::default()
        };
        let current = DeviceDdnsConfig {
            ip_candidate_index: 2,
            ..original.clone()
        };

        let identity = device_ddns_identity(&original);

        assert!(!device_ddns_identity_matches(&current, &identity));
    }

    #[test]
    fn upsert_device_ddns_config_replaces_only_matching_device() {
        let mut app_config = AppConfig::default();
        app_config.device_ddns_configs = vec![DeviceDdnsConfig {
            device_id: "local-machine".to_string(),
            device_name: "旧名称".to_string(),
            sub_domain: "old".to_string(),
            ..DeviceDdnsConfig::default()
        }];

        upsert_device_ddns_config(
            &mut app_config,
            DeviceDdnsConfig {
                device_id: "local-machine".to_string(),
                device_name: "客厅主机".to_string(),
                sub_domain: "game".to_string(),
                ..DeviceDdnsConfig::default()
            },
        );

        assert_eq!(app_config.device_ddns_configs.len(), 1);
        assert_eq!(app_config.device_ddns_configs[0].device_name, "客厅主机");
        assert_eq!(app_config.device_ddns_configs[0].sub_domain, "game");
    }

    #[test]
    fn effective_bindings_and_deletion_do_not_resurrect_old_nic_aliases() {
        let old = DeviceDdnsConfig {
            device_id: "old".into(),
            device_mac: "02:aa:bb:cc:dd:01".into(),
            domain: "example.test".into(),
            sub_domain: "game".into(),
            ..DeviceDdnsConfig::default()
        };
        let current = DeviceDdnsConfig {
            device_id: "current".into(),
            device_mac: "02:aa:bb:cc:dd:02".into(),
            ..old.clone()
        };
        let mut config = AppConfig {
            device_ddns: old.clone(),
            device_ddns_configs: vec![old, current.clone()],
            ..AppConfig::default()
        };
        assert_eq!(active_device_ddns_configs(&config), vec![current.clone()]);
        assert!(delete_device_ddns_config_from_config(
            &mut config,
            &current.device_id,
            &current.device_mac,
            None
        ));
        assert!(active_device_ddns_configs(&config).is_empty());
    }

    #[test]
    fn saving_a_record_reassigns_its_owner_instead_of_adding_a_duplicate() {
        let old = DeviceDdnsConfig {
            device_id: "old".into(),
            device_mac: "02:aa:bb:cc:dd:01".into(),
            domain: "example.test".into(),
            sub_domain: "game".into(),
            ..DeviceDdnsConfig::default()
        };
        let current = DeviceDdnsConfig {
            device_id: "current".into(),
            device_mac: "02:aa:bb:cc:dd:02".into(),
            ..old.clone()
        };
        let mut config = AppConfig {
            device_ddns_configs: vec![old],
            ..AppConfig::default()
        };
        upsert_device_ddns_config(&mut config, current.clone());
        assert_eq!(config.device_ddns_configs, vec![current.clone()]);
        assert_eq!(config.device_ddns, current);
    }

    #[test]
    fn local_machine_selector_survives_a_corrected_interface_mac() {
        let generated_local_config = DeviceDdnsConfig {
            device_id: "local-machine".to_string(),
            device_mac: "36:d6:8e:98:9f:1f".to_string(),
            device_name: "本机设备（lo0）".to_string(),
            ..DeviceDdnsConfig::default()
        };

        assert!(device_ddns_selector_matches(
            &generated_local_config,
            "local-machine",
            "d0:11:e5:a1:cb:dd"
        ));
        let corrected_local_device = lan_device(
            "local-machine",
            "d0:11:e5:a1:cb:dd",
            vec!["240e:358:1f9:4900::699"],
        );
        assert_eq!(
            resolve_device_record_value(&generated_local_config, &[corrected_local_device]),
            Some("240e:358:1f9:4900::699")
        );
        assert!(!device_selectors_match(
            "device-a",
            "36:d6:8e:98:9f:1f",
            "device-b",
            "d0:11:e5:a1:cb:dd"
        ));
    }

    #[test]
    fn delete_device_ddns_config_from_config_removes_only_matching_device() {
        let mut app_config = AppConfig::default();
        app_config.device_ddns_configs = vec![
            DeviceDdnsConfig {
                device_id: "local-machine".to_string(),
                ..DeviceDdnsConfig::default()
            },
            DeviceDdnsConfig {
                device_id: "router".to_string(),
                ..DeviceDdnsConfig::default()
            },
        ];

        assert!(delete_device_ddns_config_from_config(
            &mut app_config,
            "local-machine",
            "",
            None
        ));
        assert_eq!(app_config.device_ddns_configs.len(), 1);
        assert_eq!(app_config.device_ddns_configs[0].device_id, "router");
    }

    #[test]
    fn empty_ddns_sub_domain_uses_root_domain_and_validates() {
        let config = DdnsConfig {
            access_key_id: "ak".to_string(),
            access_key_secret: "secret".to_string(),
            domain: "example.com".to_string(),
            sub_domain: "  ".to_string(),
            ..DdnsConfig::default()
        };

        assert_eq!(ddns_domain(&config), "example.com");
        assert!(validate_ddns_config(&config).is_ok());
    }

    #[test]
    fn empty_device_ddns_sub_domain_uses_root_domain_and_validates() {
        let config = DeviceDdnsConfig {
            access_key_id: "ak".to_string(),
            access_key_secret: "secret".to_string(),
            domain: "example.com".to_string(),
            sub_domain: "  ".to_string(),
            device_mac: "aa:bb:cc:dd:ee:ff".to_string(),
            ..DeviceDdnsConfig::default()
        };

        assert_eq!(device_ddns_domain(&config), "example.com");
        assert!(validate_device_ddns_config(&config).is_ok());
    }

    #[test]
    fn macos_update_flow_clears_quarantine_in_applications() {
        let script = macos_quarantine_apple_script();

        assert!(script.contains("xattr -dr com.apple.quarantine /Applications/HomeNet.app"));
        assert!(script.contains("with administrator privileges"));
    }

    #[test]
    fn unsigned_macos_update_script_reopens_after_best_effort_quarantine_cleanup() {
        let script = build_unsigned_macos_update_script(std::path::Path::new("/tmp/HomeNet.zip"));

        assert!(script.contains("sudo xattr -dr com.apple.quarantine /Applications/HomeNet.app"));
        assert!(script.contains("osascript -e") && script.contains("|| true"));
        assert!(script.contains("open -n \"$APP_PATH\""));
        assert!(script.contains("pgrep -x \"HomeNet\""));
    }

    #[test]
    fn unsigned_update_selects_platform_release_assets() {
        let release = GithubRelease {
            tag_name: "v0.1.5".to_string(),
            body: String::new(),
            asset_urls_inferred: false,
            assets: vec![
                GithubReleaseAsset {
                    name: "HomeNet_v0.1.5_macos-arm64-app.zip".to_string(),
                    size: None,
                    digest: None,
                    browser_download_url: "https://example.com/HomeNet.app.zip".to_string(),
                },
                GithubReleaseAsset {
                    name: "HomeNet_v0.1.5_windows-x64-setup.exe".to_string(),
                    size: None,
                    digest: None,
                    browser_download_url: "https://example.com/HomeNet.setup.exe".to_string(),
                },
            ],
        };

        assert_eq!(
            select_github_update_asset(&release, UpdateAssetKind::MacosArm64AppZip)
                .map(|asset| asset.name.as_str()),
            Some("HomeNet_v0.1.5_macos-arm64-app.zip")
        );
        assert_eq!(
            select_github_update_asset(&release, UpdateAssetKind::WindowsX64Setup)
                .map(|asset| asset.name.as_str()),
            Some("HomeNet_v0.1.5_windows-x64-setup.exe")
        );
    }

    #[test]
    fn update_installation_requires_the_confirmed_version() {
        assert!(update_versions_match("v0.1.5", "0.1.5"));
        assert!(!update_versions_match("v0.1.5", "0.1.6"));
        assert!(!update_versions_match("latest", "0.1.6"));
    }

    #[test]
    fn release_version_comparison_accepts_github_tag_prefix() {
        assert!(is_release_version_newer("1.2.3", "v1.2.4"));
        assert!(is_release_version_newer("1.2.3", "1.3.0"));
    }

    #[test]
    fn release_version_comparison_rejects_same_or_older_versions() {
        assert!(!is_release_version_newer("1.2.3", "v1.2.3"));
        assert!(!is_release_version_newer("1.2.3", "v1.2.2"));
    }

    #[test]
    fn release_version_comparison_rejects_invalid_versions() {
        assert!(!is_release_version_newer("1.2.3", "latest"));
        assert!(!is_release_version_newer("dev", "v0.1.5"));
    }

    #[test]
    fn validate_reverse_proxy_auto_certificate_requires_https_and_acme_settings() {
        let mut rule = ReverseProxyRule {
            protocol: "HTTP".to_string(),
            domain: "proxy.example.com".to_string(),
            backend_ip: "127.0.0.1".to_string(),
            backend_port: 8080,
            tls: "auto".to_string(),
            ..ReverseProxyRule::default()
        };
        normalize_reverse_proxy_rule(&mut rule);

        let http_error = validate_reverse_proxy_rule(&rule).expect_err("auto cert requires HTTPS");
        assert!(http_error.contains("HTTPS"));

        rule.protocol = "HTTPS".to_string();
        rule.listen_port = 443;
        let settings_error =
            validate_reverse_proxy_rule(&rule).expect_err("auto cert requires ACME settings");
        assert!(settings_error.contains("ACME"));

        rule.acme_email = "admin@example.com".to_string();
        rule.acme_access_key_id = "ak".to_string();
        rule.acme_access_key_secret = "secret".to_string();
        rule.acme_dns_domain = "example.com".to_string();

        assert!(validate_reverse_proxy_rule(&rule).is_ok());
    }

    #[test]
    fn validate_reverse_proxy_manual_certificate_requires_certificate_files() {
        let mut rule = ReverseProxyRule {
            protocol: "HTTPS".to_string(),
            domain: "proxy.example.com".to_string(),
            listen_port: 443,
            backend_ip: "127.0.0.1".to_string(),
            backend_port: 8080,
            tls: "manual".to_string(),
            ..ReverseProxyRule::default()
        };
        normalize_reverse_proxy_rule(&mut rule);

        let error = validate_reverse_proxy_rule(&rule).expect_err("manual cert requires files");
        assert!(error.contains("证书"));

        rule.certificate_path = "C:\\certs\\proxy.pem".to_string();
        rule.private_key_path = "C:\\certs\\proxy.key".to_string();

        assert!(validate_reverse_proxy_rule(&rule).is_ok());
    }

    #[test]
    fn apply_issued_certificate_updates_reverse_proxy_rule_metadata() {
        let mut rule = ReverseProxyRule {
            tls: "auto".to_string(),
            domain: "proxy.example.com".to_string(),
            certificate_last_error: "old error".to_string(),
            ..ReverseProxyRule::default()
        };
        let issued = crate::certificates::IssuedCertificate {
            cert_path: "C:\\certs\\fullchain.pem".into(),
            key_path: "C:\\certs\\private-key.pem".into(),
            issued_at: "2026-05-19T00:00:00Z".to_string(),
            expires_at: "2026-08-17T00:00:00Z".to_string(),
        };

        apply_issued_certificate_to_rule(&mut rule, &issued);

        assert_eq!(rule.certificate_path, "C:\\certs\\fullchain.pem");
        assert_eq!(rule.private_key_path, "C:\\certs\\private-key.pem");
        assert_eq!(rule.certificate_last_issued_at, "2026-05-19T00:00:00Z");
        assert_eq!(rule.certificate_expires_at, "2026-08-17T00:00:00Z");
        assert_eq!(rule.certificate_last_error, "");
        assert!(rule.certificate.contains("2026-08-17T00:00:00Z"));
    }

    #[test]
    fn runtime_ddns_status_runs_when_device_ddns_is_enabled() {
        let mut config = AppConfig::default();
        config.ddns.enabled = false;
        config.device_ddns_configs = vec![DeviceDdnsConfig {
            enabled: true,
            device_id: "device-1".to_string(),
            device_mac: "aa:bb:cc:dd:ee:ff".to_string(),
            domain: "example.com".to_string(),
            sub_domain: "nas".to_string(),
            last_update_time: "2026-05-19 18:58:40".to_string(),
            ..DeviceDdnsConfig::default()
        }];

        assert_eq!(runtime_ddns_status(&config), "运行中");
        assert_eq!(
            latest_runtime_ddns_update_time(&config),
            "2026-05-19 18:58:40"
        );
    }

    #[test]
    fn runtime_ddns_status_stops_when_no_ddns_config_is_enabled() {
        let mut config = AppConfig::default();
        config.ddns.enabled = false;
        config.device_ddns_configs = vec![DeviceDdnsConfig {
            enabled: false,
            device_id: "device-1".to_string(),
            device_mac: "aa:bb:cc:dd:ee:ff".to_string(),
            last_update_time: "2026-05-19 18:58:40".to_string(),
            ..DeviceDdnsConfig::default()
        }];

        assert_eq!(runtime_ddns_status(&config), "已停止");
        assert_eq!(latest_runtime_ddns_update_time(&config), "暂无");
    }

    #[tokio::test]
    async fn webdav_config_update_retains_unchanged_password_hashes() {
        let existing = WebDavConfig {
            accounts: vec![WebDavAccount {
                id: "account-1".to_string(),
                username: "backup".to_string(),
                password_hash: "$argon2id$existing".to_string(),
                read_only: false,
                enabled: true,
            }],
            ..WebDavConfig::default()
        };
        let updated = webdav_config_from_request(
            &existing,
            SaveWebDavConfigRequest {
                enabled: false,
                listen_addr: "127.0.0.1".to_string(),
                listen_port: 19080,
                root_path: String::new(),
                global_read_only: false,
                accounts: vec![SaveWebDavAccountRequest {
                    id: "account-1".to_string(),
                    username: "backup".to_string(),
                    password: String::new(),
                    read_only: true,
                    enabled: true,
                }],
            },
        )
        .await
        .unwrap();

        assert_eq!(updated.accounts[0].password_hash, "$argon2id$existing");
        assert!(updated.accounts[0].read_only);
    }
}
