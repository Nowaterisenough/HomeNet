//! The account book is the only persisted source of AliDNS credentials.
//! Hydrate the existing workers' input structs under the config transaction so
//! their operation identities and ACME retry keys still detect rotations.
use crate::{
    commands::{active_device_ddns_configs, device_ddns_domain, AppState},
    config::{device_ddns_record_key, AppConfig, DdnsConfig, DeviceDdnsConfig, ReverseProxyRule},
    config_store::{read_config, update_config},
    ddns::aliyun::AliyunDdns,
};
use serde::{Deserialize, Serialize};
use tauri::State;
use uuid::Uuid;

#[derive(Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct CloudAccount {
    id: String,
    name: String,
    access_key_id: String,
    access_key_secret: String,
    #[serde(default)]
    verify_domain: String,
    #[serde(default)]
    verified_at: i64,
    #[serde(default)]
    verification_failed: bool,
}
impl std::fmt::Debug for CloudAccount {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CloudAccount")
            .field("id", &self.id)
            .finish_non_exhaustive()
    }
}

pub(crate) fn account_name(cfg: &AppConfig, id: &str) -> Option<String> {
    account(cfg, id).ok().map(|a| a.name.clone())
}

fn account<'a>(cfg: &'a AppConfig, id: &str) -> Result<&'a CloudAccount, String> {
    cfg.cloud_accounts
        .iter()
        .find(|a| a.id == id)
        .ok_or_else(|| "云服务账号不存在，请重新选择".into())
}

fn resolve(cfg: &AppConfig, id: &str, key: &mut String, secret: &mut String) -> Result<(), String> {
    if !id.is_empty() {
        let a = account(cfg, id)?;
        key.clone_from(&a.access_key_id);
        secret.clone_from(&a.access_key_secret);
    }
    Ok(())
}
pub fn resolve_device(cfg: &AppConfig, b: &mut DeviceDdnsConfig) -> Result<(), String> {
    resolve(
        cfg,
        &b.cloud_account_id,
        &mut b.access_key_id,
        &mut b.access_key_secret,
    )
}
pub fn resolve_ddns(cfg: &AppConfig, b: &mut DdnsConfig) -> Result<(), String> {
    resolve(
        cfg,
        &b.cloud_account_id,
        &mut b.access_key_id,
        &mut b.access_key_secret,
    )
}
pub fn resolve_proxy(cfg: &AppConfig, r: &mut ReverseProxyRule) -> Result<(), String> {
    resolve(
        cfg,
        &r.cloud_account_id,
        &mut r.acme_access_key_id,
        &mut r.acme_access_key_secret,
    )
}

fn restore(
    accounts: &mut Vec<CloudAccount>,
    id: &mut String,
    key: &mut String,
    secret: &mut String,
) -> bool {
    if !id.is_empty() {
        if let Some(a) = accounts.iter().find(|a| a.id == *id) {
            key.clone_from(&a.access_key_id);
            secret.clone_from(&a.access_key_secret);
            return false;
        }
        // Never substitute a default account for a dangling reference.
        if key.is_empty() && secret.is_empty() {
            return false;
        }
    }
    if key.is_empty() && secret.is_empty() {
        return false;
    }
    if let Some(a) = accounts
        .iter()
        .find(|a| a.access_key_id == *key && a.access_key_secret == *secret)
    {
        id.clone_from(&a.id);
    } else {
        *id = Uuid::new_v4().to_string();
        let mut index = accounts.len() + 1;
        while accounts.iter().any(|a| a.name == format!("阿里云 {index}")) {
            index += 1
        }
        accounts.push(CloudAccount {
            id: id.clone(),
            name: format!("阿里云 {index}"),
            access_key_id: key.clone(),
            access_key_secret: secret.clone(),
            verify_domain: String::new(),
            verified_at: 0,
            verification_failed: false,
        });
    }
    true
}
pub fn restore_accounts(cfg: &mut AppConfig) -> bool {
    let accounts = &mut cfg.cloud_accounts;
    let d = &mut cfg.ddns;
    let mut changed = restore(
        accounts,
        &mut d.cloud_account_id,
        &mut d.access_key_id,
        &mut d.access_key_secret,
    );
    for b in cfg
        .device_ddns_configs
        .iter_mut()
        .chain(std::iter::once(&mut cfg.device_ddns))
    {
        changed |= restore(
            accounts,
            &mut b.cloud_account_id,
            &mut b.access_key_id,
            &mut b.access_key_secret,
        );
    }
    for r in &mut cfg.reverse_proxy_rules {
        changed |= restore(
            accounts,
            &mut r.cloud_account_id,
            &mut r.acme_access_key_id,
            &mut r.acme_access_key_secret,
        );
    }
    if !accounts.iter().any(|a| a.id == cfg.default_cloud_account) {
        let default = accounts.first().map(|a| a.id.clone()).unwrap_or_default();
        changed |= default != cfg.default_cloud_account;
        cfg.default_cloud_account = default;
    }
    changed
}

