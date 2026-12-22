import {
  CertificateProgress,
  useCertificateProgress,
} from "./CertificateProgress";
import { certificateHint, expiryText } from "../utils/serviceHealth";
import type { CloseEditor } from "./ServiceActions";
import ConfirmAction from "./ConfirmAction";
import CloudAccountField from "./CloudAccountField";
import { ruleActionResult, type RuleAction } from "../utils/ruleActions";
import { useEffect, useState } from "react";
import RuleList from "./RuleList";
import EditorDrawer from "./EditorDrawer";
import { invokeCommand } from "../lib/tauri";
import type { DdnsConfig, ReverseProxyRule } from "../types";

interface ReverseProxyForm extends Omit<
  ReverseProxyRule,
  "listen_port" | "backend_port"
> {
  listen_port: string;
  backend_port: string;
}

function normalizeProtocol(protocol: string): "HTTP" | "HTTPS" {
  return protocol.trim().toUpperCase() === "HTTPS" ? "HTTPS" : "HTTP";
}

function normalizeRule(rule: ReverseProxyRule): ReverseProxyRule {
  const protocol = normalizeProtocol(rule.protocol);
  return {
    ...rule,
    protocol,
    listen_addr: rule.listen_addr || "::",
    listen_port: Number(rule.listen_port) || (protocol === "HTTPS" ? 443 : 80),
    backend_port:
      Number(rule.backend_port) || (protocol === "HTTPS" ? 443 : 80),
    tls: rule.tls || (protocol === "HTTPS" ? "passthrough" : "off"),
    certificate: rule.certificate || (protocol === "HTTPS" ? "backend" : ""),
    acme_email: rule.acme_email || "",
    acme_dns_provider: rule.acme_dns_provider || "aliyun",
    cloud_account_id: rule.cloud_account_id || "",
    acme_dns_domain: rule.acme_dns_domain || "",
    acme_directory_url:
      rule.acme_directory_url ||
      "https://acme-v02.api.letsencrypt.org/directory",
    certificate_path: rule.certificate_path || "",
    private_key_path: rule.private_key_path || "",
    certificate_expires_at: rule.certificate_expires_at || "",
    certificate_last_issued_at: rule.certificate_last_issued_at || "",
    certificate_last_error: rule.certificate_last_error || "",
    status: rule.status || (rule.enabled ? "等待启动" : "已禁用"),
  };
}

function toForm(rule: ReverseProxyRule): ReverseProxyForm {
  const normalized = normalizeRule(rule);
  return {
    ...normalized,
    listen_port: String(normalized.listen_port || ""),
    backend_port: String(normalized.backend_port || ""),
  };
}

function cleanDomainPart(value: string): string {
  return value.trim().replace(/^\.+|\.+$/g, "");
}

function ddnsHostFromConfig(config: DdnsConfig): string {
  const domain = cleanDomainPart(config.domain);
  const subDomain = cleanDomainPart(config.sub_domain);
  if (!domain) return "";
  return subDomain ? `${subDomain}.${domain}` : domain;
}

function createEmptyRule(
  defaultDomain = "",
  defaultDnsDomain = "",
): ReverseProxyForm {
  return {
    id: "",
    enabled: true,
    protocol: "HTTPS",
    domain: defaultDomain,
    listen_addr: "::",
    listen_port: "443",
    backend_ip: "",
    backend_port: "80",
    tls: "auto",
    certificate: "",
    acme_email: "",
    acme_dns_provider: "aliyun",
    cloud_account_id: "",
    acme_dns_domain: defaultDnsDomain,
    acme_directory_url: "https://acme-v02.api.letsencrypt.org/directory",
    certificate_path: "",
    private_key_path: "",
    certificate_expires_at: "",
    certificate_last_issued_at: "",
    certificate_last_error: "",
    remark: "",
    status: "正常",
  };
}

function parsePort(value: string): number | null {
  const port = Number(value.trim());
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return port;
}

