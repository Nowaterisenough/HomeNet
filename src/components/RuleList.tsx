import { useEffect, useMemo, useRef, useState } from "react";
import {
  CircleAlert,
  ShieldAlert,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Search,
  Trash2,
} from "lucide-react";
import { formatEndpoint, statusTone } from "../utils/presentation";
import {
  certificateHint,
  filterRules,
  type Rule,
  type RuleFilter,
} from "../utils/serviceHealth";
import type { RuleAction } from "../utils/ruleActions";
import { useServiceActions } from "./ServiceActions";
import { expiryText } from "../utils/serviceHealth";
import PageHeading from "./PageHeading";
import ConfirmAction from "./ConfirmAction";
import SelectionIndicator from "./SelectionIndicator";
import { useSwitchMotion } from "../hooks/useSwitchMotion";

interface Props<T extends Rule> {
  proxy?: boolean;
  initialRuleId?: string;
  rules: T[];
  loading: boolean;
  busy: boolean;
  onRefresh: () => void;
  onEdit: (rule?: T) => void;
  onMutate: (action: RuleAction, ids: string[]) => Promise<void>;
  message: string;
  messageType: "info" | "success" | "error";
}

const filters = [
  ["all", "全部"],
  ["enabled", "已启用"],
  ["disabled", "已停用"],
  ["issue", "异常"],
] as const;

function nameOf(rule: Rule) {
  return "domain" in rule
    ? rule.domain
    : rule.remark || `端口 ${rule.listen_port}`;
}

function Certificate({ rule }: { rule: Extract<Rule, { domain: string }> }) {
  const hint =
    rule.tls === "auto" ? certificateHint(rule.certificate_expires_at) : null;
  const label = {
    off: "无 TLS",
    auto: "自动证书",
    manual: "手动证书",
    passthrough: "HTTPS 透传",
  }[rule.tls];
  return (
    <>
      <span className="badge badge-neutral">{label || rule.tls}</span>
      {hint && (
        <small
          className={`expiry tone-${hint.tone}`}
          title={`预计到期时间 ${rule.certificate_expires_at}`}
        >
          {expiryText(hint.label)}
        </small>
      )}
    </>
  );
}

