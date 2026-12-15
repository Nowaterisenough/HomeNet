//! Release text is display-only. It never supplies an installer URL or signature.
use super::{
    parse_release_version, update_download, GithubRelease, UpdateNetwork, GITHUB_REPOSITORY_URL,
};
use chrono::{DateTime, Datelike, Days, Utc};
use semver::Version;
use serde::{Deserialize, Serialize};
use std::time::Duration;
use tauri::{AppHandle, Manager};

const LIST: &str = "https://api.github.com/repos/Nowaterisenough/HomeNet/releases";
const BUNDLED: &str = include_str!(concat!(env!("OUT_DIR"), "/changelog.json"));
const MAX_FEED: usize = 4 * 1024 * 1024;

#[derive(Clone, Copy, Debug, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum UpdateChannel {
    #[default]
    Every,
    Daily,
    Stable,
}

#[derive(Deserialize)]
struct Published {
    #[serde(flatten)]
    release: GithubRelease,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
    published_at: Option<DateTime<Utc>>,
}

#[derive(Serialize, Deserialize)]
struct Change {
    #[serde(rename = "type")]
    category: String,
    #[serde(default)]
    scope: String,
    title: String,
    #[serde(default)]
    breaking: bool,
}

#[derive(Serialize, Deserialize)]
struct Notes {
    version: String,
    #[serde(default)]
    previous: String,
    changes: Vec<Change>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    notes: String,
}

#[derive(Serialize, Deserialize)]
pub struct Feed {
    schema: u8,
    releases: Vec<Notes>,
}

fn version(tag: &str) -> Option<Version> {
    let number = parse_release_version(tag)?;
    (number.pre.is_empty() && number.build.is_empty()).then_some(number)
}

fn cutoff(channel: UpdateChannel, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
    let date = now.date_naive();
    match channel {
        UpdateChannel::Every => None,
        UpdateChannel::Daily => {
            let at = date.and_hms_opt(20, 0, 0)?.and_utc();
            Some(if at > now { at - Days::new(1) } else { at })
        }
        UpdateChannel::Stable => {
            let friday = date - Days::new(date.weekday().num_days_from_monday() as u64 + 3);
            Some(friday.and_hms_opt(0, 0, 0)?.and_utc())
        }
    }
}

