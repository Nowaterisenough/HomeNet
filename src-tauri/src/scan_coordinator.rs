//! Share only concurrent scans with identical hints. A DDNS sync must never
//! consume a completed scan, or one that used a different IPv6 probe budget.
use crate::device_discovery::{DeviceDiscoveryHint, LanDevice};
use std::sync::{Arc, Mutex};
use tokio::sync::watch;

type ScanResult = Result<Arc<Vec<LanDevice>>, String>;

struct Pending {
    hints: Arc<[DeviceDiscoveryHint]>,
    result: watch::Receiver<Option<ScanResult>>,
}

#[derive(Default, Clone)]
pub(crate) struct ScanCoordinator(Arc<Mutex<Option<Pending>>>);

impl ScanCoordinator {
    pub async fn run(
        &self,
        hints: Vec<DeviceDiscoveryHint>,
        scan: impl FnOnce(&[DeviceDiscoveryHint]) -> Result<Vec<LanDevice>, String> + Send + 'static,
    ) -> ScanResult {
        let hints: Arc<[_]> = hints.into();
        let mut scan = Some(scan);
        loop {
            let (mut result, compatible) = {
                let mut pending = self.0.lock().unwrap();
                if let Some(active) = pending.as_ref() {
                    (active.result.clone(), active.hints == hints)
                } else {
                    let (tx, result) = watch::channel(None);
                    *pending = Some(Pending {
                        hints: hints.clone(),
                        result: result.clone(),
                    });
                    let coordinator = self.clone();
                    let input = hints.clone();
                    let run = scan.take().unwrap();
                    // The owner survives cancellation of any individual IPC caller.
                    tokio::spawn(async move {
                        let output = tokio::task::spawn_blocking(move || run(&input))
                            .await
                            .map_err(|e| format!("扫描局域网设备失败：{e}"))
                            .and_then(|result| result)
                            .map(Arc::new);
                        let mut slot = coordinator.0.lock().unwrap();
                        *slot = None;
                        tx.send_replace(Some(output));
                    });
                    (result, true)
                }
            };
            result.changed().await.map_err(|_| "设备扫描中断")?;
            if compatible {
                return result.borrow().clone().ok_or("设备扫描未返回结果")?;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[tokio::test]
    async fn overlapping_requests_share_only_matching_live_scans() {
        let pool = ScanCoordinator::default();
        let calls = Arc::new(AtomicUsize::new(0));
        let scan = || {
            let calls = calls.clone();
            move |_: &[DeviceDiscoveryHint]| {
                calls.fetch_add(1, Ordering::SeqCst);
                Ok(vec![])
            }
        };
        let (a, b, c) = tokio::join!(
            biased;
            pool.run(vec![], scan()),
            pool.run(vec![], scan()),
            pool.run(vec![DeviceDiscoveryHint::default()], scan()),
        );
        assert!(Arc::ptr_eq(&a.unwrap(), &b.unwrap()));
        c.unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        assert!(pool.run(vec![], |_| Err("failure".into())).await.is_err());
        pool.run(vec![], scan()).await.unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 3);
    }
}
