//! Rule mutations and periodic reconciliation share the same manager lock.
//! The listener results and the user's edits are committed together.
use super::*;
use std::collections::HashSet;

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RuleAction {
    Enable,
    Disable,
    Delete,
}

fn edit_batch<R>(
    rules: &mut Vec<R>,
    ids: &[String],
    action: RuleAction,
    id: fn(&R) -> &str,
    enabled: fn(&mut R) -> &mut bool,
) -> Result<(), String> {
    let selected: HashSet<_> = ids.iter().map(String::as_str).collect();
    if selected.is_empty() || selected.contains("") {
        return Err("请先选择规则".into());
    }
    let existing: HashSet<_> = rules.iter().map(id).collect();
    if !selected.is_subset(&existing) {
        return Err("选中的规则已变更，请刷新后重试".into());
    }
    match action {
        RuleAction::Delete => rules.retain(|rule| !selected.contains(id(rule))),
        _ => {
            for rule in rules.iter_mut().filter(|rule| selected.contains(id(rule))) {
                *enabled(rule) = matches!(action, RuleAction::Enable);
            }
        }
    }
    Ok(())
}

fn upsert<R>(rules: &mut Vec<R>, rule: R, id: fn(&R) -> &str) {
    if let Some(existing) = rules.iter_mut().find(|existing| id(existing) == id(&rule)) {
        *existing = rule;
    } else {
        rules.push(rule);
    }
}

async fn change_forward_rules(
    state: &AppState,
    change: impl FnOnce(&mut Vec<ForwardRule>) -> Result<(), String>,
) -> Result<Vec<ForwardRule>, String> {
    let mut manager = state.forward_manager.lock().await;
    let mut rules = read_config(&state.config)?.forward_rules.clone();
    change(&mut rules)?;
    let results = manager.apply_rules(&rules).await;
    for (i, status) in changed_rule_statuses(
        rules.iter().map(|r| (r.id.as_str(), r.status.as_str())),
        results.into_iter().map(|r| (r.rule_id, r.status)),
    ) {
        rules[i].status = status;
    }
    if rules != read_config(&state.config)?.forward_rules {
        let persisted = update_config(&state.config, |config| {
            config.forward_rules.clone_from(&rules);
            Ok(())
        });
        if let Err(error) = persisted {
            let original = read_config(&state.config)?.forward_rules.clone();
            manager.apply_rules(&original).await;
            return Err(error);
        }
    }
    Ok(rules)
}

pub(super) async fn change_proxy_rules(
    state: &AppState,
    change: impl FnOnce(&mut Vec<ReverseProxyRule>) -> Result<(), String>,
) -> Result<Vec<ReverseProxyRule>, String> {
    let mut manager = state.reverse_proxy_manager.lock().await;
    let mut rules = read_config(&state.config)?.reverse_proxy_rules.clone();
    change(&mut rules)?;
    let results = manager.apply_rules(&rules).await;
    for (i, status) in changed_rule_statuses(
        rules.iter().map(|r| (r.id.as_str(), r.status.as_str())),
        results.into_iter().map(|r| (r.rule_id, r.status)),
    ) {
        rules[i].status = status;
    }
    if rules != read_config(&state.config)?.reverse_proxy_rules {
        let persisted = update_config(&state.config, |config| {
            config.reverse_proxy_rules.clone_from(&rules);
            crate::cloud::restore_accounts(config);
            Ok(())
        });
        if let Err(error) = persisted {
            let original = read_config(&state.config)?.reverse_proxy_rules.clone();
            manager.apply_rules(&original).await;
            return Err(error);
        }
    }
    Ok(rules)
}

pub(crate) async fn reapply_forward_rules(state: &AppState) {
    if let Err(error) = change_forward_rules(state, |_| Ok(())).await {
        add_log("warn", "转发", &error);
    }
}

pub(crate) async fn reapply_reverse_proxy_rules(state: &AppState) {
    if let Err(error) = change_proxy_rules(state, |_| Ok(())).await {
        add_log("warn", "反代", &error);
    }
}

#[tauri::command]
pub async fn list_forward_rules(state: State<'_, AppState>) -> Result<Vec<ForwardRule>, String> {
    Ok(read_config(&state.config)?.forward_rules.clone())
}

