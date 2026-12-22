import type { CloseEditor } from "./ServiceActions";
import ConfirmAction from "./ConfirmAction";
import { ruleActionResult, type RuleAction } from "../utils/ruleActions";
import { useEffect, useState } from "react";
import RuleList from "./RuleList";
import { Info } from "lucide-react";
import EditorDrawer from "./EditorDrawer";
import FieldSelect from "./FieldSelect";
import { formatEndpoint } from "../utils/presentation";
import { invokeCommand } from "../lib/tauri";
import type { ForwardRule } from "../types";

interface ForwardRuleForm extends Omit<
  ForwardRule,
  "listen_port" | "target_port"
> {
  listen_port: string;
  target_port: string;
}

const protocolOptions = ["TCP", "UDP", "TCP+UDP"].map((value) => ({
  value,
  label: value,
}));
const modeOptions = [{ value: "relay", label: "普通转发" }];

function normalizeProtocol(protocol: string): ForwardRule["protocol"] {
  const normalized = protocol.trim().toUpperCase().replace("＋", "+");
  if (normalized === "UDP") return "UDP";
  if (normalized === "TCP+UDP" || normalized === "UDP+TCP") return "TCP+UDP";
  return "TCP";
}

function normalizeRule(rule: ForwardRule): ForwardRule {
  return {
    ...rule,
    protocol: normalizeProtocol(rule.protocol),
    listen_addr: rule.listen_addr || "::",
    mode: rule.mode || "relay",
    status: rule.status || (rule.enabled ? "等待启动" : "已禁用"),
  };
}

function toForm(rule: ForwardRule): ForwardRuleForm {
  return {
    ...normalizeRule(rule),
    listen_port: String(rule.listen_port || ""),
    target_port: String(rule.target_port || ""),
  };
}

function createEmptyRule(): ForwardRuleForm {
  return {
    id: "",
    enabled: true,
    protocol: "TCP",
    listen_addr: "::",
    listen_port: "",
    target_ip: "",
    target_port: "",
    mode: "relay",
    remark: "",
    status: "正常",
  };
}

function parsePort(value: string): number | null {
  const port = Number(value.trim());
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return port;
}

