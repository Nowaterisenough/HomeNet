import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowLeftRight,
  ArrowUpRight,
  CircleAlert,
  CircleCheck,
  ChevronRight,
  Cloud,
  ShieldAlert,
  FolderOpen,
  RefreshCw,
  ScrollText,
  Settings,
  Waypoints,
  Workflow,
} from "lucide-react";
import { currentTauriWindow, invokeCommand } from "../lib/tauri";
import { useTheme } from "../hooks/useTheme";
import { useSwitchMotion } from "../hooks/useSwitchMotion";
import SelectionIndicator from "./SelectionIndicator";
import type { AppPage, ServiceSummary, TraySnapshot } from "../types";
import { formatUptime, statusTone } from "../utils/presentation";
import {
  serviceIssue,
  serviceIssues,
  issueDescription,
  repairKind,
} from "../utils/serviceHealth";
import { logModule, logLevel } from "../utils/logs";
import { maskAddresses, useAddressPrivacy } from "../hooks/useAddressPrivacy";
import NetworkAddresses from "./NetworkAddresses";
import { relativeTime, formatSyncTime } from "../utils/time";

type TrayTab = "overview" | "services" | "logs";
const tabs = [
  { id: "overview", label: "网络总览" },
  { id: "services", label: "连接服务" },
  { id: "logs", label: "最近动态" },
] as const;
const serviceFilters = [
  ["all", "全部"],
  ["enabled", "已启用"],
  ["issue", "异常"],
] as const;

// Keep the user's view when the idle popover WebView is recreated.
function readTrayView(): {
  tab: TrayTab;
  filter: (typeof serviceFilters)[number][0];
} {
  try {
    const saved = JSON.parse(
      localStorage.getItem("homenet:tray-view") || "null",
    );
    return {
      tab: tabs.find((item) => item.id === saved?.tab)?.id ?? "overview",
      filter:
        saved?.filter === "issue"
          ? "issue"
          : saved?.filter === "enabled" || saved?.onlyEnabled === true
            ? "enabled"
            : "all",
    };
  } catch {
    return { tab: "overview", filter: "all" };
  }
}

const categories = {
  devices: { name: "设备与 DDNS", icon: Cloud },
  forward: { name: "端口转发", icon: ArrowLeftRight },
  proxy: { name: "反向代理", icon: Workflow },
  webdav: { name: "文件服务", icon: FolderOpen },
} as const;

function category(page: AppPage) {
  return page === "devices" || page === "forward" || page === "proxy"
    ? categories[page]
    : categories.webdav;
}

function ServiceRow({
  service,
  onOpen,
  conceal,
}: {
  service: ServiceSummary;
  onOpen: (page: AppPage) => void;
  conceal: (value: string) => string;
}) {
  const issue = serviceIssue(service);
  const Icon = category(service.page).icon;
  const tone =
    issue?.tone || (service.enabled ? statusTone(service.status) : "neutral");
  const status = issue
    ? issueDescription(service)
    : tone === "success" && service.page === "devices"
      ? "已同步"
      : service.status === "正常"
        ? "运行中"
        : service.status;
  return (
    <button
      className="tray-service"
      onClick={() => onOpen(service.page)}
      title={conceal(
        [service.name, service.detail, service.status].join(" · "),
      )}
    >
      <Icon size={17} />
      <span className="tray-service-copy">
        <strong className="clip">{conceal(service.name)}</strong>
        <small>{conceal(service.detail)}</small>
      </span>
      <span className={"state-label tone-" + tone}>
        <i className="status-dot" />
        {conceal(status)}
      </span>
      <ChevronRight size={14} />
    </button>
  );
}

function serviceRows(snapshot: TraySnapshot | null) {
  const runtime = snapshot?.runtime;
  const file = snapshot?.services.find((s) => s.page === "webdav");
  function count(value?: number, total?: number) {
    if (total === undefined || value === undefined) return "—";
    if (!total) return "暂无规则";
    return value + " / " + total + " 条已启用";
  }
  return [
    {
      page: "devices",
      value: !snapshot
        ? "—"
        : snapshot.binding_count
          ? count(snapshot.enabled_binding_count, snapshot.binding_count)
          : "暂无绑定",
      hint: runtime?.ddns_status,
    },
    {
      page: "forward",
      value: count(runtime?.enabled_rule_count, runtime?.rule_count),
    },
    {
      page: "proxy",
      value: count(
        runtime?.enabled_reverse_proxy_rule_count,
        runtime?.reverse_proxy_rule_count,
      ),
    },
    {
      page: "webdav",
      value: !file
        ? "—"
        : file.status.startsWith("异常")
          ? "异常"
          : file.status === "运行中"
            ? "WebDAV · " + snapshot?.enabled_account_count + " 个账号"
            : file.status,
      hint: file?.detail,
    },
  ] as const;
}

