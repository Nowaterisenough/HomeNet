import { useEffect, useRef, useState } from "react";
import { ChevronDown, Check, ShieldCheck, TriangleAlert } from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { invokeCommand } from "../lib/tauri";
import type { AppUpdateResult, RuntimeStatus } from "../types";
import { sections, selectReleases, tag, type Feed, type Release } from "../utils/releaseNotes";

interface UpdateConfirmDialogProps {
  mode: "browse" | "automatic" | "install";
  update: AppUpdateResult | null;
  status: RuntimeStatus;
  after: string;
  showNotes: boolean;
  onQuietToday: (on: boolean) => void;
  onCancel: () => void;
  onConfirm: (install: boolean) => void;
}

const label = (n: number) => n ? `当前版本及之前 ${n} 个版本` : "上次更新以来";

function RangePicker({ before, onChange }: { before: number; onChange: (n: number) => void }) {
  const root = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    function outside(event: Event) {
      if (root.current && !root.current.contains(event.target as Node)) root.current.open = false;
    }
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
    };
  }, []);
  return (
    <details ref={root} className="release-picker">
      <summary aria-label={`显示的更新说明，${label(before)}`}>{label(before)} <ChevronDown size={11} /></summary>
      <div role="group" aria-label="版本范围">
        {[0, 10, 20, 50, 100].map((n) => (
          <button key={n} type="button" aria-pressed={n === before} onClick={() => {
            if (root.current) {
              root.current.open = false;
              root.current.querySelector("summary")?.focus();
            }
            onChange(n);
          }}>
            {label(n)}{before === n && <Check size={13} />}
          </button>
        ))}
      </div>
    </details>
  );
}