export default function ReverseProxyPanel({
  initialRuleId,
  onDismiss,
  create = false,
  edit = false,
  accountId,
}: {
  initialRuleId?: string;
  onDismiss?: CloseEditor;
  create?: boolean;
  edit?: boolean;
  accountId?: string;
}) {
  const [removing, setRemoving] = useState(false);
  const [rules, setRulesState] = useState<ReverseProxyRule[]>([]);
  const [editor, setEditor] = useState<ReverseProxyForm>(createEmptyRule);
  const [ddnsHost, setDdnsHost] = useState("");
  const [ddnsBaseDomain, setDdnsBaseDomain] = useState("");
  const [statusMessage, setStatusMessage] = useState("");
  const [messageType, setMessageType] = useState<"info" | "success" | "error">(
    "info",
  );
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const progress = useCertificateProgress();
  const [issuingCertificate, setIssuingCertificate] = useState(false);
  const [mutating, setMutating] = useState(false);
  const [editorOpen, setEditorOpen] = useState(false);

  const editorTitle = editor.id ? "编辑反向代理规则" : "新建反向代理规则";
  async function loadRules() {
    setLoading(true);
    try {
      const data = await invokeCommand<ReverseProxyRule[]>(
        "list_reverse_proxy_rules",
      );
      setRulesState(data.map(normalizeRule));
      if (
        edit &&
        initialRuleId &&
        !data.some((item) => item.id === initialRuleId)
      )
        onDismiss?.("规则已被移除");
      setStatusMessage("");
    } catch (error) {
      if (edit) onDismiss?.("读取规则失败：" + String(error));
      setRulesState([]);
      setEditor(createEmptyRule(ddnsHost, ddnsBaseDomain));
      setStatusMessage(`读取反向代理规则失败：${String(error)}`);
      setMessageType("error");
    } finally {
      setLoading(false);
    }
  }

  async function loadDdnsHost() {
    try {
      const config = await invokeCommand<DdnsConfig>("get_ddns_config");
      const host = ddnsHostFromConfig(config);
      const baseDomain = cleanDomainPart(config.domain);
      setDdnsHost(host);
      setDdnsBaseDomain(baseDomain);
      if (!host && !baseDomain) return;

      setEditor((current) => {
        if (current.id || current.domain.trim()) return current;
        return {
          ...current,
          domain: host,
          acme_dns_domain: current.acme_dns_domain || baseDomain,
        };
      });
    } catch {
      setDdnsHost("");
      setDdnsBaseDomain("");
    }
  }

  function notifyDataChanged() {
    window.dispatchEvent(new CustomEvent("homenet:logs-refresh"));
    window.dispatchEvent(new CustomEvent("homenet:refresh-status"));
  }

  function buildPayload(): ReverseProxyRule | null {
    const listenPort = parsePort(editor.listen_port);
    const backendPort = parsePort(editor.backend_port);
    const matchedDomain = editor.domain.trim() || ddnsHost;
    if (!matchedDomain) {
      setStatusMessage("请填写匹配域名");
      setMessageType("error");
      return null;
    }
    if (!editor.backend_ip.trim()) {
      setStatusMessage("请填写后端地址");
      setMessageType("error");
      return null;
    }
    if (listenPort === null || backendPort === null) {
      setStatusMessage("端口需为 1-65535 的数字");
      setMessageType("error");
      return null;
    }

    if (
      editor.tls === "auto" &&
      (!editor.acme_email.trim() ||
        !(editor.acme_dns_domain.trim() || ddnsBaseDomain))
    ) {
      setStatusMessage("请填写 ACME 邮箱和 DNS 主域名");
      setMessageType("error");
      const advanced = document.querySelector<HTMLDetailsElement>(
        ".proxy-extra details",
      );
      if (advanced) advanced.open = true;
      return null;
    }
    if (editor.tls === "auto" && !editor.cloud_account_id) {
      setStatusMessage("请选择阿里云账号");
      setMessageType("error");
      return null;
    }
    const protocol = normalizeProtocol(editor.protocol);
    return {
      id: editor.id,
      enabled: editor.enabled,
      protocol,
      domain: matchedDomain,
      listen_addr: editor.listen_addr.trim() || "::",
      listen_port: listenPort,
      backend_ip: editor.backend_ip.trim(),
      backend_port: backendPort,
      tls: editor.tls || (protocol === "HTTPS" ? "passthrough" : "off"),
      certificate: editor.certificate.trim(),
      acme_email: editor.acme_email.trim(),
      acme_dns_provider: editor.acme_dns_provider.trim() || "aliyun",
      cloud_account_id: editor.cloud_account_id,
      acme_dns_domain: editor.acme_dns_domain.trim() || ddnsBaseDomain,
      acme_directory_url:
        editor.acme_directory_url.trim() ||
        "https://acme-v02.api.letsencrypt.org/directory",
      certificate_path: editor.certificate_path.trim(),
      private_key_path: editor.private_key_path.trim(),
      certificate_expires_at: editor.certificate_expires_at,
      certificate_last_issued_at: editor.certificate_last_issued_at,
      certificate_last_error: editor.certificate_last_error,
      remark: editor.remark.trim(),
      status: editor.status || "正常",
    };
  }

  function applySavedRule(rule: ReverseProxyRule) {
    const saved = normalizeRule(rule);
    const next = rules.slice();
    const index = next.findIndex((item) => item.id === saved.id);
    if (index >= 0) next[index] = saved;
    else next.push(saved);
    setRulesState(next);
    setEditor(toForm(saved));
  }

  async function saveRule() {
    const payload = buildPayload();
    if (!payload) return;

    setSaving(true);
    try {
      const saved = await invokeCommand<ReverseProxyRule>(
        "save_reverse_proxy_rule",
        { rule: payload },
      );
      applySavedRule(saved);
      const issue = saved.enabled && saved.status !== "正常";
      setStatusMessage(
        issue
          ? `规则已保存，${saved.status || "等待启动"}`
          : "反向代理规则已保存",
      );
      setMessageType(issue ? "error" : "success");
      setEditorOpen(false);
      onDismiss?.(issue ? "规则已保存，" + saved.status : "规则已保存");
      notifyDataChanged();
    } catch (error) {
      setStatusMessage(`保存反向代理规则失败：${String(error)}`);
      setMessageType("error");
    } finally {
      setSaving(false);
      window.setTimeout(() => setStatusMessage(""), 4200);
    }
  }

  async function issueCertificate() {
    let payload = buildPayload();
    if (!payload) return;
    if (payload.tls !== "auto") {
      setStatusMessage("请选择 TLS 自动证书后再申请");
      setMessageType("error");
      return;
    }

    setIssuingCertificate(true);
    try {
      payload = await invokeCommand<ReverseProxyRule>(
        "save_reverse_proxy_rule",
        { rule: payload },
      );
      applySavedRule(payload);
      notifyDataChanged();
      const issued = await invokeCommand<ReverseProxyRule>(
        "issue_reverse_proxy_certificate",
        {
          ruleId: payload.id,
          progress: progress.channel(),
        },
      );
      applySavedRule(issued);
      const issue = issued.enabled && issued.status !== "正常";
      setStatusMessage(
        issue ? `证书已签发，监听状态为${issued.status}` : "证书已签发",
      );
      setMessageType(issue ? "error" : "success");
      notifyDataChanged();
    } catch (error) {
      setStatusMessage(`自动证书申请失败：${String(error)}`);
      setMessageType("error");
    } finally {
      if (onDismiss) window.dispatchEvent(new Event("homenet:rules-changed"));
      setIssuingCertificate(false);
      window.setTimeout(() => setStatusMessage(""), 5200);
    }
  }

  function startEdit(rule?: ReverseProxyRule) {
    setStatusMessage("");
    setEditor(rule ? toForm(rule) : createEmptyRule(ddnsHost, ddnsBaseDomain));
    setEditorOpen(true);
  }

  function cancelEdit() {
    onDismiss?.();
    setEditorOpen(false);
    setStatusMessage("");
  }

  async function mutateRules(action: RuleAction, ids: string[]) {
    if (!ids.length || mutating) return;
    setMutating(true);
    try {
      const updated = await invokeCommand<ReverseProxyRule[]>(
        "mutate_reverse_proxy_rules",
        {
          ruleIds: ids,
          action,
        },
      );
      setRulesState(updated.map(normalizeRule));
      if (action === "delete") {
        setEditorOpen(false);
        onDismiss?.("规则已删除");
      }
      const result = ruleActionResult(updated, ids, action);
      setStatusMessage(result.message);
      setMessageType(result.type);
      notifyDataChanged();
    } catch (error) {
      await loadRules();
      setStatusMessage(`更新反代规则失败：${String(error)}`);
      setMessageType("error");
    } finally {
      setMutating(false);
      window.setTimeout(() => setStatusMessage(""), 4200);
    }
  }

  function updateEditor<K extends keyof ReverseProxyForm>(
    key: K,
    value: ReverseProxyForm[K],
  ) {
    setEditor((current) => ({ ...current, [key]: value }));
  }

  useEffect(() => {
    if (!onDismiss || edit) void loadRules();
    const reload = () => {
      if (!onDismiss) void loadRules();
    };
    window.addEventListener("homenet:rules-changed", reload);
    void loadDdnsHost();
    if (create) {
      if (accountId)
        setEditor({ ...createEmptyRule(), cloud_account_id: accountId });
      setEditorOpen(true);
    }
    return () => window.removeEventListener("homenet:rules-changed", reload);
  }, []);
  const [pendingEdit, setPendingEdit] = useState(
    edit ? initialRuleId : undefined,
  );
  useEffect(() => {
    const found = rules.find((r) => r.id === pendingEdit);
    if (found) {
      setPendingEdit(undefined);
      startEdit(found);
    }
  }, [rules, pendingEdit]);

  const hasSavedCertificateSettings =
    rules.some(
      (r) =>
        r.id === editor.id &&
        r.tls === "auto" &&
        !!r.acme_email &&
        !!r.acme_dns_domain,
    ) && !editor.certificate_last_error;
  const certificateFields = (
    <>
      <label className="field-label">
        <span>ACME 邮箱</span>
        <div className="field-control">
          <input
            value={editor.acme_email}
            type="email"
            onChange={(event) => updateEditor("acme_email", event.target.value)}
          />
        </div>
      </label>
      <label className="field-label">
        <span>DNS 主域名</span>
        <div className="field-control">
          <input
            value={editor.acme_dns_domain}
            placeholder="example.com"
            onChange={(event) =>
              updateEditor("acme_dns_domain", event.target.value)
            }
          />
        </div>
      </label>
    </>
  );
  return (
    <>
      {!onDismiss && (
        <RuleList
          proxy
          initialRuleId={initialRuleId}
          rules={rules}
          loading={loading}
          busy={mutating}
          onRefresh={loadRules}
          onEdit={startEdit}
          onMutate={mutateRules}
          message={editorOpen ? "" : statusMessage}
          messageType={messageType}
        />
      )}
      {editorOpen ? (
        <EditorDrawer
          compact
          title={editorTitle}
          onClose={cancelEdit}
          busy={saving || issuingCertificate}
          footer={
            <>
              {editor.id && (
                <button
                  type="button"
                  className="text-button danger-text"
                  disabled={saving || mutating || issuingCertificate}
                  onClick={() => setRemoving(true)}
                >
                  删除规则
                </button>
              )}
              <button
                className="btn btn-secondary"
                type="button"
                disabled={saving || issuingCertificate}
                onClick={cancelEdit}
              >
                取消
              </button>
              <button
                className="btn btn-primary"
                type="button"
                disabled={saving || issuingCertificate}
                onClick={saveRule}
              >
                {saving
                  ? "正在保存"
                  : editor.id || !editor.enabled
                    ? "保存"
                    : "创建并启用"}
              </button>{" "}
            </>
          }
        >
          {statusMessage ? (
            <p className={`status-message msg-${messageType}`} role="status">
              {statusMessage}
            </p>
          ) : null}
          {issuingCertificate && <CertificateProgress stage={progress.stage} />}
          <div className="proxy-editor-grid">
            <label className="field-label wide-field">
              <span>规则名称</span>
              <div className="field-control">
                <input
                  data-focus
                  value={editor.remark}
                  onChange={(event) =>
                    updateEditor("remark", event.target.value)
                  }
                />
              </div>
            </label>
            <label className="field-label wide-field">
              <span>域名</span>
              <div className="field-control">
                <div
                  className={`domain-match-control ${ddnsHost ? "" : "domain-match-control-single"}`.trim()}
                >
                  <input
                    value={editor.domain}
                    placeholder={ddnsHost || "home.example.com"}
                    onChange={(event) =>
                      updateEditor("domain", event.target.value)
                    }
                  />
                  {ddnsHost ? (
                    <button
                      className="domain-fill-button"
                      title={"使用本机 DDNS 域名 " + ddnsHost}
                      type="button"
                      onClick={() => updateEditor("domain", ddnsHost)}
                    >
                      DDNS
                    </button>
                  ) : null}
                </div>
              </div>
            </label>
            <label className="field-label">
              <span>协议</span>
              <div className="field-control">
                <select
                  value={editor.protocol}
                  onChange={(event) => {
                    const protocol = event.target.value;
                    setEditor((current) => ({
                      ...current,
                      protocol,
                      tls:
                        protocol === "HTTP"
                          ? "off"
                          : current.tls === "off"
                            ? "passthrough"
                            : current.tls,
                      listen_port:
                        !current.id &&
                        current.listen_port ===
                          (protocol === "HTTP" ? "443" : "80")
                          ? protocol === "HTTP"
                            ? "80"
                            : "443"
                          : current.listen_port,
                    }));
                  }}
                >
                  <option>HTTP</option>
                  <option>HTTPS</option>
                </select>
              </div>
            </label>
            <label className="field-label">
              <span>监听端口</span>
              <div className="field-control">
                <input
                  value={editor.listen_port}
                  type="text"
                  inputMode="numeric"
                  onChange={(event) =>
                    updateEditor("listen_port", event.target.value.trim())
                  }
                />
              </div>
            </label>
            <label className="field-label">
              <span>目标地址</span>
              <div className="field-control">
                <input
                  placeholder="内网 IP 或主机名"
                  value={editor.backend_ip}
                  onChange={(event) =>
                    updateEditor("backend_ip", event.target.value)
                  }
                />
              </div>
            </label>
            <label className="field-label">
              <span>目标端口</span>
              <div className="field-control">
                <input
                  value={editor.backend_port}
                  type="text"
                  inputMode="numeric"
                  onChange={(event) =>
                    updateEditor("backend_port", event.target.value.trim())
                  }
                />
              </div>
            </label>
            {editor.protocol === "HTTPS" && (
              <div className="tls-line wide-field">
                <label className="field-label">
                  <span>TLS</span>
                  <div className="field-control">
                    <select
                      value={editor.tls}
                      onChange={(event) =>
                        updateEditor("tls", event.target.value)
                      }
                    >
                      <option value="off">关闭</option>
                      <option value="passthrough">HTTPS 透传</option>
                      <option value="auto">自动证书</option>
                      <option value="manual">手动证书</option>
                    </select>
                  </div>
                </label>
                <span className="subtle">
                  {editor.tls === "auto" &&
                    expiryText(
                      certificateHint(editor.certificate_expires_at)?.label ||
                        "尚未签发",
                    )}
                </span>
              </div>
            )}
            {editor.tls === "auto" && (
              <>
                <CloudAccountField
                  value={editor.cloud_account_id}
                  selectDefault={!editor.id || !editor.cloud_account_id}
                  onChange={(id) => updateEditor("cloud_account_id", id)}
                  disabled={saving || issuingCertificate}
                />
                {!hasSavedCertificateSettings && certificateFields}
                {editor.certificate_last_error && (
                  <p className="action-error wide-field">
                    {editor.certificate_last_error}
                  </p>
                )}
              </>
            )}
            {editor.tls === "manual" ? (
              <>
                <label className="field-label">
                  <span>证书文件</span>
                  <div className="field-control">
                    <input
                      value={editor.certificate_path}
                      placeholder="fullchain.pem"
                      onChange={(event) =>
                        updateEditor("certificate_path", event.target.value)
                      }
                    />
                    <small className="field-hint">
                      填写 PEM 证书链文件路径。
                    </small>
                  </div>
                </label>
                <label className="field-label">
                  <span>私钥文件</span>
                  <div className="field-control">
                    <input
                      value={editor.private_key_path}
                      placeholder="private-key.pem"
                      onChange={(event) =>
                        updateEditor("private_key_path", event.target.value)
                      }
                    />
                    <small className="field-hint">
                      填写与证书匹配的私钥文件路径。
                    </small>
                  </div>
                </label>
              </>
            ) : null}
            <div className="wide-field proxy-extra">
              <details className="advanced">
                <summary>高级设置</summary>
                <div className="proxy-editor-grid">
                  {editor.tls === "auto" &&
                    hasSavedCertificateSettings &&
                    certificateFields}
                  <label className="field-label">
                    <span>监听地址</span>
                    <div className="field-control">
                      <input
                        title="默认 :: 监听本机全部地址"
                        value={editor.listen_addr}
                        onChange={(event) =>
                          updateEditor("listen_addr", event.target.value)
                        }
                      />
                    </div>
                  </label>
                  {editor.tls === "auto" && editor.certificate_expires_at && (
                    <label className="field-label">
                      <span>预计到期时间</span>
                      <div className="field-control">
                        <input
                          value={
                            editor.certificate_expires_at
                              ? new Date(
                                  editor.certificate_expires_at,
                                ).toLocaleString("zh-CN", { hour12: false })
                              : "未申请"
                          }
                          readOnly
                        />
                      </div>
                    </label>
                  )}
                  <label className="field-label wide-field">
                    <span>证书配置</span>
                    <div className="field-control">
                      <input
                        value={editor.certificate}
                        placeholder="可留空"
                        onChange={(event) =>
                          updateEditor("certificate", event.target.value)
                        }
                      />
                      <small className="field-hint">
                        HTTPS 透传可留空；终止 TLS 时填写证书说明或路径。
                      </small>
                    </div>
                  </label>
                  {editor.tls === "auto" && (
                    <>
                      <label className="field-label">
                        <span>DNS 服务商</span>
                        <div className="field-control">
                          <select
                            value={editor.acme_dns_provider}
                            onChange={(event) =>
                              updateEditor(
                                "acme_dns_provider",
                                event.target.value,
                              )
                            }
                          >
                            <option value="aliyun">阿里云</option>
                          </select>
                          <small className="field-hint">
                            当前支持阿里云 DNS 验证。
                          </small>
                        </div>
                      </label>
                      <label className="field-label wide-field">
                        <span>ACME 地址</span>
                        <div className="field-control">
                          <input
                            value={editor.acme_directory_url}
                            onChange={(event) =>
                              updateEditor(
                                "acme_directory_url",
                                event.target.value,
                              )
                            }
                          />
                          <small className="field-hint">
                            默认使用 Let's Encrypt 正式环境。
                          </small>
                        </div>
                      </label>
                    </>
                  )}
                </div>
                <label className="setting-toggle">
                  <span>启用此代理</span>
                  <input
                    type="checkbox"
                    checked={editor.enabled}
                    onChange={(event) =>
                      updateEditor("enabled", event.target.checked)
                    }
                  />
                </label>
              </details>
              {editor.tls === "auto" && (
                <div className="issue-now">
                  <button
                    className="btn btn-secondary"
                    type="button"
                    disabled={
                      saving || issuingCertificate || editor.tls !== "auto"
                    }
                    onClick={issueCertificate}
                  >
                    申请或续签
                  </button>
                </div>
              )}
            </div>
          </div>
        </EditorDrawer>
      ) : null}
      {removing && (
        <ConfirmAction
          title="删除规则？"
          detail={"将停止并删除「" + (editor.remark || editor.domain) + "」。"}
          action="删除规则"
          onCancel={() => setRemoving(false)}
          onConfirm={() => {
            setRemoving(false);
            void mutateRules("delete", [editor.id]);
          }}
        />
      )}
    </>
  );
}