#[derive(Serialize)]
struct Link {
    id: String,
    kind: &'static str,
    name: String,
    domain: String,
    enabled: bool,
    status: String,
    record_key: Option<(String, String, String)>,
    expires_at: String,
}
fn links(cfg: &AppConfig, id: &str) -> Vec<Link> {
    let mut out = Vec::new();
    let d = &cfg.ddns;
    if d.cloud_account_id == id && (d.enabled || !d.domain.is_empty()) {
        out.push(Link {
            id: "ddns".into(),
            kind: "local",
            name: "本机 DDNS".into(),
            domain: if d.sub_domain.is_empty() || d.sub_domain == "@" {
                d.domain.clone()
            } else {
                format!("{}.{}", d.sub_domain, d.domain)
            },
            enabled: d.enabled,
            status: String::new(),
            record_key: None,
            expires_at: String::new(),
        });
    }
    for b in active_device_ddns_configs(cfg)
        .iter()
        .filter(|b| b.cloud_account_id == id)
    {
        let domain = device_ddns_domain(b);
        out.push(Link {
            id: format!("{}:{domain}", b.record_type),
            kind: "devices",
            name: if b.device_name.is_empty() {
                b.device_mac.clone()
            } else {
                b.device_name.clone()
            },
            domain,
            enabled: b.enabled,
            status: b.last_result.clone(),
            record_key: device_ddns_record_key(b),
            expires_at: String::new(),
        });
    }
    for r in cfg
        .reverse_proxy_rules
        .iter()
        .filter(|r| r.tls == "auto" && r.cloud_account_id == id)
    {
        out.push(Link {
            id: r.id.clone(),
            kind: "proxy",
            name: if r.remark.is_empty() {
                "反向代理".into()
            } else {
                r.remark.clone()
            },
            domain: r.domain.clone(),
            enabled: r.enabled,
            status: r.certificate_last_error.clone(),
            record_key: None,
            expires_at: r.certificate_expires_at.clone(),
        });
    }
    out
}

#[derive(Serialize)]
pub struct AccountView {
    id: String,
    name: String,
    masked_key: String,
    is_default: bool,
    verify_domain: String,
    verified_at: i64,
    verification_failed: bool,
    links: Vec<Link>,
}
#[tauri::command]
pub fn list_cloud_accounts(state: State<'_, AppState>) -> Result<Vec<AccountView>, String> {
    let cfg = read_config(&state.config)?;
    Ok(cfg
        .cloud_accounts
        .iter()
        .map(|a| {
            let key = &a.access_key_id;
            let masked_key = if key.is_ascii() && key.len() > 9 {
                format!("{} •••• •••• {}", &key[..4], &key[key.len() - 4..])
            } else {
                "•••• ••••".into()
            };
            AccountView {
                id: a.id.clone(),
                name: a.name.clone(),
                is_default: cfg.default_cloud_account == a.id,
                masked_key,
                verify_domain: a.verify_domain.clone(),
                verified_at: a.verified_at,
                verification_failed: a.verification_failed,
                links: links(&cfg, &a.id),
            }
        })
        .collect())
}