export default function UpdateConfirmDialog({
  mode, update, status, after, showNotes, onCancel, onConfirm, onQuietToday,
}: UpdateConfirmDialogProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const [before, setBefore] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const [retry, setRetry] = useState(0);
  const [history, setHistory] = useState<Record<string, Release[]>>({});
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(showNotes);
  const current = tag(update?.current_version || status.version);
  const pending = !before && !!update && mode !== "automatic";
  const target = pending ? tag(update.latest_version) : current;
  const install = mode === "install" && !!update;
  const signed = update?.verification === "signed";

  useEffect(() => {
    const modal = dialog.current!;
    modal.showModal();
    modal.querySelector<HTMLElement>("[data-initial-focus]")?.focus({ preventScroll: true });
    return () => modal.close();
  }, []);

  useEffect(() => {
    setExpanded(false);
    if (body.current) body.current.scrollTop = 0;
  }, [before]);

  useEffect(() => {
    if (!showNotes || !target) return;
    let active = true;
    setError("");
    setLoading(true);
    // Avoid duplicate network requests on React's development remount.
    const timer = window.setTimeout(async () => {
      try {
        const feed = await invokeCommand<Feed>("get_release_notes", { target, refresh: retry > 0 });
        if (feed.schema !== 1 || !Array.isArray(feed.releases)) throw new Error("更新日志格式无效");
        if (active) setHistory((previous) => ({ ...previous, [target]: feed.releases }));
      } catch (e) {
        if (active) setError(String(e));
      } finally {
        if (active) setLoading(false);
      }
    }, 0);
    return () => { active = false; window.clearTimeout(timer); };
  }, [showNotes, target, retry]);

  const fallback = update?.notes && pending ? [{ version: target, changes: [], notes: update.notes }] : [];
  const cached = history[target] ?? (before && update ? history[tag(update.latest_version)] : undefined);
  const rows = selectReleases(cached ?? fallback, pending ? current : after, target, before);
  const groups = sections(rows, [
    ...(status.enabled_rule_count ? ["forward", "端口转发"] : []),
    ...(status.enabled_reverse_proxy_rule_count ? ["proxy", "反向代理"] : []),
  ]);
  const multi = rows.length > 1;
  const collapsible = groups.some((group) => !group.secondary);
  const other = collapsible ? groups.reduce((n, group) => n + (group.secondary ? group.items.length : 0), 0) : 0;
  const range = multi ? rows[rows.length - 1].version + " – " + rows[0].version : target;
  const connections = status.enabled_rule_count + status.enabled_reverse_proxy_rule_count;
  const title = install ? `更新至 ${target}` : `${target} 更新内容`;

  return (
    <dialog
      ref={dialog} className="release-dialog" role="dialog" aria-modal="true"
      aria-labelledby="release-title"
      onCancel={(event) => {
        event.preventDefault();
        const picker = dialog.current?.querySelector<HTMLDetailsElement>("details[open]");
        if (picker) { picker.open = false; picker.querySelector("summary")?.focus(); }
        else onCancel();
      }}
      onClick={(event) => {
        if (event.target !== event.currentTarget) return;
        const rect = event.currentTarget.getBoundingClientRect();
        if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) onCancel();
      }}
    >
      <header className="release-head">
        <h2 id="release-title">{title}</h2>
        {mode === "browse" && <RangePicker before={before} onChange={(n) => { setRetry(0); setBefore(n); }} />}
        {install && <span>当前版本 {current}</span>}
      </header>
      {showNotes && (
        <div ref={body} className="release-body" aria-busy={loading}>
          {pending && <div className="release-pending"><strong>{range}</strong><span>尚未安装</span></div>}
          {multi && <div className="release-count">{rows.length} 个版本 · {range}</div>}
          {!multi && !pending && groups.length > 0 && <strong>{target}</strong>}
          {loading && <div role="status" className="release-hint">正在读取更新内容…</div>}
          {!loading && (error || !groups.length) && (
            <div className="release-hint">
              <span role="status" title={error}>{error
                ? (groups.length ? "历史记录加载失败，保留已有内容。" : "暂时无法获取更新说明。")
                : "此范围没有更新说明。"}</span>
              <button className="text-button" onClick={() => setRetry((v) => v + 1)}>重试</button>
              <button className="text-button" onClick={() => void openUrl("https://github.com/Nowaterisenough/HomeNet/releases/tag/" + target).catch(() => setError("暂时无法打开发行页"))}>发行页</button>
            </div>
          )}
          {groups.filter((g) => !g.secondary || !collapsible || expanded).map((group) => (
            <section className="release-group" key={group.type}>
              <h3>{group.label}{multi && <small>{group.items.length}</small>}</h3>
              <ul>
                {group.items.map((item) => (
                  <li key={item.title}>{item.title}{multi && <small>{item.version}</small>}</li>
                ))}
              </ul>
            </section>
          ))}
          {other > 0 && (
            <button className="release-other" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
              <ChevronDown size={13} />{expanded ? "收起其他更新" : "其他更新"}（{other}）
            </button>
          )}
          {!before && rows.length === 101 && <p className="release-hint">仅展示最近的 101 个版本。</p>}
        </div>
      )}
      {install && (
        <div className={`release-verification${signed ? "" : " is-unsigned"}`}>
          {signed ? <ShieldCheck size={17} /> : <TriangleAlert size={17} />}
          <div>
            <strong>{signed ? "签名更新" : "GitHub HTTPS 更新"}</strong>
            <p>{signed ? "安装前会用内置公钥验证更新包签名。" :
              "此构建未配置更新签名。安装包来自 GitHub，macOS 安装后会解除应用隔离属性。"}
              {connections > 0 && `当前启用了 ${connections} 条转发或反代规则。`}
              重启时现有连接会中断。
            </p>
          </div>
        </div>
      )}
      <footer className="release-actions">
        {mode === "automatic" && (
          <label><input type="checkbox" onChange={(e) => onQuietToday(e.target.checked)} />今天不再弹出</label>
        )}
        {install && update.can_stage && !update.staged && (
          <button className="text-button" type="button" onClick={() => onConfirm(false)}>仅下载</button>
        )}
        <span className="release-space" />
        {install && <button className="btn btn-secondary" type="button" data-initial-focus onClick={onCancel}>稍后</button>}
        <button
          className="btn btn-primary" type="button" data-initial-focus={install ? undefined : true}
          onClick={install ? () => onConfirm(true) : onCancel}
        >
          {install ? update.staged ? "安装并重启" : "下载并安装" : "关闭"}
        </button>
      </footer>
    </dialog>
  );
}