#[tauri::command]
pub async fn check_forward_port(
    state: State<'_, AppState>,
    rule_id: String,
    port: u16,
) -> Result<(), String> {
    if port == 0 {
        return Err("端口范围为 1–65535".into());
    }
    let rule = read_config(&state.config)?
        .forward_rules
        .iter()
        .find(|r| r.id == rule_id)
        .cloned()
        .ok_or("规则已删除")?;
    crate::forward::manager::check_port(&rule, port)
        .await
        .map_err(|err| match err.kind() {
            std::io::ErrorKind::AddrInUse => format!("端口 {port} 已被占用"),
            std::io::ErrorKind::PermissionDenied => format!("没有权限使用端口 {port}"),
            _ => format!("无法监听端口 {port}，{err}"),
        })
}

#[tauri::command]
pub async fn save_forward_rule(
    state: State<'_, AppState>,
    mut rule: ForwardRule,
) -> Result<ForwardRule, String> {
    ensure_supported_forward_mode(&rule.mode)?;
    normalize_forward_rule(&mut rule);
    validate_forward_rule(&rule)?;
    if rule.id.trim().is_empty() {
        rule.id = Uuid::new_v4().to_string();
    }
    let id = rule.id.clone();
    let rules = change_forward_rules(&state, |rules| {
        upsert(rules, rule, |r| &r.id);
        Ok(())
    })
    .await?;
    let saved = rules
        .into_iter()
        .find(|r| r.id == id)
        .ok_or("转发规则已删除")?;
    crate::config::add_service_log(
        format!("forward:{}", saved.id),
        "info",
        "转发",
        &format!(
            "转发规则已保存：{}，{}",
            describe_forward_rule(&saved),
            saved.status
        ),
    );
    Ok(saved)
}

#[tauri::command]
pub async fn mutate_forward_rules(
    state: State<'_, AppState>,
    rule_ids: Vec<String>,
    action: RuleAction,
) -> Result<Vec<ForwardRule>, String> {
    let updated = change_forward_rules(&state, |rules| {
        edit_batch(rules, &rule_ids, action, |r| &r.id, |r| &mut r.enabled)
    })
    .await?;
    log_action("转发", action, rule_ids.len());
    Ok(updated)
}

#[tauri::command]
pub async fn delete_forward_rule(
    state: State<'_, AppState>,
    rule_id: String,
) -> Result<(), String> {
    mutate_forward_rules(state, vec![rule_id], RuleAction::Delete)
        .await
        .map(drop)
}

#[tauri::command]
pub async fn enable_forward_rule(
    state: State<'_, AppState>,
    rule_id: String,
    enabled: bool,
) -> Result<(), String> {
    let action = if enabled {
        RuleAction::Enable
    } else {
        RuleAction::Disable
    };
    mutate_forward_rules(state, vec![rule_id], action)
        .await
        .map(drop)
}

#[tauri::command]
pub async fn list_reverse_proxy_rules(
    state: State<'_, AppState>,
) -> Result<Vec<ReverseProxyRule>, String> {
    Ok(read_config(&state.config)?.reverse_proxy_rules.clone())
}

// Automatic certificate state belongs to the issuer, not the editor. A drawer
// can stay open for the whole duration of a renewal.
fn merge_automatic_certificate(rule: &mut ReverseProxyRule, current: Option<&ReverseProxyRule>) {
    if rule.tls != "auto" {
        return;
    }
    if let Some(old) = current.filter(|r| r.tls == "auto" && r.domain == rule.domain) {
        rule.certificate.clone_from(&old.certificate);
        rule.certificate_path.clone_from(&old.certificate_path);
        rule.private_key_path.clone_from(&old.private_key_path);
        rule.certificate_expires_at
            .clone_from(&old.certificate_expires_at);
        rule.certificate_last_issued_at
            .clone_from(&old.certificate_last_issued_at);
        rule.certificate_last_error
            .clone_from(&old.certificate_last_error);
    } else {
        rule.certificate.clear();
        rule.certificate_path.clear();
        rule.private_key_path.clear();
        rule.certificate_expires_at.clear();
        rule.certificate_last_issued_at.clear();
        rule.certificate_last_error.clear();
    }
}