export default function ForwardRulesPanel({
  initialRuleId,
  onDismiss,
  create = false,
  edit = false,
}: {
  initialRuleId?: string;
  onDismiss?: CloseEditor;
  create?: boolean;
  edit?: boolean;
}) {
  const [removing, setRemoving] = useState(false);
  const [rules, setRulesState] = useState<ForwardRule[]>([]);
  const [editorForm, setEditorForm] =
    useState<ForwardRuleForm>(createEmptyRule);
  const [statusMessage, setStatusMessage] = useState("");
  const [messageType, setMessageType] = useState<"info" | "success" | "error">(
    "info",
  );
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [mutating, setMutating] = useState(false);
  const [editorOpen, setEditorOpen] = useState(false);
  async function loadRules() {
    setLoading(true);
    try {
      const data = await invokeCommand<ForwardRule[]>("list_forward_rules");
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
      setStatusMessage(`读取转发规则失败：${String(error)}`);
      setMessageType("error");
    } finally {
      setLoading(false);
    }
  }

  function notifyDataChanged() {
    window.dispatchEvent(new CustomEvent("homenet:logs-refresh"));
    window.dispatchEvent(new CustomEvent("homenet:refresh-status"));
  }

  function buildRulePayload(): ForwardRule | null {
    const listenPort = parsePort(editorForm.listen_port);
    const targetPort = parsePort(editorForm.target_port);

    if (!editorForm.target_ip.trim()) {
      setStatusMessage("请填写目标地址");
      setMessageType("error");
      return null;
    }
    if (listenPort === null || targetPort === null) {
      setStatusMessage("端口需为 1-65535 的数字");
      setMessageType("error");
      return null;
    }

    return {
      id: editorForm.id,
      enabled: editorForm.enabled,
      protocol: normalizeProtocol(editorForm.protocol),
      listen_addr: editorForm.listen_addr.trim() || "::",
      listen_port: listenPort,
      target_ip: editorForm.target_ip.trim(),
      target_port: targetPort,
      mode: editorForm.mode.trim() || "relay",
      remark: editorForm.remark.trim(),
      status: editorForm.status || "正常",
    };
  }

  function applySavedRule(rule: ForwardRule) {
    const saved = normalizeRule(rule);
    const next = rules.slice();
    const index = next.findIndex((item) => item.id === saved.id);
    if (index >= 0) next[index] = saved;
    else next.push(saved);
    setRulesState(next);
  }

  async function saveRule() {
    const payload = buildRulePayload();
    if (!payload) return;

    setSaving(true);
    try {
      const saved = await invokeCommand<ForwardRule>("save_forward_rule", {
        rule: payload,
      });
      applySavedRule(saved);
      const issue = saved.enabled && saved.status !== "正常";
      setStatusMessage(
        issue ? `规则已保存，${saved.status || "等待启动"}` : "转发规则已保存",
      );
      setMessageType(issue ? "error" : "success");
      setEditorOpen(false);
      onDismiss?.(issue ? "规则已保存，" + saved.status : "规则已保存");
      notifyDataChanged();
    } catch (error) {
      setStatusMessage(`保存转发规则失败：${String(error)}`);
      setMessageType("error");
    } finally {
      setSaving(false);
      window.setTimeout(() => setStatusMessage(""), 4200);
    }
  }

  function startEdit(rule?: ForwardRule) {
    setEditorForm(rule ? toForm(rule) : createEmptyRule());
    setStatusMessage("");
    setEditorOpen(true);
  }

  async function mutateRules(action: RuleAction, ids: string[]) {
    if (!ids.length || mutating) return;
    setMutating(true);
    try {
      const updated = await invokeCommand<ForwardRule[]>(
        "mutate_forward_rules",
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
      setStatusMessage(`更新转发规则失败：${String(error)}`);
      setMessageType("error");
    } finally {
      setMutating(false);
      window.setTimeout(() => setStatusMessage(""), 4200);
    }
  }

  function updateEditor<K extends keyof ForwardRuleForm>(
    key: K,
    value: ForwardRuleForm[K],
  ) {
    setEditorForm((current) => ({ ...current, [key]: value }));
  }

  useEffect(() => {
    if (!onDismiss || edit) void loadRules();
    const reload = () => {
      if (!onDismiss) void loadRules();
    };
    window.addEventListener("homenet:rules-changed", reload);
    if (create) setEditorOpen(true);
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

  return (
    <>
      {!onDismiss && (
        <RuleList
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
          title={editorForm.id ? "编辑转发规则" : "新建转发规则"}
          onClose={() => {
            setEditorOpen(false);
            onDismiss?.();
          }}
          busy={saving}
          footer={
            <>
              {editorForm.id && (
                <button
                  type="button"
                  className="text-button danger-text"
                  disabled={saving || mutating}
                  onClick={() => setRemoving(true)}
                >
                  删除规则
                </button>
              )}
              <button
                className="btn btn-secondary"
                disabled={saving}
                onClick={() => {
                  setEditorOpen(false);
                  onDismiss?.();
                }}
              >
                取消
              </button>
              <button
                className="btn btn-primary"
                disabled={saving}
                onClick={saveRule}
              >
                {saving
                  ? "正在保存"
                  : editorForm.id || !editorForm.enabled
                    ? "保存"
                    : "创建并启用"}
              </button>
            </>
          }
        >
          {statusMessage ? (
            <p className={`status-message msg-${messageType}`} role="status">
              {statusMessage}
            </p>
          ) : null}
          <div className="forward-editor-grid">
            <label className="field-label wide-field">
              <span>规则名称</span>
              <input
                data-focus
                value={editorForm.remark}
                placeholder="例如 NAS 管理"
                onChange={(event) => updateEditor("remark", event.target.value)}
              />
            </label>

            <FieldSelect
              label="协议"
              value={editorForm.protocol}
              options={protocolOptions}
              disabled={saving}
              onChange={(value) => updateEditor("protocol", value)}
            />

            <label className="field-label">
              <span>监听端口</span>
              <input
                value={editorForm.listen_port}
                inputMode="numeric"
                onChange={(event) =>
                  updateEditor("listen_port", event.target.value.trim())
                }
              />
            </label>

            <label className="field-label">
              <span>目标地址</span>
              <input
                value={editorForm.target_ip}
                onChange={(event) =>
                  updateEditor("target_ip", event.target.value)
                }
              />
            </label>
            <label className="field-label">
              <span>目标端口</span>
              <input
                value={editorForm.target_port}
                inputMode="numeric"
                onChange={(event) =>
                  updateEditor("target_port", event.target.value.trim())
                }
              />
            </label>
            <details className="advanced wide-field">
              <summary>高级设置</summary>
              <div className="form-grid">
                <label className="field-label">
                  <span>监听地址</span>
                  <input
                    value={editorForm.listen_addr}
                    onChange={(event) =>
                      updateEditor("listen_addr", event.target.value)
                    }
                  />
                  <small className="field-hint">
                    默认 ::，监听本机全部地址
                  </small>
                </label>
                <FieldSelect
                  label="转发模式"
                  value={editorForm.mode}
                  options={modeOptions}
                  disabled={saving}
                  onChange={(value) => updateEditor("mode", value)}
                />
                <div className="binding-preview wide-field">
                  <span className="text-muted">连接路径预览</span>
                  <p className="mono">
                    {formatEndpoint(
                      editorForm.listen_addr || "::",
                      editorForm.listen_port || "--",
                    )}
                  </p>
                  <p className="mono">
                    <span className="route-arrow">↳</span>
                    {formatEndpoint(
                      editorForm.target_ip || "目标 IP",
                      editorForm.target_port || "--",
                    )}
                  </p>
                </div>
                <label className="setting-toggle wide-field">
                  <span>启用此规则</span>
                  <input
                    type="checkbox"
                    checked={editorForm.enabled}
                    onChange={(event) =>
                      updateEditor("enabled", event.target.checked)
                    }
                  />
                </label>
              </div>
              <p className="form-note">
                <Info size={15} />
                保存后立即监听。公网访问还需确保路由器和防火墙允许对应端口。
              </p>
            </details>
          </div>
        </EditorDrawer>
      ) : null}
      {removing && (
        <ConfirmAction
          title="删除规则？"
          detail={
            "将停止并删除「" +
            (editorForm.remark ||
              editorForm.protocol + " " + editorForm.listen_port) +
            "」。"
          }
          action="删除规则"
          onCancel={() => setRemoving(false)}
          onConfirm={() => {
            setRemoving(false);
            void mutateRules("delete", [editorForm.id]);
          }}
        />
      )}
    </>
  );
}