fn validate_name(cfg: &AppConfig, id: &str, name: &str) -> Result<(), String> {
    if name.is_empty() || name.chars().count() > 40 {
        return Err("请填写不超过 40 个字符的账号名称".into());
    }
    if cfg
        .cloud_accounts
        .iter()
        .any(|a| a.id != id && a.name.eq_ignore_ascii_case(name))
    {
        return Err("该账号名称已被使用".into());
    }
    Ok(())
}
fn now() -> i64 {
    chrono::Utc::now().timestamp_millis()
}
async fn check(a: &CloudAccount) -> Result<(), String> {
    if a.access_key_id.is_empty() || a.access_key_secret.is_empty() {
        return Err("请填写完整的 AccessKey ID 和 Secret".into());
    }
    if a.verify_domain.contains([' ', '/', ':', '?', '#']) {
        return Err("请填写验证域名，不含协议和路径".into());
    }
    AliyunDdns::new(DdnsConfig {
        access_key_id: a.access_key_id.clone(),
        access_key_secret: a.access_key_secret.clone(),
        ..Default::default()
    })
    .verify_account(&a.verify_domain)
    .await
}

#[derive(Deserialize)]
pub struct SaveAccount {
    id: Option<String>,
    name: String,
    access_key_id: String,
    access_key_secret: String,
    verify_domain: String,
    make_default: bool,
}
#[tauri::command]
pub async fn save_cloud_account(
    state: State<'_, AppState>,
    request: SaveAccount,
) -> Result<String, String> {
    let before = request
        .id
        .as_deref()
        .map(|id| account(&*read_config(&state.config)?, id).cloned())
        .transpose()?;
    let id = request.id.unwrap_or_else(|| Uuid::new_v4().to_string());
    let mut next = CloudAccount {
        id: id.clone(),
        name: request.name.trim().into(),
        access_key_id: request.access_key_id.trim().into(),
        access_key_secret: request.access_key_secret.trim().into(),
        verify_domain: request.verify_domain.trim().trim_end_matches('.').into(),
        verified_at: 0,
        verification_failed: false,
    };
    validate_name(&*read_config(&state.config)?, &id, &next.name)?;
    check(&next).await?;
    next.verified_at = now();
    // Serialize against listener reconciliation, which publishes a copy of all proxy rules.
    let _manager = state.reverse_proxy_manager.lock().await;
    update_config(&state.config, |cfg| {
        validate_name(cfg, &id, &next.name)?;
        if cfg.cloud_accounts.iter().any(|a| {
            a.id != id
                && a.access_key_id == next.access_key_id
                && a.access_key_secret == next.access_key_secret
        }) {
            return Err("该密钥已保存，请选择已有账号".into());
        }
        if let Some(previous) = before {
            if account(cfg, &id)? != &previous {
                return Err("账号已发生变化，请刷新后重试".into());
            }
            *cfg.cloud_accounts
                .iter_mut()
                .find(|a| a.id == id)
                .ok_or("账号已移除")? = next;
        } else {
            cfg.cloud_accounts.push(next)
        }
        if request.make_default {
            cfg.default_cloud_account = id.clone()
        }
        restore_accounts(cfg);
        Ok(())
    })?;
    state.ddns_config_changed.send_replace(());
    Ok(id)
}

