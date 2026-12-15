use super::*;
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

const DATA: &[u8] = b"PK\x03\x04abcdefgh";
const HEAD: &str =
    "HTTP/1.1 200 OK\r\nContent-Length: 12\r\nETag: \"v1\"\r\nConnection: close\r\n\r\n";
const PART: &str = "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 4-11/12\r\nContent-Length: 8\r\nETag: \"v1\"\r\nConnection: close\r\n\r\n";
const UNAVAILABLE: &str = "HTTP/1.1 503 Busy\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";

struct Server {
    url: String,
    calls: Arc<Mutex<Vec<String>>>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for Server {
    fn drop(&mut self) {
        self.task.abort();
    }
}

struct Reply {
    headers: String,
    body: &'static [u8],
    pause: Duration,
}

fn reply(headers: &str, body: &'static [u8]) -> Reply {
    Reply {
        headers: headers.into(),
        body,
        pause: Duration::ZERO,
    }
}

async fn server(replies: Vec<Reply>) -> Server {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/update.zip", listener.local_addr().unwrap());
    let calls = Arc::new(Mutex::new(vec![]));
    let requests = calls.clone();
    let task = tokio::spawn(async move {
        for reply in replies {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut data = vec![];
            while !data.ends_with(b"\r\n\r\n") {
                let mut buf = [0; 2048];
                let n = stream.read(&mut buf).await.unwrap();
                if n == 0 {
                    return;
                }
                data.extend_from_slice(&buf[..n]);
            }
            requests
                .lock()
                .unwrap()
                .push(String::from_utf8(data).unwrap().to_ascii_lowercase());
            stream.write_all(reply.headers.as_bytes()).await.unwrap();
            stream.write_all(reply.body).await.unwrap();
            if !reply.pause.is_zero() {
                tokio::spawn(async move {
                    tokio::time::sleep(reply.pause).await;
                    drop(stream);
                });
            }
        }
    });
    Server { url, calls, task }
}

async fn run(
    url: &str,
    dir: &Path,
    digest: Option<&str>,
    events: &Mutex<Vec<UpdateProgress>>,
) -> Result<Vec<u8>, String> {
    let client = Client::builder()
        .no_proxy()
        .read_timeout(Duration::from_millis(350))
        .build()
        .unwrap();
    let send = |event| events.lock().unwrap().push(event);
    let mut progress = Progress::new(&send);
    let verification = Verification::Release {
        kind: UpdateAssetKind::MacosArm64AppZip,
        digest,
    };
    tokio::time::timeout(
        Duration::from_secs(5),
        transfer(
            &client,
            url,
            Some(12),
            verification,
            dir,
            &mut progress,
            Duration::ZERO,
        ),
    )
    .await
    .expect("bounded retries")
}

#[tokio::test]
async fn truncated_response_resumes_with_a_matching_etag_and_reports_absolute_progress() {
    let fixture = server(vec![reply(HEAD, &DATA[..4]), reply(PART, &DATA[4..])]).await;
    let events = Mutex::default();
    let dir = tempfile::tempdir().unwrap();
    assert_eq!(
        run(&fixture.url, dir.path(), None, &events).await.unwrap(),
        DATA
    );
    let calls = fixture.calls.lock().unwrap();
    assert_eq!(calls.len(), 2);
    assert!(calls[1].contains("range: bytes=4-"));
    assert!(calls[1].contains("if-range: \"v1\""));
    let events = events.lock().unwrap();
    assert!(events
        .iter()
        .any(|e| e.phase == "retrying" && e.downloaded == 4 && e.message.contains("中断")));
    assert!(events
        .iter()
        .any(|e| e.downloaded == 12 && e.total == Some(12) && e.bytes_per_second > 0));
    assert_eq!(events.last().unwrap().phase, "verifying");
}

#[tokio::test]
async fn stalled_response_is_a_chinese_timeout_and_a_full_200_replaces_partial_bytes() {
    let mut slow = reply(HEAD, &DATA[..4]);
    slow.pause = Duration::from_secs(2);
    let fixture = server(vec![slow, reply(HEAD, DATA)]).await;
    let events = Mutex::default();
    let dir = tempfile::tempdir().unwrap();
    assert_eq!(
        run(&fixture.url, dir.path(), None, &events).await.unwrap(),
        DATA
    );
    assert!(fixture.calls.lock().unwrap()[1].contains("range: bytes=4-"));
    assert!(events
        .lock()
        .unwrap()
        .iter()
        .any(|e| e.message.contains("超时") && !e.message.contains("decoding")));
}

#[tokio::test]
async fn an_invalid_range_or_changed_etag_cannot_be_appended() {
    for header in [
        PART.replace("4-11", "3-10"),
        PART.replace("v1", "v2"),
        PART.replace("/12", "/15"),
        "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            .into(),
    ] {
        let fixture = server(vec![
            reply(HEAD, &DATA[..4]),
            reply(&header, &DATA[4..]),
            reply(HEAD, DATA),
        ])
        .await;
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(
            run(&fixture.url, dir.path(), None, &Mutex::default())
                .await
                .unwrap(),
            DATA
        );
        let calls = fixture.calls.lock().unwrap();
        assert_eq!(calls.len(), 3);
        assert!(!calls[2].contains("range:"));
    }
}

#[tokio::test]
async fn exhausted_retries_keep_only_identifiable_partials_and_resume_on_next_install() {
    let fixture = server(vec![
        reply(HEAD, &DATA[..4]),
        reply(UNAVAILABLE, b""),
        reply(UNAVAILABLE, b""),
        reply(UNAVAILABLE, b""),
        reply(PART, &DATA[4..]),
    ])
    .await;
    let dir = tempfile::tempdir().unwrap();
    let digest = format!("sha256:{:x}", Sha256::digest(DATA));
    let err = run(&fixture.url, dir.path(), Some(&digest), &Mutex::default())
        .await
        .unwrap_err();
    assert!(err.contains("已保留下载进度"));
    assert_eq!(fixture.calls.lock().unwrap().len(), 4);
    assert_eq!(
        run(&fixture.url, dir.path(), Some(&digest), &Mutex::default())
            .await
            .unwrap(),
        DATA
    );
    assert!(fixture.calls.lock().unwrap()[4].contains("range: bytes=4-"));
    assert!(std::fs::read_dir(dir.path()).unwrap().all(|entry| entry
        .unwrap()
        .path()
        .extension()
        .is_none_or(|ext| ext != "part")));
}

#[tokio::test]
async fn permanent_errors_do_not_retry_and_corruption_cannot_reach_installation() {
    let missing = server(vec![reply(
        "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n",
        b"",
    )])
    .await;
    let dir = tempfile::tempdir().unwrap();
    let err = run(&missing.url, dir.path(), None, &Mutex::default())
        .await
        .unwrap_err();
    assert!(err.contains("404"));
    assert_eq!(missing.calls.lock().unwrap().len(), 1);
    let changed = server(vec![reply(HEAD, DATA)]).await;
    let err = run(
        &changed.url,
        dir.path(),
        Some("sha256:incorrect"),
        &Mutex::default(),
    )
    .await
    .unwrap_err();
    assert!(err.contains("SHA-256"));
    let html = server(vec![reply(HEAD, b"<html>oops!!")]).await;
    assert!(run(&html.url, dir.path(), None, &Mutex::default())
        .await
        .unwrap_err()
        .contains("安装包"));
}

#[tokio::test]
async fn no_validator_means_restart_from_zero() {
    let plain = HEAD.replace("ETag: \"v1\"\r\n", "");
    let fixture = server(vec![reply(&plain, &DATA[..4]), reply(HEAD, DATA)]).await;
    let dir = tempfile::tempdir().unwrap();
    assert_eq!(
        run(&fixture.url, dir.path(), None, &Mutex::default())
            .await
            .unwrap(),
        DATA
    );
    assert!(!fixture.calls.lock().unwrap()[1].contains("range:"));
}

#[test]
fn tauri_signature_is_mandatory_for_signed_packages() {
    // Public test fixture generated with the Tauri CLI. No signing secret is stored.
    let public_key = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDEzNTAxMzcyQ0U4RTNFQzYKUldUR1BvN09jaE5RRTdyMjVWcG5Odzc3MEpIaTc2WjRuSmthMUl4bUVLbDA2NDNiVWRraEY4NkYK";
    let signature = "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVUR1BvN09jaE5RRStBWFVMVmdlWlNYTDBpNzJvdHBQb0tYRDBsbTl4Y2xXcFFFVVRzaHNCRDNHdC94QTRJUDExbXJOaGdHMWdLOEZGajA0Z0ROd2RYZmlrd2N0cXpKblE4PQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk3MDgwMzU3CWZpbGU6cGF5bG9hZApwMDV2R2V0Ump2cEFhVFNRbCtWSmpFenVjUlV4WnAxYnJZRnduWXhWNEUzb01ZM1BOaXB2dUt1ZVJoeUpJUk1NSXg4cVVobkh0aEhnOTZHSGJrbkxDQT09Cg==";
    let signed = Verification::Signed {
        public_key,
        signature,
    };
    signed.verify(b"HomeNet updater integrity fixture").unwrap();
    assert!(signed
        .verify(b"HomeNet updater integrity fixture!")
        .is_err());
    assert!(verify_signature(DATA, public_key, "broken").is_err());
    assert!(verify_signature(DATA, "broken", signature).is_err());
}

#[tokio::test]
async fn steady_progress_can_outlive_the_idle_timeout_without_a_content_length() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/package.zip", listener.local_addr().unwrap());
    let sender = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut request = [0; 2048];
        stream.read(&mut request).await.unwrap();
        stream
            .write_all(b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n")
            .await
            .unwrap();
        for chunk in DATA.chunks(2) {
            stream.write_all(chunk).await.unwrap();
            tokio::time::sleep(Duration::from_millis(125)).await;
        }
    });
    let client = Client::builder()
        .no_proxy()
        .read_timeout(Duration::from_millis(550))
        .build()
        .unwrap();
    let events = Mutex::new(Vec::new());
    let send = |event| events.lock().unwrap().push(event);
    let mut progress = Progress::new(&send);
    let dir = tempfile::tempdir().unwrap();
    let digest = format!("sha256:{:x}", Sha256::digest(DATA));
    let verification = Verification::Release {
        kind: UpdateAssetKind::MacosArm64AppZip,
        digest: Some(&digest),
    };
    let data = transfer(
        &client,
        &url,
        None,
        verification,
        dir.path(),
        &mut progress,
        Duration::ZERO,
    )
    .await
    .unwrap();
    sender.await.unwrap();
    assert_eq!(data, DATA);
    assert_eq!(progress.retry, 0);
    assert!(events
        .lock()
        .unwrap()
        .iter()
        .any(|e| e.total.is_none() && e.bytes_per_second > 0));
}

