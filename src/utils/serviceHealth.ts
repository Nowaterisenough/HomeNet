import type { ForwardRule, ReverseProxyRule, ServiceSummary } from "../types";
import { formatEndpoint } from "./presentation.ts";

export interface Issue {
  label: string;
  tone: "warning" | "error";
}

export type Rule = ForwardRule | ReverseProxyRule;
export type RuleFilter = "all" | "enabled" | "disabled" | "issue";

const day = 86_400_000;

// The issuer currently records an estimated expiry, not a parsed X.509 date.
export function certificateHint(expiresAt?: string, now = Date.now()) {
  if (!expiresAt) return null;
  const remaining = Date.parse(expiresAt) - now;
  if (!Number.isFinite(remaining)) return null;
  const days = Math.ceil(remaining / day);
  return {
    label:
      remaining <= 0
        ? "预计已到期"
        : remaining < day
          ? "预计不足 1 天"
          : `预计剩 ${days} 天`,
    tone:
      remaining <= 0 ? "error" : remaining <= 14 * day ? "warning" : "neutral",
  } as const;
}

export function ddnsIssue(status: string): Issue | null {
  if (!status || /^(等待|未绑定|已停用|已启用|正在同步)/.test(status))
    return null;
  if (/设备离线/.test(status)) return { label: "设备离线", tone: "warning" };
  if (
    /^(无需更新|已更新|已新增|已同步|成功|同步成功|正常|未变化|无需变更)/.test(
      status,
    )
  )
    return null;
  return {
    label: /超时|timed? ?out|timeout/i.test(status) ? "同步超时" : "同步失败",
    tone: "error",
  };
}

export function ruleIssue(
  rule: Rule | ServiceSummary,
  now = Date.now(),
): Issue | null {
  if (!rule.enabled) return null;
  if (/冲突/.test(rule.status)) return { label: "冲突", tone: "error" };
  if (/错误|失败|异常|缺失|error|fail/i.test(rule.status))
    return { label: rule.status, tone: "error" };
  const auto =
    "tls" in rule
      ? rule.tls === "auto"
      : "page" in rule && rule.page === "proxy";
  if (auto && "certificate_expires_at" in rule) {
    const hint = certificateHint(rule.certificate_expires_at, now);
    if (hint?.tone === "error") return { label: hint.label, tone: hint.tone };
    const failed =
      "certificate_last_error" in rule
        ? rule.certificate_last_error
        : rule.renewal_failed;
    if (failed) return { label: "签发失败", tone: "error" };
    if (hint?.tone === "warning") return { label: "即将到期", tone: hint.tone };
  }
  if ("renewal_failed" in rule && rule.renewal_failed)
    return { label: "签发失败", tone: "error" };
  return null;
}

export function serviceIssue(
  service: ServiceSummary,
  now = Date.now(),
): Issue | null {
  if (!service.enabled) return null;
  if (service.page === "devices") return ddnsIssue(service.status);
  if (service.page === "webdav")
    return service.status.startsWith("异常")
      ? { label: "服务异常", tone: "error" }
      : null;
  const issue = ruleIssue(service, now);
  if (issue?.label === "冲突" && service.listen_port) {
    return { ...issue, label: `端口 ${service.listen_port} 冲突` };
  }
  return issue;
}

export function serviceIssues(services: ServiceSummary[]) {
  const now = Date.now();
  return services
    .flatMap((service) => {
      const issue = serviceIssue(service, now);
      return issue ? [{ service, ...issue }] : [];
    })
    .sort(
      (a, b) => Number(a.tone === "warning") - Number(b.tone === "warning"),
    );
}

export function filterRules<T extends Rule>(
  rules: T[],
  query: string,
  filter: RuleFilter,
) {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const now = Date.now();
  const matching = rules.filter((rule) => {
    if (!terms.length) return true;
    const target =
      "domain" in rule
        ? [
            rule.domain,
            formatEndpoint(rule.backend_ip, rule.backend_port),
            rule.tls,
          ]
        : [formatEndpoint(rule.target_ip, rule.target_port)];
    const text = [
      rule.remark,
      rule.protocol,
      formatEndpoint(rule.listen_addr, rule.listen_port),
      ...target,
    ]
      .join(" ")
      .toLowerCase();
    return terms.every((term) => text.includes(term));
  });
  const enabled = matching.filter((rule) => rule.enabled).length;
  const issues = new Map<string, Issue>();
  for (const rule of matching) {
    const issue = ruleIssue(rule, now);
    if (issue) issues.set(rule.id, issue);
  }
  const counts = {
    all: matching.length,
    enabled,
    disabled: matching.length - enabled,
    issue: issues.size,
  };
  const visible = matching.filter(
    (rule) =>
      filter === "all" ||
      (filter === "issue"
        ? issues.has(rule.id)
        : rule.enabled === (filter === "enabled")),
  );
  return { visible, counts, issues };
}

export function repairKind(service: ServiceSummary) {
  const issue = serviceIssue(service);
  if (!issue) return null;
  if (service.page === "forward" && issue.label.includes("冲突")) return "port";
  if (
    service.page === "proxy" &&
    service.renewal_failed !== undefined &&
    /签发|到期|证书/.test(issue.label)
  )
    return "cert";
  if (
    service.page === "proxy" &&
    service.certificate_expires_at &&
    /签发|到期/.test(issue.label)
  )
    return "cert";
  return null;
}

export function issueDescription(service: ServiceSummary) {
  const kind = repairKind(service);
  if (kind === "port")
    return [service.protocol, "端口", service.listen_port, "已被占用"]
      .filter(Boolean)
      .join(" ");
  if (
    kind === "cert" &&
    !service.renewal_failed &&
    service.certificate_expires_at
  ) {
    const hint = certificateHint(service.certificate_expires_at);
    if (hint && hint.tone !== "neutral") return "证书" + expiryText(hint.label);
  }
  return serviceIssue(service)?.label || service.detail;
}

export function serviceAction(service: ServiceSummary) {
  const kind = repairKind(service);
  if (kind === "cert") return "续签证书";
  if (kind === "port") return "更改端口";
  if (service.page === "devices") return "查看绑定";
  if (service.page === "webdav") return "查看服务";
  return "编辑规则";
}

export function expiryText(label: string) {
  return label.replace(/^预计剩 (\d+) 天$/, "预计 $1 天后到期");
}
