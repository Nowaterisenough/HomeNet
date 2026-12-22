import { useEffect, useRef, useState } from "react";
import { CircleAlert, LoaderCircle, ShieldCheck } from "lucide-react";
import type {
  CloudAccount,
  ForwardRule,
  ReverseProxyRule,
  ServiceSummary,
} from "../types";
import { invokeCommand } from "../lib/tauri";
import { formatEndpoint } from "../utils/presentation";
import {
  CertificateProgress,
  useCertificateProgress,
} from "./CertificateProgress";
import { certificateHint, expiryText } from "../utils/serviceHealth";
import ActionDialog from "./ActionDialog";

export default function IssueDialog({
  service,
  onClose,
  onEdit,
  onComplete,
  onChange,
}: {
  service: ServiceSummary;
  onClose: () => void;
  onEdit: () => void;
  onComplete: (message: string) => void;
  onChange: () => void;
}) {
  const portIssue = service.page === "forward";
  const id = service.id.replace(/^(forward|proxy):/, "");
  const [rule, setRule] = useState<ForwardRule>();
  const [next, setNext] = useState("");
  const [check, setCheck] = useState<{ value: string; error: string }>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const progress = useCertificateProgress();
  const [suggested, setSuggested] = useState("");
  const portInput = useRef<HTMLInputElement>(null);
  const [account, setAccount] = useState(service.cloud_account_name);
  useEffect(() => {
    if (rule) {
      portInput.current?.focus();
      portInput.current?.select();
    }
  }, [rule]);
  useEffect(() => {
    let active = true;
    if (!portIssue) {
      if (!account)
        void invokeCommand<CloudAccount[]>("list_cloud_accounts")
          .then((accounts) => {
            if (active)
              setAccount(
                accounts.find((a) =>
                  a.links.some((l) => l.kind === "proxy" && l.id === id),
                )?.name,
              );
          })
          .catch(() => {});
      return () => {
        active = false;
      };
    }
    invokeCommand<ForwardRule[]>("list_forward_rules")
      .then(async (rules) => {
        const r = rules.find((r) => r.id === id);
        if (!r || !r.enabled || !r.status.includes("冲突")) {
          setError("规则状态已变化，请刷新总览");
          return;
        }
        // Check the actual listener, not just the saved list. Bound the work on busy hosts.
        let candidate = r.listen_port;
        const direction = candidate > 65519 ? -1 : 1;
        let failure = "";
        for (let n = 0; n < 16 && active; n++) {
          candidate += direction;
          try {
            await invokeCommand("check_forward_port", {
              ruleId: id,
              port: candidate,
            });
            failure = "";
            break;
          } catch (err) {
            failure = String(err);
            if (!failure.includes("已被占用")) break;
          }
        }
        if (!active) return;
        const value = String(candidate);
        setCheck({ value, error: failure });
        setSuggested(failure ? "" : value);
        setNext(value);
        setRule(r);
      })
      .catch((e) => setError(String(e)));
    return () => {
      active = false;
    };
  }, [id, portIssue, account]);
  useEffect(() => {
    if (!rule || check?.value === next) return;
    let active = true;
    const done = (error: string) => {
      if (active) setCheck({ value: next, error });
    };
    if (!/^\d{1,5}$/.test(next) || +next < 1 || +next > 65535) {
      done("请输入 1 至 65535 之间的整数");
      return;
    }
    const timer = setTimeout(() => {
      invokeCommand("check_forward_port", { ruleId: id, port: +next }).then(
        () => done(""),
        (e) => done(String(e)),
      );
    }, 240);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [rule, next, id, check?.value]);
  const valid = !portIssue || (!!rule && check?.value === next && !check.error);
  const hint = certificateHint(service.certificate_expires_at);
  async function submit() {
    if (!valid || busy) return;
    setBusy(true);
    setError("");
    try {
      if (portIssue && rule) {
        const saved = await invokeCommand<ForwardRule>("save_forward_rule", {
          rule: { ...rule, listen_port: +next },
        });
        onChange();
        if (saved.status !== "正常") {
          setCheck(undefined);
          setRule(saved);
          setError("已保存，监听状态为" + saved.status);
          return;
        }
        onComplete("转发已恢复 · " + saved.protocol + " " + saved.listen_port);
      } else {
        const r = await invokeCommand<ReverseProxyRule>(
          "issue_reverse_proxy_certificate",
          { ruleId: id, progress: progress.channel() },
        );
        onChange();
        onComplete(
          r.status === "正常"
            ? "证书已续签" +
                (r.certificate_expires_at
                  ? " · " +
                    expiryText(
                      certificateHint(r.certificate_expires_at)?.label || "",
                    )
                  : "")
            : "证书已签发，监听状态为" + r.status,
        );
      }
    } catch (e) {
      setError(String(e));
      onChange();
    } finally {
      setBusy(false);
    }
  }
  return (
    <ActionDialog
      onClose={onClose}
      busy={busy}
      title={portIssue ? "更改端口" : "续签证书"}
      icon={
        portIssue ? (
          <CircleAlert className="tone-error" size={18} />
        ) : (
          <ShieldCheck className="tone-warning" size={18} />
        )
      }
      actions={
        <>
          <button
            className="text-button push-left"
            disabled={busy}
            onClick={onEdit}
          >
            编辑规则
          </button>
          <button
            className="btn btn-secondary"
            disabled={busy}
            onClick={onClose}
          >
            取消
          </button>
          <button
            className="btn btn-primary"
            disabled={!valid || busy}
            onClick={submit}
          >
            {busy ? (
              <>
                <LoaderCircle className="spinning" size={14} />
                {portIssue ? "启动中" : "签发中"}
              </>
            ) : portIssue ? (
              "恢复转发"
            ) : (
              "立即续签"
            )}
          </button>
        </>
      }
    >
      <dl className="action-details">
        <div>
          <dt>{portIssue ? "转发规则" : "域名"}</dt>
          <dd>{service.name}</dd>
        </div>
        {rule ? (
          <>
            <div>
              <dt>当前监听</dt>
              <dd className="tone-error">
                {rule.protocol} {rule.listen_port} ·{" "}
                {rule.status === "冲突" ? "已被占用" : rule.status}
              </dd>
            </div>
            <div>
              <dt>转发目标</dt>
              <dd className="mono">
                {formatEndpoint(rule.target_ip, rule.target_port)}
              </dd>
            </div>
          </>
        ) : !portIssue ? (
          <>
            <div>
              <dt>证书状态</dt>
              <dd className="tone-warning">
                {service.renewal_failed
                  ? "上次签发失败"
                  : expiryText(hint?.label || "待签发")}
              </dd>
            </div>
            <div>
              <dt>签发方式</dt>
              <dd>自动签发 · DNS 验证</dd>
            </div>
            <div>
              <dt>云服务账号</dt>
              <dd>{account || "未配置"}</dd>
            </div>
            <div>
              <dt>代理状态</dt>
              <dd className={service.status === "正常" ? "tone-success" : ""}>
                {service.status === "正常" ? "运行中" : service.status}
              </dd>
            </div>
          </>
        ) : null}
      </dl>
      {portIssue && !rule && !error && <p role="status">正在检查可用端口</p>}
      {rule && (
        <>
          <div className="field-label">
            <div className="port-label">
              <label htmlFor="new-port">新监听端口</label>
              {suggested && next !== suggested && (
                <button
                  className="text-button"
                  onClick={() => {
                    setNext(suggested);
                    setError("");
                    portInput.current?.focus();
                  }}
                >
                  使用 {suggested}
                </button>
              )}
            </div>
            <input
              id="new-port"
              ref={portInput}
              inputMode="numeric"
              value={next}
              onChange={(e) => {
                setNext(e.target.value);
                setError("");
              }}
              disabled={busy}
              onKeyDown={(e) => {
                if (e.key === "Enter") void submit();
              }}
            />
            <span
              role="status"
              className={
                check?.value !== next
                  ? "tone-neutral"
                  : valid
                    ? "tone-success"
                    : "tone-error"
              }
            >
              {check?.value !== next ? "正在检查" : check.error || "端口可用"}
            </span>
          </div>
          <p className="action-note">更改后，客户端需使用新端口连接。</p>
        </>
      )}
      {!portIssue && busy && <CertificateProgress stage={progress.stage} />}
      {!portIssue && !busy && (
        <p className="action-note">续签期间继续使用当前证书。</p>
      )}
      {error && (
        <p className="action-error" role="alert">
          {error}
        </p>
      )}
    </ActionDialog>
  );
}
