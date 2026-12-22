use crate::config::{add_log, ForwardRule};
use crate::forward::{tcp, udp};
use std::collections::{HashMap, HashSet};
use tokio::task::JoinHandle;

struct ActiveListener {
    tasks: Vec<JoinHandle<()>>,
    signature: String,
}

impl Drop for ActiveListener {
    fn drop(&mut self) {
        for task in &self.tasks {
            task.abort();
        }
    }
}

async fn stop_tasks(tasks: &mut Vec<JoinHandle<()>>) {
    for task in tasks.iter() {
        task.abort();
    }
    // Rebinding must wait for the old task to actually drop its socket.
    for task in tasks.drain(..) {
        let _ = task.await;
    }
}

enum ForwardProtocolKind {
    Tcp,
    Udp,
}

/// Manages the lifecycle of all port-forwarding listeners.
pub struct ForwardManager {
    active: HashMap<String, ActiveListener>,
}

/// Status returned for a rule after apply.
#[derive(Clone)]
pub struct RuleApplyResult {
    pub rule_id: String,
    pub status: String,
}

fn rule_label(rule: &ForwardRule) -> String {
    if rule.remark.trim().is_empty() {
        format!("{}:{}", rule.listen_addr.trim(), rule.listen_port)
    } else {
        rule.remark.trim().to_string()
    }
}

fn listen_endpoint(rule: &ForwardRule) -> String {
    let addr = if rule.listen_addr.trim().is_empty() {
        "::"
    } else {
        rule.listen_addr.trim()
    };
    format!("[{}]:{}", addr, rule.listen_port)
}

fn rule_signature(rule: &ForwardRule) -> String {
    let listen_addr = if rule.listen_addr.trim().is_empty() {
        "::"
    } else {
        rule.listen_addr.trim()
    };
    format!(
        "{}|{}|{}|{}|{}|{}",
        rule.protocol.trim().to_uppercase(),
        rule.mode.trim().to_lowercase(),
        listen_addr,
        rule.listen_port,
        rule.target_ip.trim(),
        rule.target_port,
    )
}

fn protocol_kinds(rule: &ForwardRule) -> Vec<ForwardProtocolKind> {
    match rule.protocol.trim().to_uppercase().as_str() {
        "UDP" => vec![ForwardProtocolKind::Udp],
        "TCP+UDP" | "UDP+TCP" => vec![ForwardProtocolKind::Tcp, ForwardProtocolKind::Udp],
        _ => vec![ForwardProtocolKind::Tcp],
    }
}

/// Probe the same local endpoints as the real listener, without forwarding traffic.
/// This is advisory. Only apply_rules can confirm the final bind.
pub(crate) async fn check_port(rule: &ForwardRule, port: u16) -> std::io::Result<()> {
    let endpoint = super::format_socket_endpoint(&rule.listen_addr, port, "::");
    for protocol in protocol_kinds(rule) {
        match protocol {
            ForwardProtocolKind::Tcp => {
                let addr = tokio::net::lookup_host(&endpoint)
                    .await?
                    .next()
                    .ok_or(std::io::ErrorKind::AddrNotAvailable)?;
                let socket = if addr.is_ipv4() {
                    tokio::net::TcpSocket::new_v4()?
                } else {
                    tokio::net::TcpSocket::new_v6()?
                };
                socket.bind(addr)?;
            }
            ForwardProtocolKind::Udp => {
                tokio::net::UdpSocket::bind(&endpoint).await?;
            }
        }
    }
    Ok(())
}

impl ForwardManager {
    pub fn new() -> Self {
        Self {
            active: HashMap::new(),
        }
    }