#[tauri::command]
pub async fn save_reverse_proxy_rule(
    state: State<'_, AppState>,
    mut rule: ReverseProxyRule,
) -> Result<ReverseProxyRule, String> {
    normalize_reverse_proxy_rule(&mut rule);
    if rule.id.trim().is_empty() {
        rule.id = Uuid::new_v4().to_string();
    }
    let id = rule.id.clone();
    let rules = change_proxy_rules(&state, |rules| {
        crate::cloud::resolve_proxy(&*read_config(&state.config)?, &mut rule)?;
        validate_reverse_proxy_rule(&rule)?;
        merge_automatic_certificate(&mut rule, rules.iter().find(|r| r.id == id));
        upsert(rules, rule, |r| &r.id);
        Ok(())
    })
    .await?;
    let saved = rules
        .into_iter()
        .find(|r| r.id == id)
        .ok_or("反代规则已删除")?;
    crate::config::add_service_log(
        format!("proxy:{}", saved.id),
        "info",
        "反代",
        &format!(
            "反代规则已保存：{}，{}",
            describe_reverse_proxy_rule(&saved),
            saved.status
        ),
    );
    Ok(saved)
}

#[tauri::command]
pub async fn mutate_reverse_proxy_rules(
    state: State<'_, AppState>,
    rule_ids: Vec<String>,
    action: RuleAction,
) -> Result<Vec<ReverseProxyRule>, String> {
    let updated = change_proxy_rules(&state, |rules| {
        edit_batch(rules, &rule_ids, action, |r| &r.id, |r| &mut r.enabled)
    })
    .await?;
    log_action("反代", action, rule_ids.len());
    Ok(updated)
}

fn log_action(module: &str, action: RuleAction, count: usize) {
    let verb = match action {
        RuleAction::Enable => "启用",
        RuleAction::Disable => "停用",
        RuleAction::Delete => "删除",
    };
    add_log("info", module, &format!("已{verb} {count} 条规则"));
}

#[tauri::command]
pub async fn delete_reverse_proxy_rule(
    state: State<'_, AppState>,
    rule_id: String,
) -> Result<(), String> {
    mutate_reverse_proxy_rules(state, vec![rule_id], RuleAction::Delete)
        .await
        .map(drop)
}

#[tauri::command]
pub async fn enable_reverse_proxy_rule(
    state: State<'_, AppState>,
    rule_id: String,
    enabled: bool,
) -> Result<(), String> {
    let action = if enabled {
        RuleAction::Enable
    } else {
        RuleAction::Disable
    };
    mutate_reverse_proxy_rules(state, vec![rule_id], action)
        .await
        .map(drop)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn editor_preserves_renewals_but_never_reuses_a_different_domains_certificate() {
        let current = ReverseProxyRule {
            domain: "first.test".into(),
            tls: "auto".into(),
            certificate_path: "new.pem".into(),
            certificate_last_issued_at: "2026-12-01".into(),
            ..Default::default()
        };
        let mut edit = current.clone();
        edit.certificate_path = "stale.pem".into();
        edit.certificate_last_issued_at.clear();
        merge_automatic_certificate(&mut edit, Some(&current));
        assert_eq!(edit, current);
        edit.domain = "other.test".into();
        merge_automatic_certificate(&mut edit, Some(&current));
        assert!(edit.certificate_path.is_empty());
        assert!(edit.certificate_last_issued_at.is_empty());
    }

    #[test]
    fn batch_is_validated_before_mutation_and_keeps_rule_order() {
        let mut rules = vec![("one", false), ("two", false), ("three", false)];
        let change = |rules: &mut Vec<(&'static str, bool)>, ids: &[&str], action| {
            edit_batch(
                rules,
                &ids.iter().map(|id| id.to_string()).collect::<Vec<_>>(),
                action,
                |r| r.0,
                |r| &mut r.1,
            )
        };
        assert!(change(&mut rules, &["one", "missing"], RuleAction::Delete).is_err());
        assert_eq!(rules.len(), 3);
        change(&mut rules, &["three", "one"], RuleAction::Enable).unwrap();
        assert_eq!(rules, [("one", true), ("two", false), ("three", true)]);
        change(&mut rules, &["one"], RuleAction::Disable).unwrap();
        change(&mut rules, &["two", "three"], RuleAction::Delete).unwrap();
        assert_eq!(rules, [("one", false)]);
    }
}
