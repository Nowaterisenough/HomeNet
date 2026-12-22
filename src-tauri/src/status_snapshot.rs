use serde::Serialize;
use tauri::State;

use crate::{
    commands::{self, AppState},
    config::{self, AppConfig, LogEntry, RuntimeStatus},
    webdav::WebDavRuntimeStatus,
};

#[derive(Default, Serialize)]
pub struct ServiceSummary {
    id: String,
    page: &'static str,
    name: String,
    detail: String,
    status: String,
    enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    listen_port: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    protocol: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cloud_account_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    search_terms: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    record_key: Option<(String, String, String)>,
    #[serde(skip_serializing_if = "Option::is_none")]
    certificate_expires_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    renewal_failed: Option<bool>,
}

#[derive(Serialize)]
pub struct TraySnapshot {
    runtime: RuntimeStatus,
    #[serde(flatten)]
    overview: ServiceOverview,
}

#[derive(Serialize)]
pub struct ServiceOverview {
    enabled_account_count: usize,
    binding_count: usize,
    enabled_binding_count: usize,
    services: Vec<ServiceSummary>,
    logs: Vec<LogEntry>,
}

pub(crate) fn binding_id(binding: &config::DeviceDdnsConfig) -> String {
    format!(
        "ddns:{}:{}:{}:{}",
        binding.provider,
        commands::device_ddns_domain(binding),
        binding.record_type,
        binding.device_mac
    )
}

fn service_summaries(
    config: &AppConfig,
    webdav: WebDavRuntimeStatus,
    bindings: &[config::DeviceDdnsConfig],
) -> Vec<ServiceSummary> {
    let mut services = Vec::new();
    if config.ddns.enabled {
        services.push(ServiceSummary {
            id: "ddns".into(),
            page: "devices",
            name: "本机 DDNS".into(),
            detail: config.ddns.domain.clone(),
            status: "已启用".into(),
            enabled: true,
            ..Default::default()
        });
    }
    for binding in bindings {
        services.push(ServiceSummary {
            id: binding_id(binding),
            search_terms: Some(format!(
                "{} {} {} {}",
                binding.device_mac,
                binding.record_type,
                binding.selected_ip,
                binding.last_synced_ip
            )),
            page: "devices",
            name: commands::device_ddns_domain(&binding),
            detail: format!("设备 DDNS · {}", binding.device_name),
            status: if !binding.enabled {
                "已停用".into()
            } else if binding.last_result.is_empty() {
                "等待同步".into()
            } else {
                binding.last_result.clone()
            },
            enabled: binding.enabled,
            record_key: config::device_ddns_record_key(binding),
            ..Default::default()
        });
    }
    for rule in &config.forward_rules {
        services.push(ServiceSummary {
            id: format!("forward:{}", rule.id),
            search_terms: Some(rule.listen_addr.clone()),
            page: "forward",
            name: if rule.remark.is_empty() {
                format!("{} :{}", rule.protocol, rule.listen_port)
            } else {
                rule.remark.clone()
            },
            detail: format!(
                "端口转发 · {} → {}:{}",
                rule.listen_port, rule.target_ip, rule.target_port
            ),
            status: rule_status(rule.enabled, &rule.status),
            enabled: rule.enabled,
            listen_port: Some(rule.listen_port),
            protocol: Some(rule.protocol.clone()),
            ..Default::default()
        });
    }
    for rule in &config.reverse_proxy_rules {
        services.push(ServiceSummary {
            id: format!("proxy:{}", rule.id),
            search_terms: Some(format!("{} {} {}", rule.remark, rule.listen_addr, rule.tls)),
            cloud_account_name: (rule.tls == "auto")
                .then(|| crate::cloud::account_name(config, &rule.cloud_account_id))
                .flatten(),
            page: "proxy",
            name: rule.domain.clone(),
            detail: format!(
                "{} 反向代理 · {}:{}",
                rule.protocol, rule.backend_ip, rule.backend_port
            ),
            status: rule_status(rule.enabled, &rule.status),
            enabled: rule.enabled,
            listen_port: Some(rule.listen_port),
            protocol: Some(rule.protocol.clone()),
            certificate_expires_at: (rule.tls == "auto" && !rule.certificate_expires_at.is_empty())
                .then(|| rule.certificate_expires_at.clone()),
            renewal_failed: (rule.tls == "auto").then_some(!rule.certificate_last_error.is_empty()),
            ..Default::default()
        });
    }
    services.push(ServiceSummary {
        id: "webdav".into(),
        page: "webdav",
        name: "WebDAV 文件服务".into(),
        detail: if webdav.endpoint.is_empty() {
            "本地文件共享".into()
        } else {
            webdav.endpoint
        },
        status: match webdav.state.as_str() {
            "running" => "运行中".into(),
            "error" => format!("异常：{}", webdav.message),
            _ => "已停用".into(),
        },
        enabled: config.webdav.enabled,
        ..Default::default()
    });
    services
}

