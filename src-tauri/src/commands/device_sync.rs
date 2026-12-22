//! Run independent records concurrently, then publish only results that still
//! belong to the current bindings. Manual sync shares the same status writer.
use super::*;
use futures_util::{stream, StreamExt};

const MAX_CONCURRENT_UPDATES: usize = 4;

struct Outcome {
    binding: DeviceDdnsConfig,
    ip: Option<String>,
    message: String,
    online: bool,
    failed: bool,
}

fn apply_batch(cfg: &mut AppConfig, results: &[Outcome]) -> Vec<bool> {
    results
        .iter()
        .map(|outcome| {
            let binding = &outcome.binding;
            let identity = device_ddns_identity(binding);
            // A manual sync may have finished while another record was still pending.
            let current = device_bindings(cfg)
                .iter()
                .find(|item| crate::config::device_ddns_bindings_conflict(item, binding));
            if !current.is_some_and(|item| {
                item.last_update_time == binding.last_update_time
                    && item.last_result == binding.last_result
                    && item.last_online == binding.last_online
                    && device_ddns_identity_matches(item, &identity)
            }) {
                return false;
            }
            write_device_status(
                cfg,
                &identity,
                outcome.ip.clone(),
                &outcome.message,
                Some(outcome.online),
                outcome.online,
            )
        })
        .collect()
}

pub(crate) async fn sync_due_devices(
    state: &AppState,
    bindings: Vec<DeviceDdnsConfig>,
    devices: &[LanDevice],
) {
    let results: Vec<_> = stream::iter(bindings)
        .map(|binding| async move {
            if !device_binding_is_current(state, &binding, &device_ddns_identity(&binding)) {
                return None;
            }
            let Some(ip) = resolve_device_record_value(&binding, devices) else {
                return crate::device_ddns_should_write_offline_state(&binding).then(|| Outcome {
                    binding,
                    ip: None,
                    message: crate::DEVICE_DDNS_OFFLINE_RESULT.into(),
                    online: false,
                    failed: false,
                });
            };
            let result = update_device_ddns_record(&binding, ip).await;
            let failed = result.is_err();
            let ip = (!failed).then(|| ip.to_string());
            Some(Outcome {
                binding,
                ip,
                message: result.unwrap_or_else(|error| error),
                online: true,
                failed,
            })
        })
        .buffer_unordered(MAX_CONCURRENT_UPDATES)
        .filter_map(std::future::ready)
        .collect()
        .await;
    if results.is_empty() {
        return;
    }

    let saved = update_config(&state.config, |cfg| Ok(apply_batch(cfg, &results)));
    match saved {
        Err(error) => add_log("error", "设备DDNS", &format!("同步结果写入失败：{error}")),
        Ok(applied) => {
            for (result, applied) in results.iter().zip(applied) {
                let domain = device_ddns_domain(&result.binding);
                if !applied {
                    add_log(
                        "warn",
                        "设备DDNS",
                        &format!("绑定或同步状态已变化，忽略过期结果：{domain}"),
                    );
                } else {
                    let level = if result.failed { "error" } else { "info" };
                    crate::config::add_service_log(
                        crate::status_snapshot::binding_id(&result.binding),
                        level,
                        "设备DDNS",
                        &format!("设备 DDNS 定时同步：{domain}，{}", result.message),
                    );
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn batch_keeps_newer_sync_results_and_skips_edited_bindings() {
        let mut cfg = AppConfig::default();
        let mut results = vec![];
        for domain in ["current.test", "edited.test", "manual.test"] {
            let binding = DeviceDdnsConfig {
                domain: domain.into(),
                enabled: true,
                ..Default::default()
            };
            cfg.device_ddns_configs.push(binding.clone());
            results.push(Outcome {
                binding,
                ip: Some("2001:db8::1".into()),
                message: "ok".into(),
                online: true,
                failed: false,
            });
        }
        cfg.device_ddns_configs[1].ttl += 1;
        cfg.device_ddns_configs[2].last_result = "manual".into();
        assert_eq!(apply_batch(&mut cfg, &results), [true, false, false]);
        assert_eq!(cfg.device_ddns_configs[0].last_synced_ip, "2001:db8::1");
        assert!(cfg.device_ddns_configs[1].last_result.is_empty());
        assert_eq!(cfg.device_ddns_configs[2].last_result, "manual");
    }
}