#[tokio::test]
async fn only_official_https_assets_are_accepted_before_opening_the_cache() {
    let dir = tempfile::tempdir().unwrap();
    let cache = dir.path().join("must-not-be-created");
    let client = Client::builder().no_proxy().build().unwrap();
    let verification = Verification::Release {
        kind: UpdateAssetKind::MacosArm64AppZip,
        digest: None,
    };
    let mut progress = Progress::new(&|_| {});
    let result = download(
        &client,
        "https://example.test/file.zip",
        None,
        verification,
        &cache,
        &mut progress,
    )
    .await;
    assert!(result.unwrap_err().contains("官方 HTTPS"));
    assert!(!cache.exists());
}

#[tokio::test]
async fn prepared_package_must_match_the_fresh_digest_before_installation() {
    let temp = tempfile::tempdir().unwrap();
    let url = "https://github.com/Nowaterisenough/HomeNet/releases/download/v0.1.123/HomeNet_v0.1.123_macos-arm64-app.zip";
    let digest = format!("sha256:{:x}", Sha256::digest(DATA));
    let verification = || Verification::Release {
        kind: UpdateAssetKind::MacosArm64AppZip,
        digest: Some(&digest),
    };
    let cache = temp.path();
    assert!(ready_path(cache, url, &Verification::Release {
        kind: UpdateAssetKind::MacosArm64AppZip,
        digest: None,
    }).is_none());
    let path = ready_path(cache, url, &verification()).unwrap();
    assert_ne!(path, ready_path(cache, "https://example.test", &verification()).unwrap());
    stage_verified(&path, DATA).await.unwrap();
    let client = Client::builder().timeout(Duration::from_millis(20)).build().unwrap();
    let mut progress = Progress::new(&|_| {});
    let valid = download(&client, url, Some(DATA.len() as u64), verification(), cache, &mut progress).await.unwrap();
    assert_eq!(valid, DATA);
    let mut corrupt = DATA.to_vec();
    corrupt[6] ^= 1;
    fs::write(&path, corrupt).await.unwrap();
    let error = download(&client, url, None, verification(), cache, &mut progress).await.unwrap_err();
    assert!(error.contains("SHA-256"));
    assert!(!path.exists());
}