export default function TrayStatus() {
  useTheme();
  const { concealed, toggleAddresses } = useAddressPrivacy();
  const [view, setView] = useState(readTrayView);
  const { tab, filter } = view;
  const panel = useSwitchMotion<HTMLElement>(tab);
  const serviceList = useSwitchMotion<HTMLElement>(
    tab === "services" ? filter : null,
  );
  const [snapshot, setSnapshot] = useState<TraySnapshot | null>(null);
  const [active, setActive] = useState(!currentTauriWindow());
  const [loading, setLoading] = useState(false);
  const [manualRefresh, setManualRefresh] = useState(false);
  const [error, setError] = useState("");
  const [actionError, setActionError] = useState("");
  const [updatedAt, setUpdatedAt] = useState(0);
  useEffect(() => {
    try {
      localStorage.setItem("homenet:tray-view", JSON.stringify(view));
    } catch {
      // The current popover can still use the selection without persistence.
    }
  }, [view]);
  const busy = useRef(false);
  const alive = useRef(false);

  const refresh = useCallback(async (allowCached = true) => {
    if (busy.current) return;
    if (!allowCached) {
      setActionError("");
      setManualRefresh(true);
    }
    busy.current = true;
    setLoading(true);
    try {
      const next = await invokeCommand<TraySnapshot>("get_tray_snapshot", {
        allowCached,
      });
      if (!alive.current) return;
      setSnapshot(next);
      setUpdatedAt(Date.now());
      setError("");
    } catch {
      if (alive.current) setError("无法读取本机服务状态");
    } finally {
      busy.current = false;
      if (alive.current) {
        setLoading(false);
        setManualRefresh(false);
      }
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    const appWindow = currentTauriWindow();
    let disposed = false;
    let unlisten: (() => void) | undefined;
    if (appWindow) {
      void appWindow
        .onFocusChanged(({ payload }) => {
          if (!disposed) setActive(payload);
        })
        .then(async (stop) => {
          if (disposed) {
            stop();
            return;
          }
          unlisten = stop;
          const visible = await appWindow.isVisible();
          if (!disposed) setActive(visible);
        })
        .catch(() => {
          if (!disposed) setError("无法监听窗口状态，请手动刷新。");
        });
    }
    function escape(event: KeyboardEvent) {
      if (event.key === "Escape") {
        void appWindow
          ?.close()
          .catch(() => setActionError("收起失败，请点击窗口外部重试。"));
      }
    }
    document.addEventListener("keydown", escape);
    return () => {
      alive.current = false;
      disposed = true;
      unlisten?.();
      document.removeEventListener("keydown", escape);
    };
  }, []);

  useEffect(() => {
    if (!active) return;
    void refresh();
    const timer = window.setInterval(refresh, 15000);
    return () => window.clearInterval(timer);
  }, [active, refresh]);

  async function openPage(page: AppPage = "overview") {
    setActionError("");
    try {
      await invokeCommand("open_main_window", { page });
    } catch {
      setActionError("无法打开主窗口，请通过托盘菜单重试。");
    }
  }

  async function quit() {
    try {
      await invokeCommand("quit_app");
    } catch {
      setActionError("退出失败，请通过托盘菜单重试。");
    }
  }

  const status = snapshot?.runtime;
  const enabledServices =
    snapshot?.services.filter((service) => service.enabled) ?? [];
  const issues = serviceIssues(snapshot?.services ?? []);
  const displayedServices =
    filter === "issue"
      ? issues.map((item) => item.service)
      : filter === "enabled"
        ? enabledServices
        : (snapshot?.services ?? []);
  const serviceCounts = {
    all: snapshot?.services.length,
    enabled: enabledServices.length,
    issue: issues.length,
  };

  const firstIssue = issues[0];
  const conceal = (text: string) =>
    concealed ? maskAddresses(text, status) : text;
  const updated = updatedAt
    ? new Date(updatedAt).toLocaleTimeString("zh-CN", { hour12: false })
    : "";
  const message =
    actionError ||
    (error && snapshot ? "状态未更新，当前显示上次结果。" : error);
  const notice = message ? (
    <div className="tray-error" role="alert">
      <CircleAlert size={15} />
      <span>{message}</span>
      <button
        className="text-button"
        disabled={loading && !actionError}
        onClick={() => (actionError ? setActionError("") : refresh(false))}
      >
        {actionError ? "关闭" : "重试"}
      </button>
    </div>
  ) : null;
  const feedback = manualRefresh
    ? "正在刷新"
    : loading && !snapshot
      ? "正在读取"
      : error
        ? "状态未更新"
        : updatedAt
          ? relativeTime(updatedAt) + "更新"
          : "等待连接";

  return (
    <div className="tray-shell">
      <header className="tray-header">
        <div className="tray-brand">
          <Waypoints size={22} />
          <strong>HomeNet</strong>
        </div>
        <div className="tray-tools">
          <button
            className="status-refresh"
            aria-label="刷新状态"
            title={updated ? "上次更新 " + updated + " · 点击刷新" : "刷新状态"}
            disabled={loading}
            onClick={() => void refresh(false)}
          >
            <span className={error ? "tone-error" : ""}>{feedback}</span>
            <RefreshCw size={15} className={manualRefresh ? "spinning" : ""} />
          </button>
          <button
            className="chrome-action"
            aria-label="偏好设置"
            title="偏好设置"
            onClick={() => openPage("settings")}
          >
            <Settings size={17} />
          </button>
        </div>
      </header>
      <div className="tray-tabs" role="tablist" aria-label="状态视图">
        <SelectionIndicator
          selectedIndex={tabs.findIndex((item) => item.id === tab)}
        />
        {tabs.map((item) => (
          <button
            key={item.id}
            id={`tab-${item.id}`}
            role="tab"
            aria-selected={tab === item.id}
            aria-controls="tray-panel"
            tabIndex={tab === item.id ? 0 : -1}
            onClick={() => setView({ ...view, tab: item.id })}
            onKeyDown={(event) => {
              if (
                !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)
              )
                return;
              event.preventDefault();
              const index = tabs.findIndex((entry) => entry.id === tab);
              const next =
                event.key === "Home"
                  ? 0
                  : event.key === "End"
                    ? tabs.length - 1
                    : (index +
                        (event.key === "ArrowRight" ? 1 : -1) +
                        tabs.length) %
                      tabs.length;
              setView({ ...view, tab: tabs[next].id });
              document.getElementById(`tab-${tabs[next].id}`)?.focus();
            }}
          >
            {item.label}
          </button>
        ))}
      </div>

      <main
        ref={panel}
        className="tray-content"
        id="tray-panel"
        role="tabpanel"
        aria-labelledby={`tab-${tab}`}
        tabIndex={0}
      >
        {tab !== "overview" && notice}
        {tab === "overview" ? (
          <div className="tray-overview">
            <NetworkAddresses
              status={status}
              refreshing={manualRefresh}
              stale={!!error}
              concealed={concealed}
              onToggleAddresses={toggleAddresses}
            />
            {notice ??
              (firstIssue ? (
                <section>
                  <div className="titleLine">
                    <h2>待处理</h2>
                    <span className="count">{issues.length}</span>
                    <button
                      className="text-button"
                      onClick={() =>
                        setView({ tab: "services", filter: "issue" })
                      }
                    >
                      {issues.length > 1 ? "查看全部" : "查看异常"}
                      <ChevronRight size={14} />
                    </button>
                  </div>
                  <div className="panel">
                    <button
                      className="tray-problem"
                      onClick={() => openPage(firstIssue.service.page)}
                      title={conceal(
                        firstIssue.service.name +
                          " · " +
                          issueDescription(firstIssue.service),
                      )}
                    >
                      <span className={"problem-icon tone-" + firstIssue.tone}>
                        {repairKind(firstIssue.service) === "cert" ? (
                          <ShieldAlert size={17} />
                        ) : (
                          <CircleAlert size={17} />
                        )}
                      </span>
                      <span className="subject">
                        <strong className="clip">
                          {conceal(firstIssue.service.name)}
                        </strong>
                        <small>
                          {firstIssue.service.page === "devices"
                            ? "DDNS"
                            : category(firstIssue.service.page).name}
                        </small>
                      </span>
                      <span
                        className={"tray-reason clip tone-" + firstIssue.tone}
                      >
                        {conceal(issueDescription(firstIssue.service))}
                      </span>
                      <ChevronRight size={14} />
                    </button>
                  </div>
                </section>
              ) : (
                <div className="panel tray-health" role="status">
                  {!snapshot ? (
                    <>
                      <i className="status-dot is-muted" />
                      正在读取服务状态
                    </>
                  ) : (
                    <>
                      <CircleCheck size={17} className="tone-success" />
                      {enabledServices.length
                        ? "暂无待处理事项"
                        : "暂无已启用的服务"}
                    </>
                  )}
                </div>
              ))}
            <section>
              <div className="titleLine">
                <h2>服务状态</h2>
                <button
                  className="text-button"
                  onClick={() =>
                    setView({ tab: "services", filter: "enabled" })
                  }
                >
                  {snapshot ? enabledServices.length + " 项已启用" : "连接服务"}
                  <ChevronRight size={14} />
                </button>
              </div>
              <div className="panel tray-summary">
                {serviceRows(snapshot).map((row) => {
                  const { icon: Icon, name } = categories[row.page];
                  return (
                    <button
                      className="service-link"
                      key={row.page}
                      onClick={() => openPage(row.page)}
                      title={
                        "hint" in row && row.hint ? conceal(row.hint) : name
                      }
                    >
                      <Icon size={16} />
                      {name}
                      <span className="clip">{row.value}</span>
                      <ChevronRight size={14} />
                    </button>
                  );
                })}
              </div>
            </section>
          </div>
        ) : tab === "services" ? (
          <>
            <div className="tray-filter-row">
              <div
                className="filter-tabs"
                role="group"
                aria-label="连接服务筛选"
              >
                <SelectionIndicator
                  selectedIndex={serviceFilters.findIndex(
                    ([id]) => id === filter,
                  )}
                />
                {serviceFilters.map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    aria-pressed={filter === id}
                    onClick={() => setView({ ...view, filter: id })}
                  >
                    {label}
                    {snapshot && (
                      <small
                        className={
                          id === "issue" && issues.length ? "tone-error" : ""
                        }
                      >
                        {serviceCounts[id]}
                      </small>
                    )}
                  </button>
                ))}
              </div>
            </div>
            <section
              ref={serviceList}
              className="panel tray-service-list"
              aria-label="服务列表"
            >
              {displayedServices.length ? (
                displayedServices.map((service) => (
                  <ServiceRow
                    key={service.id}
                    service={service}
                    onOpen={openPage}
                    conceal={conceal}
                  />
                ))
              ) : (
                <div className="empty-state">
                  {!snapshot
                    ? "等待服务状态"
                    : filter === "issue"
                      ? "暂无异常"
                      : "暂无匹配的服务"}
                </div>
              )}
            </section>
          </>
        ) : (
          <>
            <div className="titleLine tray-log-heading">
              <ScrollText size={16} />
              <h2>运行日志</h2>
              <button className="text-button" onClick={() => openPage("logs")}>
                全部日志
                <ChevronRight size={14} />
              </button>
            </div>
            <section
              className="panel tray-log-list"
              aria-label="最近日志"
              tabIndex={0}
            >
              {snapshot?.logs.length ? (
                snapshot.logs.map((entry) => (
                  <div className="tray-log" key={entry.id}>
                    <i
                      className={"event-dot " + entry.level.toLowerCase()}
                      title={logLevel(entry.level)}
                    />
                    <div>
                      <div className="event-heading">
                        <strong>{logModule(entry.module)}</strong>
                        <time title={formatSyncTime(entry.time)}>
                          {relativeTime(entry.time)}
                        </time>
                      </div>
                      <p>{conceal(entry.message)}</p>
                    </div>
                  </div>
                ))
              ) : (
                <div className="empty-state">
                  {snapshot ? "暂无运行日志" : "等待日志数据"}
                </div>
              )}
            </section>
          </>
        )}
      </main>
      <footer className="tray-footer">
        <span
          className="tray-connection"
          title={
            status && !error
              ? "本机服务已连接 · v" + status.version
              : "本机服务未连接"
          }
        >
          <i
            className={"status-dot" + (!snapshot || error ? " is-muted" : "")}
          />
          {status ? (
            <>
              <span>已运行 {formatUptime(status.uptime)}</span>
              <span className="tray-version">v{status.version}</span>
            </>
          ) : error ? (
            "本机服务未连接"
          ) : (
            "等待连接"
          )}
        </span>
        <button
          className="tray-open"
          aria-label="打开主窗口"
          onClick={() => openPage()}
        >
          打开 HomeNet
          <ArrowUpRight size={14} />
        </button>
        <button title="退出应用并停止所有网络服务" onClick={quit}>
          退出
        </button>
      </footer>
    </div>
  );
}
