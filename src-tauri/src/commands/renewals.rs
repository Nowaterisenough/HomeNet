use super::*;
use std::collections::{HashMap, HashSet};
use std::hash::{DefaultHasher, Hash, Hasher};
use tokio::time::Instant;

fn request_fields(r: &ReverseProxyRule) -> [&str; 9] {
    [
        &r.id,
        &r.domain,
        &r.tls,
        &r.acme_email,
        &r.acme_dns_provider,
        &r.acme_dns_domain,
        &r.acme_directory_url,
        &r.acme_access_key_id,
        &r.acme_access_key_secret,
    ]
}

// Backoff belongs to a specific set of ACME inputs. Fixing a misconfiguration
// should allow the next sweep to retry without retaining copies of credentials.
fn retry_key(rule: &ReverseProxyRule) -> u64 {
    let mut hash = DefaultHasher::new();
    request_fields(rule).hash(&mut hash);
    hash.finish()
}

#[derive(Default)]
pub(crate) struct RenewalSchedule {
    failures: HashMap<u64, (u32, Instant)>,
}

impl RenewalSchedule {
    fn failed(&mut self, key: u64, now: Instant) {
        let attempt = self.failures.get(&key).map_or(0, |(n, _)| *n);
        let delay = (300_u64 << attempt.min(7)).min(6 * 3600);
        self.failures
            .insert(key, (attempt + 1, now + Duration::from_secs(delay)));
    }

    fn ready(&self, key: u64, now: Instant) -> bool {
        self.failures
            .get(&key)
            .is_none_or(|(_, deadline)| *deadline <= now)
    }
}

pub(super) async fn issue(
    state: &AppState,
    rule_id: &str,
    manual: bool,
    progress: Option<Channel<String>>,
) -> Result<ReverseProxyRule, String> {
    // ACME orders share DNS challenge records and per-domain files. Serialize
    // them separately from listener changes so a slow order never blocks traffic.
    let current = || {
        read_config(&state.config)?
            .reverse_proxy_rules
            .iter()
            .find(|r| r.id == rule_id)
            .cloned()
            .ok_or_else(|| "反代规则已删除".to_string())
    };
    let requested = current()?;
    let mut schedule = state.renewals.lock().await;
    let rule = current()?;
    if request_fields(&requested) != request_fields(&rule) {
        return Err("排队期间证书配置已修改，请刷新后重试".into());
    }
    if !rule.certificate_last_issued_at.is_empty()
        && requested.certificate_last_issued_at != rule.certificate_last_issued_at
    {
        return Ok(rule);
    }
    let key = retry_key(&rule);
    if !manual
        && (!rule.enabled
            || !schedule.ready(key, Instant::now())
            || !crate::certificates::certificate_renewal_due(&rule))
    {
        return Ok(rule);
    }
    let report = |stage: &'static str| {
        if let Some(channel) = &progress {
            let _ = channel.send(stage.to_owned());
        }
    };
    let result = match validate_reverse_proxy_rule(&rule) {
        Ok(()) => crate::certificates::issue_certificate(&rule, &report).await,
        Err(error) => Err(error),
    };
    if result.is_err() {
        schedule.failed(key, Instant::now());
    } else {
        schedule.failures.remove(&key);
    }
    if result.is_ok() {
        report("reload");
    }
    let updated = rules::change_proxy_rules(state, |rules| {
        let current = rules
            .iter_mut()
            .find(|r| request_fields(r) == request_fields(&rule))
            .ok_or("证书申请期间反代规则已修改，请刷新后重试")?;
        match &result {
            Ok(issued) => apply_issued_certificate_to_rule(current, issued),
            Err(error) => current.certificate_last_error.clone_from(error),
        }
        Ok(())
    })
    .await?;
    match result {
        Ok(_) => {
            crate::config::add_service_log(
                format!("proxy:{rule_id}"),
                "info",
                "证书",
                &format!("反代自动证书已签发：{}", rule.domain),
            );
            updated
                .into_iter()
                .find(|r| r.id == rule_id)
                .ok_or_else(|| "反代规则已删除".into())
        }
        Err(error) => {
            crate::config::add_service_log(
                format!("proxy:{rule_id}"),
                "error",
                "证书",
                &format!("反代自动证书申请失败：{}，{error}", rule.domain),
            );
            Err(error)
        }
    }
}

pub(crate) async fn ensure_reverse_proxy_certificates(state: &AppState) {
    let candidates: Vec<_> = {
        let mut schedule = state.renewals.lock().await;
        let rules: Vec<_> = match read_config(&state.config) {
            Ok(config) => config
                .reverse_proxy_rules
                .iter()
                .filter(|r| r.enabled && r.tls == "auto" && !r.id.is_empty())
                .cloned()
                .collect(),
            Err(error) => {
                add_log("warn", "证书", &error);
                return;
            }
        };
        let keys: HashSet<_> = rules.iter().map(retry_key).collect();
        schedule.failures.retain(|key, _| keys.contains(key));
        rules
            .into_iter()
            .filter(|r| {
                schedule.ready(retry_key(r), Instant::now())
                    && crate::certificates::certificate_renewal_due(r)
            })
            .map(|r| r.id)
            .collect()
    };
    for id in candidates {
        let _ = issue(state, &id, false, None).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repeated_failures_back_off_per_rule_and_cap_at_six_hours() {
        let mut retry = RenewalSchedule::default();
        let now = Instant::now();
        let mut rule = ReverseProxyRule::default();
        let key = retry_key(&rule);
        rule.acme_email = "corrected@example.test".into();
        let changed = retry_key(&rule);
        for minutes in [5, 10, 20, 40, 80, 160, 320, 360, 360] {
            retry.failed(key, now);
            let deadline = now + Duration::from_secs(minutes * 60);
            assert!(!retry.ready(key, deadline - Duration::from_secs(1)));
            assert!(retry.ready(key, deadline));
            assert!(retry.ready(changed, now));
        }
    }
}
