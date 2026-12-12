import { useEffect, useRef, useState } from "react";
import {
  ArrowLeftRight,
  ArrowUpRight,
  Check,
  ChevronRight,
  CircleCheck,
  CircleAlert,
  Cloud,
  Copy,
  FolderOpen,
  Info,
  MonitorSmartphone,
  RefreshCw,
  Workflow,
} from "lucide-react";
import { pollWhileVisible } from "../lib/visiblePolling";
import { invokeCommand } from "../lib/tauri";
import type {
  AppPage,
  RuntimeStatus,
  ServiceOverview,
  ServiceSummary,
} from "../types";
import { formatSyncTime } from "../utils/time";
import { serviceIssues } from "../utils/serviceHealth";
import { statusTone } from "../utils/presentation";
import PageHeading from "./PageHeading";
import EditorDrawer from "./EditorDrawer";

interface NetworkOverviewProps {
  status: RuntimeStatus;
  available: boolean;
  devices: { online: number; total: number; available: boolean };
  onNavigate: (page: AppPage, service?: ServiceSummary) => void;
  onRefresh: () => Promise<void>;
}

const labels: Partial<Record<AppPage, string>> = {
  devices: "DDNS",
  forward: "转发",
  proxy: "反代",
  webdav: "文件",
};

export default function NetworkOverview({
  status,
  available,
  devices,
  onNavigate,
  onRefresh,
}: NetworkOverviewProps) {
  const [snapshot, setSnapshot] = useState<ServiceOverview | null>(null);
  const [failed, setFailed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [copyMessage, setCopyMessage] = useState("");
  const [showIssues, setShowIssues] = useState(false);
  const generation = useRef(0);

  async function loadServices() {
    const request = ++generation.current;
    try {
      const result = await invokeCommand<ServiceOverview>(
        "get_service_overview",
      );
      if (request === generation.current) {
        setSnapshot(result);
        setFailed(false);
      }
    } catch {
      if (request === generation.current) setFailed(true);
    }
  }
  useEffect(() => {
    const stop = pollWhileVisible(loadServices, 30000);
    window.addEventListener("homenet:logs-refresh", loadServices);
    return () => {
      generation.current++;
      stop();
      window.removeEventListener("homenet:logs-refresh", loadServices);
    };
  }, []);
  useEffect(() => {
    if (!copyMessage) return;
    const timer = window.setTimeout(() => setCopyMessage(""), 2400);
    return () => window.clearTimeout(timer);
  }, [copyMessage]);
  async function refresh() {
    setRefreshing(true);
    try {
      await onRefresh();
      await loadServices();
    } finally {
      setRefreshing(false);
    }
  }
  async function copyAddress(label: string, address: string) {
    try {
      await navigator.clipboard.writeText(address);
      setCopyMessage(`${label} 已复制`);
    } catch {
      setCopyMessage("复制失败，请选中地址手动复制");
    }
  }

  const ipv4 = available ? status.public_ipv4.trim() : "";
  const ipv6 = available ? status.public_ipv6.trim() : "";
  const services = snapshot?.services ?? [];
  const issues = serviceIssues(services);
  const issueIds = new Set(issues.map(({ service }) => service.id));
  function issueRow({ service, label, tone }: (typeof issues)[number]) {
    return (
      <button
        key={service.id}
        className="issue-row"
        title={`${service.name} · ${service.status}`}
        onClick={() => onNavigate(service.page, service)}
      >
        <span className="badge badge-neutral">{labels[service.page]}</span>
        <span className="issue-name">{service.name}</span>
        <span className={`tone-${tone}`}>{label}</span>
        <ChevronRight size={14} />
      </button>
    );
  }

  const webdav = services.find((service) => service.page === "webdav");
  const webdavState = !webdav
    ? "--"
    : webdav.status.startsWith("异常")
      ? "异常"
      : webdav.status;
  const ruleStats = (page: "forward" | "proxy") => {
    const rules = services.filter((service) => service.page === page);
    const enabled = rules.filter((rule) => rule.enabled);
    const errors = issues.filter((issue) => issue.service.page === page);
    const normal = enabled.filter(
      (rule) => rule.status === "正常" && !issueIds.has(rule.id),
    ).length;
    const conflicts = errors.every((issue) => issue.label.includes("冲突"));
    return {
      value: snapshot ? enabled.length : "--",
      total: snapshot ? rules.length : undefined,
      caption: !snapshot
        ? "暂未获取"
        : errors.length
          ? `${normal} 条正常 · ${errors.length} 条${conflicts ? "冲突" : "异常"}`
          : enabled.length
            ? `${normal} 条正常`
            : "暂无启用规则",
    };
  };
  const stats = [
    {
      label: "在线设备",
      icon: MonitorSmartphone,
      page: "devices",
      value: devices.available ? devices.online : "--",
      total: devices.available ? devices.total : undefined,
      caption: devices.available
        ? `${devices.total - devices.online} 台离线`
        : "等待设备扫描",
    },
    {
      label: "DDNS 绑定",
      icon: Cloud,
      page: "devices",
      value: snapshot?.binding_count ?? "--",
      caption: snapshot
        ? `${snapshot.enabled_binding_count} 条启用 · ${snapshot.binding_count - snapshot.enabled_binding_count} 条停用`
        : "暂未获取",
    },
    {
      label: "端口转发",
      icon: ArrowLeftRight,
      page: "forward",
      ...ruleStats("forward"),
    },
    { label: "反向代理", icon: Workflow, page: "proxy", ...ruleStats("proxy") },
    {
      label: "文件服务",
      icon: FolderOpen,
      page: "webdav",
      value: webdavState,
      caption: snapshot
        ? `${snapshot.enabled_account_count} 个账号已启用`
        : "暂未获取",
    },
  ] as const;
  return (
    <div className="overview-page">
      <PageHeading
        title="网络总览"
        actions={
          <button
            className="btn btn-secondary"
            disabled={refreshing}
            onClick={refresh}
          >
            <RefreshCw size={15} className={refreshing ? "spinning" : ""} />{" "}
            刷新状态
          </button>
        }
      />
      <section className="network-hero" aria-label="公网地址与服务异常">
        <div className="network-addresses">
          <div className="connection-state">
            <span className={`status-dot ${ipv4 || ipv6 ? "" : "is-muted"}`} />
            {ipv4 || ipv6 ? "公网地址已获取" : "等待获取公网地址"}
            <small role="status">
              {copyMessage ||
                (ipv4 && ipv6
                  ? "双栈网络"
                  : ipv4
                    ? "IPv4 网络"
                    : ipv6
                      ? "IPv6 网络"
                      : "")}
            </small>
          </div>
          {(
            [
              ["公网 IPv4", ipv4],
              ["公网 IPv6", ipv6],
            ] as const
          ).map(([label, address]) => (
            <div className="address-row" key={label}>
              <div>
                <span className="address-label">{label}</span>
                <p
                  className={`public-address ${label.endsWith("4") ? "ipv4-address" : ""}`}
                >
                  {address || "--"}
                </p>
              </div>
              <button
                className="icon-action"
                disabled={!address}
                aria-label={`复制${label} 地址`}
                title={`复制${label} 地址`}
                onClick={() => copyAddress(label, address)}
              >
                {copyMessage === `${label} 已复制` ? (
                  <Check size={16} />
                ) : (
                  <Copy size={16} />
                )}
              </button>
            </div>
          ))}
        </div>
        <section className="needs-attention" aria-label="待处理">
          <header>
            <h2>待处理</h2>
            <div className="toolbar">
              {failed && <span className="tone-warning">状态未更新</span>}
              {issues.length > 3 ? (
                <button
                  className="issue-count has-issues"
                  onClick={() => setShowIssues(true)}
                >
                  查看全部 {issues.length} 项 <ChevronRight size={13} />
                </button>
              ) : snapshot && !failed ? (
                <span
                  className={`issue-count ${issues.length ? "has-issues" : ""}`}
                >
                  {issues.length} 项异常
                </span>
              ) : null}
            </div>
          </header>
          {issues.length ? (
            <div className="issue-list">{issues.slice(0, 3).map(issueRow)}</div>
          ) : (
            <div className="no-issues" role="status">
              {failed ? (
                <>
                  <CircleAlert size={18} />
                  暂时无法读取服务状态，请刷新
                </>
              ) : snapshot ? (
                <>
                  <CircleCheck size={19} className="tone-success" />
                  暂无待处理事项
                </>
              ) : (
                "正在读取服务状态"
              )}
            </div>
          )}
        </section>
      </section>
      {showIssues && (
        <EditorDrawer
          title={`待处理事项（${issues.length}）`}
          onClose={() => setShowIssues(false)}
        >
          <div className="all-issues">
            {issues.length ? (
              issues.map(issueRow)
            ) : (
              <p className="empty-state">暂无待处理事项</p>
            )}
          </div>
        </EditorDrawer>
      )}
      <div className="overview-stats">
        {stats.map(({ label, value, caption, icon: Icon, page, ...rest }) => (
          <button
            className="overview-stat"
            key={label}
            onClick={() => onNavigate(page)}
          >
            <div className="stat-label">
              {label}
              <Icon size={17} />
            </div>
            <div
              className={
                page === "webdav"
                  ? `stat-value service-value tone-${statusTone(webdavState)}`
                  : "stat-value"
              }
            >
              {value}
              {"total" in rest && rest.total !== undefined && (
                <small>/ {rest.total}</small>
              )}
            </div>
            <p>{caption}</p>
          </button>
        ))}
      </div>
      <section className="panel recent-list">
        <header className="panel-header">
          <h2>最近动态</h2>
          <button className="text-button" onClick={() => onNavigate("logs")}>
            全部日志 <ArrowUpRight size={14} />
          </button>
        </header>
        <div className="recent-events">
          {snapshot?.logs.length ? (
            snapshot.logs.map((entry) => (
              <div className="recent-event" key={entry.id}>
                <span
                  className={`event-mark level-${entry.level.toLowerCase()}`}
                >
                  {entry.level.toLowerCase() === "info" ? (
                    <Check size={12} />
                  ) : (
                    <Info size={12} />
                  )}
                </span>
                <strong>{entry.module}</strong>
                <p title={entry.message}>{entry.message}</p>
                <time>{formatSyncTime(entry.time)}</time>
              </div>
            ))
          ) : (
            <div className="empty-state">
              {failed
                ? "暂时无法读取日志"
                : snapshot
                  ? "暂无运行日志"
                  : "正在读取日志"}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