    /// Apply a set of forwarding rules.
    /// Returns status updates for each rule (so the config can be updated).
    pub async fn apply_rules(&mut self, rules: &[ForwardRule]) -> Vec<RuleApplyResult> {
        let mut results: Vec<RuleApplyResult> = Vec::new();
        let desired_ids: HashSet<&str> = rules.iter().map(|r| r.id.as_str()).collect();

        // Stop rules that were removed
        let to_stop: Vec<String> = self
            .active
            .keys()
            .filter(|id| !desired_ids.contains(&id.as_str()))
            .cloned()
            .collect();

        for id in &to_stop {
            if let Some(mut active) = self.active.remove(id) {
                stop_tasks(&mut active.tasks).await;
                add_log("info", "转发", &format!("转发规则 [{}] 已停止", id));
            }
        }

        // Start / restart rules
        for rule in rules {
            if !rule.enabled {
                if let Some(mut active) = self.active.remove(&rule.id) {
                    stop_tasks(&mut active.tasks).await;
                    crate::config::add_service_log(
                        format!("forward:{}", rule.id),
                        "info",
                        "转发",
                        &format!("转发规则 [{}] 已禁用，监听已关闭", rule_label(rule)),
                    );
                }
                results.push(RuleApplyResult {
                    rule_id: rule.id.clone(),
                    status: "已禁用".into(),
                });
                continue;
            }

            let signature = rule_signature(rule);

            // If already active with the same effective config, keep it.
            if let Some(active) = self.active.get(&rule.id) {
                if active.signature == signature
                    && active.tasks.iter().all(|task| !task.is_finished())
                {
                    results.push(RuleApplyResult {
                        rule_id: rule.id.clone(),
                        status: "正常".into(),
                    });
                    continue;
                }
            }

            if let Some(mut active) = self.active.remove(&rule.id) {
                stop_tasks(&mut active.tasks).await;
                crate::config::add_service_log(
                    format!("forward:{}", rule.id),
                    "info",
                    "转发",
                    &format!("转发规则 [{}] 配置已变更，正在重启监听", rule_label(rule)),
                );
            }

            // Start the listener
            let mut tasks = Vec::new();
            let mut start_error = None;
            for protocol in protocol_kinds(rule) {
                let result = match protocol {
                    ForwardProtocolKind::Tcp => tcp::spawn_forwarder(rule).await,
                    ForwardProtocolKind::Udp => udp::spawn_forwarder(rule).await,
                };
                match result {
                    Ok(task) => tasks.push(task),
                    Err(e) => {
                        start_error = Some(e);
                        break;
                    }
                }
            }

            match start_error {
                None => {
                    self.active
                        .insert(rule.id.clone(), ActiveListener { tasks, signature });
                    crate::config::add_service_log(
                        format!("forward:{}", rule.id),
                        "info",
                        "转发",
                        &format!(
                            "转发规则 [{}] 已启动，监听 {} → {}:{}",
                            rule_label(rule),
                            listen_endpoint(rule),
                            rule.target_ip,
                            rule.target_port,
                        ),
                    );
                    results.push(RuleApplyResult {
                        rule_id: rule.id.clone(),
                        status: "正常".into(),
                    });
                }
                Some(e) => {
                    stop_tasks(&mut tasks).await;
                    let is_conflict = e.kind() == std::io::ErrorKind::AddrInUse;
                    let status = if is_conflict { "冲突" } else { "错误" };
                    if is_conflict {
                        crate::config::add_service_log(
                            format!("forward:{}", rule.id),
                            "warn",
                            "转发",
                            &format!(
                                "转发规则 [{}] 监听端口 {} 冲突，已跳过启动",
                                rule_label(rule),
                                rule.listen_port
                            ),
                        );
                    } else {
                        crate::config::add_service_log(
                            format!("forward:{}", rule.id),
                            "error",
                            "转发",
                            &format!("转发规则 [{}] 启动失败：{}", rule_label(rule), e),
                        );
                    }
                    results.push(RuleApplyResult {
                        rule_id: rule.id.clone(),
                        status: status.into(),
                    });
                }
            }
        }

        results
    }

    /// Stop all active forwarding listeners.
    #[allow(dead_code)]
    pub async fn stop_all(&mut self) {
        for (id, mut active) in self.active.drain() {
            stop_tasks(&mut active.tasks).await;
            add_log("info", "转发", &format!("转发规则 [{}] 已停止", id));
        }
    }

    /// Return the number of active listeners.
    #[allow(dead_code)]
    pub fn active_count(&self) -> usize {
        self.active.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn conflicts_are_reported_and_reconfiguration_releases_the_old_socket() {
        let busy = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = busy.local_addr().unwrap().port();
        let mut rule = ForwardRule {
            id: "relay".into(),
            enabled: true,
            protocol: "TCP".into(),
            listen_addr: "127.0.0.1".into(),
            listen_port: port,
            target_ip: "127.0.0.1".into(),
            target_port: 80,
            mode: "relay".into(),
            remark: String::new(),
            status: String::new(),
        };
        let mut manager = ForwardManager::new();
        assert_eq!(
            manager.apply_rules(std::slice::from_ref(&rule)).await[0].status,
            "冲突"
        );
        drop(busy);
        for target in [80, 81, 82] {
            rule.target_port = target;
            assert_eq!(
                manager.apply_rules(std::slice::from_ref(&rule)).await[0].status,
                "正常"
            );
        }
        manager.apply_rules(&[]).await;
        TcpListener::bind(("127.0.0.1", port)).await.unwrap();
    }
}