async fn read(client: &reqwest::Client, url: &str, limit: usize) -> Result<Vec<u8>, String> {
    let mut response = client
        .get(url)
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|e| update_download::network_error(&e))?;
    if !response.status().is_success() {
        return Err(format!("发布服务返回 HTTP {}", response.status().as_u16()));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| update_download::network_error(&e))?
    {
        if bytes.len() + chunk.len() > limit {
            return Err("发布信息过大".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

async fn list(client: &reqwest::Client, page: usize) -> Result<Vec<Published>, String> {
    let bytes = read(
        client,
        &format!("{LIST}?per_page=100&page={page}"),
        16 * 1024 * 1024,
    )
    .await?;
    serde_json::from_slice(&bytes).map_err(|_| "无法解析 GitHub 发布列表".into())
}

fn eligible(rows: Vec<Published>, until: DateTime<Utc>) -> Option<GithubRelease> {
    rows.into_iter()
        .filter(|r| !r.draft && !r.prerelease && r.published_at.is_some_and(|at| at <= until))
        .filter_map(|r| Some((version(&r.release.tag_name)?, r.release)))
        .max_by(|a, b| a.0.cmp(&b.0))
        .map(|(_, r)| r)
}

// Every keeps the original latest endpoint and fallback. A pinned channel must
// not fall through to Latest when the GitHub API is unavailable.
pub(super) async fn selected(
    network: &UpdateNetwork,
    channel: UpdateChannel,
) -> Result<Option<GithubRelease>, String> {
    let Some(until) = cutoff(channel, Utc::now()) else {
        return Ok(None);
    };
    let rows = list(&network.client()?, 1).await?;
    eligible(rows, until)
        .map(Some)
        .ok_or_else(|| "最近 100 次发布中没有符合该渠道的正式版".into())
}

fn decode(bytes: &[u8], target: &Version) -> Option<Feed> {
    let mut feed: Feed = serde_json::from_slice(bytes).ok()?;
    if feed.schema != 1
        || feed
            .releases
            .first()
            .and_then(|r| version(&r.version))
            .as_ref()
            != Some(target)
    {
        return None;
    }
    feed.releases
        .retain(|r| version(&r.version).is_some_and(|v| &v <= target));
    feed.releases.truncate(101);
    Some(feed)
}

async fn from_github(client: &reqwest::Client, target: &Version) -> Result<Feed, String> {
    let url = format!("{GITHUB_REPOSITORY_URL}releases/download/v{target}/changelog.json");
    if let Ok(bytes) = read(client, &url, MAX_FEED).await {
        if let Some(feed) = decode(&bytes, target) {
            return Ok(feed);
        }
    }
    // Older builds published a Markdown body without a changelog.json asset.
    let mut rows = std::collections::BTreeMap::new();
    for page in 1..=3 {
        let releases = list(client, page).await?;
        let count = releases.len();
        for r in releases {
            if r.draft || r.prerelease {
                continue;
            }
            let Some(v) = version(&r.release.tag_name) else {
                continue;
            };
            if &v <= target {
                rows.insert(
                    v,
                    Notes {
                        version: r.release.tag_name,
                        notes: r.release.body,
                        changes: vec![],
                        previous: String::new(),
                    },
                );
            }
        }
        if count < 100 || rows.len() >= 101 {
            break;
        }
    }
    if !rows.contains_key(target) {
        return Err("该版本暂时没有可用的发布记录".into());
    }
    Ok(Feed {
        schema: 1,
        releases: rows.into_values().rev().take(101).collect(),
    })
}

#[tauri::command]
pub async fn get_release_notes(
    app: AppHandle,
    target: String,
    refresh: bool,
) -> Result<Feed, String> {
    let target = version(&target).ok_or("版本号无效")?;
    let cache = app
        .path()
        .app_cache_dir()
        .map_err(|_| "无法定位日志缓存")?
        .join("updates");
    let path = cache.join("changelog.json");
    if !refresh {
        if target.to_string() == env!("CARGO_PKG_VERSION") {
            if let Some(feed) = decode(BUNDLED.as_bytes(), &target) {
                return Ok(feed);
            }
        }
        if let Ok(bytes) = tokio::fs::read(&path).await {
            if let Some(feed) = decode(&bytes, &target) {
                return Ok(feed);
            }
        }
    }
    let client = UpdateNetwork::detect().await.client()?;
    let feed = tokio::time::timeout(Duration::from_secs(25), from_github(&client, &target))
        .await
        .map_err(|_| "更新内容加载超时")??;
    if let Ok(bytes) = serde_json::to_vec(&feed) {
        if bytes.len() <= MAX_FEED && tokio::fs::create_dir_all(&cache).await.is_ok() {
            if let Ok(mut temp) = tempfile::NamedTempFile::new_in(cache) {
                use std::io::Write;
                if temp.write_all(&bytes).is_ok() {
                    let _ = temp.persist(path);
                }
            }
        }
    }
    Ok(feed)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn channel_window_and_selection() {
        let now = "2026-12-15T15:00:00Z".parse::<DateTime<Utc>>().unwrap();
        assert_eq!(
            cutoff(UpdateChannel::Daily, now).unwrap(),
            "2026-12-14T20:00:00Z".parse::<DateTime<Utc>>().unwrap()
        );
        let until = cutoff(UpdateChannel::Stable, now).unwrap();
        assert_eq!(
            until,
            "2026-12-11T00:00:00Z".parse::<DateTime<Utc>>().unwrap()
        );
        let rows = serde_json::from_str(
            r#"[
            {"tag_name":"v0.1.9","published_at":"2026-12-10T00:00:00Z"},
            {"tag_name":"v0.1.10","published_at":"2026-12-09T00:00:00Z"},
            {"tag_name":"v0.1.11","published_at":"2026-12-12T00:00:00Z"},
            {"tag_name":"v0.1.12","published_at":"2026-12-09T00:00:00Z","prerelease":true}
        ]"#,
        )
        .unwrap();
        assert_eq!(eligible(rows, until).unwrap().tag_name, "v0.1.10");
    }
    #[test]
    fn only_uses_text_for_requested_release() {
        let bytes = br#"{"schema":1,"releases":[{"version":"v1.2.3","package":"ignored","changes":[{"type":"fix","title":"safe"}]}]}"#;
        let feed = decode(bytes, &Version::new(1, 2, 3)).unwrap();
        assert!(!serde_json::to_string(&feed).unwrap().contains("package"));
        assert!(decode(bytes, &Version::new(1, 2, 4)).is_none());
        assert!(version("v1.0.0/evil").is_none());
        assert!(version("1.0.0-beta").is_none());
    }
}