fn rule_status(enabled: bool, status: &str) -> String {
    if !enabled {
        "已停用".into()
    } else if status.is_empty() {
        "等待启动".into()
    } else {
        status.into()
    }
}

/// Project only display fields; credentials and private-key paths never enter the popover.
#[tauri::command]
pub async fn get_tray_snapshot(
    state: State<'_, AppState>,
    allow_cached: Option<bool>,
) -> Result<TraySnapshot, String> {
    let runtime = commands::get_runtime_status(state.clone(), allow_cached).await?;
    let overview = service_overview(&state, 12).await?;
    Ok(TraySnapshot { runtime, overview })
}

// This projection never invokes address discovery or sends credentials, key
// paths or ACME errors to the overview. The tray uses the same service list.
#[tauri::command]
pub async fn get_service_overview(state: State<'_, AppState>) -> Result<ServiceOverview, String> {
    service_overview(&state, 4).await
}

async fn service_overview(state: &AppState, log_count: usize) -> Result<ServiceOverview, String> {
    let webdav = state.webdav_manager.lock().await.status();
    let config = state.config.lock().map_err(|e| e.to_string())?;
    let bindings = commands::active_device_ddns_configs(&config);
    Ok(ServiceOverview {
        enabled_account_count: config.webdav.accounts.iter().filter(|a| a.enabled).count(),
        binding_count: bindings.len(),
        enabled_binding_count: bindings.iter().filter(|binding| binding.enabled).count(),
        services: service_summaries(&config, webdav, &bindings),
        logs: config::get_logs(log_count).into_iter().rev().collect(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn disabled_rule_does_not_keep_a_stale_running_status() {
        assert_eq!(rule_status(false, "运行中"), "已停用");
        assert_eq!(rule_status(true, ""), "等待启动");
        assert_eq!(rule_status(true, "端口冲突"), "端口冲突");
    }

    #[test]
    fn tray_lists_one_service_per_effective_dns_record() {
        let old = crate::config::DeviceDdnsConfig {
            device_id: "old-nic".into(),
            device_mac: "02:aa:bb:cc:dd:01".into(),
            domain: "example.test".into(),
            sub_domain: "game".into(),
            ..crate::config::DeviceDdnsConfig::default()
        };
        let new = crate::config::DeviceDdnsConfig {
            device_id: "new-nic".into(),
            device_mac: "02:aa:bb:cc:dd:02".into(),
            ..old.clone()
        };
        let config = AppConfig {
            device_ddns_configs: vec![old, new],
            ..AppConfig::default()
        };
        let webdav = WebDavRuntimeStatus {
            state: "disabled".into(),
            message: String::new(),
            endpoint: String::new(),
            active_since: String::new(),
        };
        let bindings = commands::active_device_ddns_configs(&config);
        let services = service_summaries(&config, webdav, &bindings);
        assert_eq!(
            services
                .iter()
                .filter(|service| service.name == "game.example.test")
                .count(),
            1
        );
        assert_eq!(bindings.len(), 1);
        assert_eq!(services[0].id, binding_id(&bindings[0]));
        assert_eq!(
            services[0].record_key,
            config::device_ddns_record_key(&bindings[0])
        );
    }

    #[test]
    fn snapshot_services_exclude_secrets() {
        let mut config = AppConfig::default();
        config.ddns.enabled = true;
        config.ddns.access_key_secret = "secret-not-for-the-popover".into();
        let webdav = WebDavRuntimeStatus {
            state: "disabled".into(),
            message: String::new(),
            endpoint: String::new(),
            active_since: String::new(),
        };
        config.reverse_proxy_rules.push(config::ReverseProxyRule {
            tls: "auto".into(),
            enabled: true,
            certificate_last_error: "private-error-details".into(),
            private_key_path: "private-key-location".into(),
            acme_access_key_secret: "private-credentials".into(),
            certificate_expires_at: "2027-03-14T00:00:00Z".into(),
            ..Default::default()
        });
        let summaries = serde_json::to_string(&service_summaries(&config, webdav, &[])).unwrap();
        assert!(!summaries.contains("secret-not-for-the-popover"));
        assert!(summaries.contains("renewal_failed"));
        assert!(summaries.contains("2027-03-14"));
        assert!(!summaries.contains("private-"));
        assert!(!summaries.contains("access_key"));
        assert!(!summaries.contains("private_key"));
    }
}