#[tauri::command]
pub async fn verify_cloud_account(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let saved = account(&*read_config(&state.config)?, &id)?.clone();
    let result = check(&saved).await;
    update_config(&state.config, |cfg| {
        let a = cfg
            .cloud_accounts
            .iter_mut()
            .find(|a| a.id == id)
            .ok_or("账号已移除")?;
        if *a != saved {
            return Err("账号已变化，请重新验证".into());
        }
        a.verification_failed = result.is_err();
        a.verified_at = now();
        Ok(())
    })?;
    result
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AccountAction {
    Rename,
    Default,
    Remove,
    AssignLocal,
}
fn manage(cfg: &mut AppConfig, id: &str, action: AccountAction, value: &str) -> Result<(), String> {
    let index = cfg
        .cloud_accounts
        .iter()
        .position(|a| a.id == id)
        .ok_or("账号已移除")?;
    match action {
        AccountAction::Default => cfg.default_cloud_account = id.into(),
        AccountAction::Rename => {
            validate_name(cfg, id, value.trim())?;
            cfg.cloud_accounts[index].name = value.trim().into()
        }
        AccountAction::AssignLocal => {
            if cfg.ddns.cloud_account_id != id {
                return Err("本机 DDNS 配置已变更".into());
            }
            account(cfg, value)?;
            cfg.ddns.cloud_account_id = value.into();
        }
        AccountAction::Remove => {
            let count = links(cfg, id).len();
            if count > 0 {
                return Err(format!("账号仍关联 {count} 项服务，请先更换账号"));
            }
            cfg.cloud_accounts.remove(index);
            // An unused legacy template or non-auto rule must not resurrect an account.
            if cfg.ddns.cloud_account_id == id {
                cfg.ddns.cloud_account_id.clear();
                cfg.ddns.access_key_id.clear();
                cfg.ddns.access_key_secret.clear();
            }
            if cfg.device_ddns.cloud_account_id == id {
                cfg.device_ddns.cloud_account_id.clear();
                cfg.device_ddns.access_key_id.clear();
                cfg.device_ddns.access_key_secret.clear();
            }
            for r in cfg
                .reverse_proxy_rules
                .iter_mut()
                .filter(|r| r.cloud_account_id == id)
            {
                r.cloud_account_id.clear();
                r.acme_access_key_id.clear();
                r.acme_access_key_secret.clear();
            }
        }
    }
    restore_accounts(cfg);
    Ok(())
}
#[tauri::command]
pub async fn manage_cloud_account(
    state: State<'_, AppState>,
    id: String,
    action: AccountAction,
    value: Option<String>,
) -> Result<(), String> {
    let _manager = state.reverse_proxy_manager.lock().await;
    update_config(&state.config, |cfg| {
        manage(cfg, &id, action, value.as_deref().unwrap_or(""))
    })?;
    state.ddns_config_changed.send_replace(());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn migration_groups_exact_pairs_and_round_trips_without_exposing_keys() {
        let mut cfg = AppConfig::default();
        cfg.device_ddns_configs.push(DeviceDdnsConfig {
            device_mac: "02:aa:12:34:56:78".into(),
            domain: "test.example".into(),
            access_key_id: "old-id".into(),
            access_key_secret: "original-secret".into(),
            ..Default::default()
        });
        cfg.reverse_proxy_rules.push(ReverseProxyRule {
            tls: "auto".into(),
            acme_access_key_id: "old-id".into(),
            acme_access_key_secret: "original-secret".into(),
            ..Default::default()
        });
        cfg.ddns.access_key_id = "old-id".into();
        cfg.ddns.access_key_secret = "other-secret".into();
        assert!(restore_accounts(&mut cfg));
        assert_eq!(cfg.cloud_accounts.len(), 2);
        let id = cfg.device_ddns_configs[0].cloud_account_id.clone();
        assert_eq!(links(&cfg, &id).len(), 2);
        assert!(manage(&mut cfg, &id, AccountAction::Remove, "").is_err());
        let file = toml::to_string(&cfg).unwrap();
        assert_eq!(file.matches("original-secret").count(), 1);
        let mut next: AppConfig = toml::from_str(&file).unwrap();
        assert!(!restore_accounts(&mut next));
        assert_eq!(cfg, next);
        next.cloud_accounts
            .iter_mut()
            .find(|a| a.id == id)
            .unwrap()
            .access_key_secret = "rotated".into();
        restore_accounts(&mut next);
        assert_eq!(next.device_ddns_configs[0].access_key_secret, "rotated");
        assert_eq!(
            next.reverse_proxy_rules[0].acme_access_key_secret,
            "rotated"
        );
        let ipc =
            serde_json::to_string(&(next.device_ddns_configs, next.reverse_proxy_rules)).unwrap();
        assert!(!ipc.contains("rotated") && !ipc.contains("old-id"));
    }
}