export default function RuleList<T extends Rule>({
  proxy,
  initialRuleId,
  rules,
  loading,
  busy,
  onRefresh,
  onEdit,
  onMutate,
  message,
  messageType,
}: Props<T>) {
  const actions = useServiceActions();
  const [filter, setFilter] = useState<RuleFilter>("all");
  const results = useSwitchMotion<HTMLTableSectionElement>(filter);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<Set<string> | null>(null);
  const [removal, setRemoval] = useState<T[]>([]);
  const [focusId, setFocusId] = useState(initialRuleId);
  const target = useRef<HTMLTableRowElement>(null);
  const scrollArea = useRef<HTMLDivElement>(null);
  const title = proxy ? "反向代理" : "端口转发";
  const { counts, visible, issues } = useMemo(
    () => filterRules(rules, query, filter),
    [rules, query, filter],
  );
  const selecting = selected !== null;
  const checked = visible.filter((rule) => selected?.has(rule.id));
  const disabled = loading || busy;
  const normal = visible.filter(
    (r) => r.enabled && r.status === "正常" && !issues.has(r.id),
  ).length;
  const faults = visible.filter((r) => issues.has(r.id)).length;
  const stopped = visible.filter((r) => !r.enabled).length;
  const waiting = visible.length - normal - faults - stopped;

  useEffect(() => {
    if (focusId && !loading && target.current) {
      target.current.scrollIntoView({ block: "center" });
    }
  }, [focusId, loading, rules]);

  function changeView(next: RuleFilter, search: string) {
    setFilter(next);
    setQuery(search);
    setSelected(null);
    setFocusId(undefined);
    scrollArea.current?.scrollTo(0, 0);
  }
  function toggle(id: string) {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setSelected(next);
  }
  async function apply(action: RuleAction, targets: T[]) {
    setRemoval([]);
    if (!targets.length || disabled) return;
    setSelected(null);
    setFocusId(undefined);
    await onMutate(
      action,
      targets.map((r) => r.id),
    );
  }

  return (
    <div className="rules-page">
      <PageHeading
        title={title}
        actions={
          <>
            <button
              className="chrome-action"
              aria-label="刷新规则"
              title="刷新规则"
              disabled={disabled}
              onClick={() => {
                setSelected(null);
                onRefresh();
              }}
            >
              <RefreshCw size={14} className={loading ? "spinning" : ""} />
            </button>
            <button
              className="btn btn-primary"
              disabled={disabled || selecting}
              onClick={() => onEdit()}
            >
              <Plus size={15} /> 新建规则
            </button>
          </>
        }
      />
      <div className="rules-toolbar">
        {selecting ? (
          <>
            <span>已选择 {checked.length} 条</span>
            <div className="toolbar">
              <button
                className="text-button"
                disabled={!checked.length || disabled}
                onClick={() => apply("enable", checked)}
              >
                <Play size={13} />
                启用
              </button>
              <button
                className="text-button"
                disabled={!checked.length || disabled}
                onClick={() => apply("disable", checked)}
              >
                <Pause size={13} />
                停用
              </button>
              <button
                className="text-button danger-text"
                disabled={!checked.length || disabled}
                onClick={() => setRemoval(checked)}
              >
                <Trash2 size={13} />
                删除
              </button>
            </div>
          </>
        ) : (
          <>
            <div
              className="filter-tabs"
              role="group"
              aria-label={`${title}状态筛选`}
            >
              <SelectionIndicator
                selectedIndex={filters.findIndex(([id]) => id === filter)}
              />
              {filters.map(([id, label]) => (
                <button
                  key={id}
                  title={label + " · " + counts[id] + " 条"}
                  aria-pressed={filter === id}
                  disabled={disabled}
                  onClick={() => changeView(id, query)}
                >
                  {label}
                  <small
                    className={
                      id === "issue" && counts.issue ? "tone-error" : ""
                    }
                  >
                    {counts[id]}
                  </small>
                </button>
              ))}
            </div>
            <label className="search-box">
              <Search size={14} />
              <input
                type="search"
                aria-label={`搜索${title}`}
                value={query}
                placeholder={
                  proxy ? "搜索域名、端口或地址" : "搜索规则、端口或地址"
                }
                onChange={(e) => changeView(filter, e.target.value)}
              />
            </label>
          </>
        )}
        <button
          type="button"
          className="text-button"
          disabled={disabled || (!selecting && !visible.length)}
          onClick={() => setSelected(selecting ? null : new Set())}
        >
          {selecting ? "取消选择" : "选择"}
        </button>
      </div>
      {message && (
        <p className={`status-message msg-${messageType}`} role="status">
          {message}
        </p>
      )}
      <section className="panel rules-panel">
        <div className="table-wrap" ref={scrollArea}>
          <table
            className={proxy ? "proxy-table" : "rules-table"}
            aria-label={`${title}规则`}
          >
            <thead>
              <tr>
                {selecting && (
                  <th className="selection-cell">
                    <input
                      type="checkbox"
                      className="row-check"
                      aria-label="全选当前列表"
                      disabled={disabled}
                      checked={
                        !!visible.length && checked.length === visible.length
                      }
                      ref={(node) => {
                        if (node)
                          node.indeterminate =
                            !!checked.length && checked.length < visible.length;
                      }}
                      onChange={(e) =>
                        setSelected(
                          new Set(
                            e.target.checked ? visible.map((r) => r.id) : [],
                          ),
                        )
                      }
                    />
                  </th>
                )}
                <th>名称</th>
                <th>{proxy ? "域名" : "监听端口"}</th>
                <th>目标地址</th>
                <th>运行状态</th>
                {!selecting && (
                  <>
                    <th>启用</th>
                  </>
                )}
              </tr>
            </thead>
            <tbody ref={results}>
              {!visible.length && (
                <tr>
                  <td className="empty-cell" colSpan={5}>
                    {loading
                      ? "正在读取规则"
                      : !rules.length
                        ? `暂无${title}规则`
                        : "没有匹配的规则"}
                  </td>
                </tr>
              )}
              {visible.map((rule) => {
                const name = rule.remark || nameOf(rule);
                const issue = issues.get(rule.id);
                const status = !rule.enabled
                  ? "已停用"
                  : issue?.label || rule.status || "等待启动";
                const focused = rule.id === focusId;
                const isProxy = "domain" in rule;
                const resolve = () => {
                  if (!issue || selecting || disabled) return;
                  const auto = isProxy && rule.tls === "auto";
                  actions.open({
                    id: (isProxy ? "proxy:" : "forward:") + rule.id,
                    page: isProxy ? "proxy" : "forward",
                    enabled: rule.enabled,
                    status: rule.status,
                    name: isProxy ? rule.domain : name,
                    detail: name,
                    protocol: rule.protocol,
                    listen_port: rule.listen_port,
                    certificate_expires_at: auto
                      ? rule.certificate_expires_at
                      : undefined,
                    renewal_failed: auto
                      ? !!rule.certificate_last_error
                      : undefined,
                  });
                };
                return (
                  <tr
                    key={rule.id}
                    onClick={(e) => {
                      if (
                        disabled ||
                        (e.target as HTMLElement).closest("button,input,label")
                      )
                        return;
                      if (selecting) toggle(rule.id);
                      else onEdit(rule);
                    }}
                    ref={focused ? target : undefined}
                    className={
                      selected?.has(rule.id)
                        ? "selected"
                        : focused
                          ? "rule-focus"
                          : issue
                            ? "needs-fix"
                            : undefined
                    }
                  >
                    {selecting && (
                      <td>
                        <input
                          type="checkbox"
                          className="row-check"
                          aria-label={`选择 ${name}`}
                          checked={selected.has(rule.id)}
                          disabled={disabled}
                          onChange={() => toggle(rule.id)}
                        />
                      </td>
                    )}
                    <td className="rule-name">
                      <strong title={name}>{name}</strong>
                      {!selecting && (
                        <div className="row-actions">
                          <button
                            className="icon-action"
                            title="编辑"
                            aria-label={`编辑 ${name}`}
                            disabled={disabled}
                            onClick={() => onEdit(rule)}
                          >
                            <Pencil size={15} />
                          </button>
                          <button
                            className="icon-action danger-text"
                            title="删除"
                            aria-label={`删除 ${name}`}
                            disabled={disabled}
                            onClick={() => setRemoval([rule])}
                          >
                            <Trash2 size={15} />
                          </button>
                        </div>
                      )}
                    </td>
                    <td className="access-cell">
                      {isProxy ? (
                        <>
                          <span
                            className="clip"
                            title={
                              rule.domain +
                              " · " +
                              rule.protocol +
                              " · " +
                              formatEndpoint(rule.listen_addr, rule.listen_port)
                            }
                          >
                            {rule.domain}
                          </span>
                          {(rule.listen_addr !== "::" ||
                            rule.listen_port !==
                              (rule.protocol === "HTTPS" ? 443 : 80)) && (
                            <small>
                              {rule.protocol} ·{" "}
                              {formatEndpoint(
                                rule.listen_addr,
                                rule.listen_port,
                              )}
                            </small>
                          )}
                        </>
                      ) : (
                        <span
                          title={formatEndpoint(
                            rule.listen_addr,
                            rule.listen_port,
                          )}
                        >
                          {rule.protocol} {rule.listen_port}
                          {rule.listen_addr !== "::" && (
                            <small>{rule.listen_addr}</small>
                          )}
                        </span>
                      )}
                    </td>
                    <td className="target-cell">
                      <span className="mono">
                        {isProxy
                          ? formatEndpoint(rule.backend_ip, rule.backend_port)
                          : formatEndpoint(rule.target_ip, rule.target_port)}
                      </span>
                      {isProxy && (
                        <div className="tls-caption">
                          <Certificate rule={rule} />
                        </div>
                      )}
                    </td>
                    <td>
                      {issue && !selecting ? (
                        <button
                          type="button"
                          className={
                            "text-button state-label tone-" + issue.tone
                          }
                          disabled={disabled}
                          onClick={resolve}
                        >
                          {isProxy ? (
                            <ShieldAlert size={14} />
                          ) : (
                            <CircleAlert size={14} />
                          )}
                          {issue.label === "冲突"
                            ? "端口冲突"
                            : issue.label === "即将到期"
                              ? "证书即将到期"
                              : issue.label}
                        </button>
                      ) : (
                        <span
                          className={"state-label tone-" + statusTone(status)}
                        >
                          <span className="status-dot" />
                          {status === "正常" ? "运行中" : status}
                        </span>
                      )}
                    </td>
                    {!selecting && (
                      <>
                        <td>
                          <label className="toggle-switch">
                            <input
                              type="checkbox"
                              aria-label={`启用 ${name}`}
                              checked={rule.enabled}
                              disabled={disabled}
                              onChange={(event) =>
                                apply(
                                  event.target.checked ? "enable" : "disable",
                                  [rule],
                                )
                              }
                            />
                            <span className="toggle-slider" />
                          </label>
                        </td>
                      </>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <footer
          className="list-footer"
          hidden={!selecting && !query && filter === "all"}
        >
          <span>
            {normal} 条正常 · {faults} 条异常 · {stopped} 条停用
            {waiting > 0 && ` · ${waiting} 条等待启动`}
          </span>
          <span>
            {visible.length === rules.length
              ? `共 ${rules.length} 条规则`
              : `显示 ${visible.length} / ${rules.length} 条规则`}
          </span>
        </footer>
      </section>
      {removal.length > 0 && (
        <ConfirmAction
          title={`删除 ${removal.length} 条${title}规则？`}
          detail={`${removal.slice(0, 3).map(nameOf).join("、")}${removal.length > 3 ? "等" : ""} 将从配置中移除，删除后无法撤销。`}
          action="确认删除"
          onCancel={() => setRemoval([])}
          onConfirm={() => apply("delete", removal)}
        />
      )}
    </div>
  );
}
