import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  ArrowLeftRight,
  Eye,
  EyeOff,
  Plus,
  ChevronDown,
  ShieldAlert,
  Check,
  ChevronRight,
  CircleCheck,
  CircleAlert,
  Cloud,
  Copy,
  FolderOpen,
  MonitorSmartphone,
  RefreshCw,
  Workflow,
} from "lucide-react";
import { pollWhileVisible } from "../lib/visiblePolling";
import { invokeCommand } from "../lib/tauri";
import type {
  Navigate,
  LogEntry,
  AppPage,
  RuntimeStatus,
  ServiceOverview,
} from "../types";
import { formatUptime } from "../utils/presentation";
import { relativeTime, formatSyncTime } from "../utils/time";
import {
  serviceIssues,
  issueDescription,
  repairKind,
  serviceAction,
} from "../utils/serviceHealth";
import { useServiceActions } from "./ServiceActions";
import NetworkGlobe from "./NetworkGlobe";

import PageHeading from "./PageHeading";
import EditorDrawer from "./EditorDrawer";

interface NetworkOverviewProps {
  status: RuntimeStatus;
  available: boolean;
  devices: { online: number; total: number; available: boolean };
  onNavigate: Navigate;
  concealed: boolean;
  onToggleAddresses: () => void;
  lastRefresh: number;
  onRefresh: () => Promise<void>;
}

const labels: Partial<Record<AppPage, string>> = {
  devices: "DDNS",
  forward: "端口转发",
  proxy: "反向代理",
  webdav: "文件服务",
};

export default function NetworkOverview({
  lastRefresh,
  concealed,
  onToggleAddresses,
  status,
  available,
  devices,
  onNavigate,
  onRefresh,
}: NetworkOverviewProps) {
  const [menu, setMenu] = useState(false);
  const { open, showLog } = useServiceActions();
  const foot = useRef<HTMLDivElement>(null);
  const fromY = useRef<number>();
  const lastEvent = useRef<string>();
  useEffect(() => {
    if (!menu) return;
    const close = (e: PointerEvent) => {
      if (!(e.target as HTMLElement).closest(".create-menu")) setMenu(false);
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenu(false);
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", escape);
    };
  }, [menu]);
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
        fromY.current = foot.current?.getBoundingClientRect().top;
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
  useLayoutEffect(() => {
    const el = foot.current;
    if (!el || !snapshot) return;
    const eventId = snapshot.logs[0]?.id;
    if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
      const delta = (fromY.current ?? 0) - el.getBoundingClientRect().top;
      if (
        fromY.current &&
        lastEvent.current !== undefined &&
        Math.abs(delta) > 1
      )
        el.animate(
          [{ transform: "translateY(" + delta + "px)" }, { transform: "none" }],
          { duration: 480, easing: "cubic-bezier(.17,.82,.28,1)" },
        );
      if (
        eventId &&
        lastEvent.current !== undefined &&
        lastEvent.current !== eventId
      )
        el.querySelector(".event-link")?.animate(
          [
            { opacity: 0, transform: "translateY(-9px)" },
            { opacity: 1, transform: "none" },
          ],
          { duration: 450, easing: "ease-out" },
        );
    }
    lastEvent.current = eventId ?? "";
    fromY.current = undefined;
  }, [snapshot]);
  function issueRow({ service, tone }: (typeof issues)[number]) {
    const cert = repairKind(service) === "cert";
    const reason = issueDescription(service);
    return (
      <button
        key={service.id}
        className="problem"
        title={service.detail + " · " + service.status}
        onClick={() => {
          setShowIssues(false);
          open(service);
        }}
      >
        <span className={"problem-icon tone-" + tone}>
          {cert ? <ShieldAlert size={18} /> : <CircleAlert size={18} />}
        </span>
        <span className="subject">
          <b className="clip">{service.name}</b>
          <small>{labels[service.page]}</small>
        </span>
        <span className="reason clip">{reason}</span>
        <span className="btn btn-secondary">{serviceAction(service)}</span>
      </button>
    );
  }
  const web = services.find((s) => s.page === "webdav");
  const ruleCounts = (page: AppPage) => {
    const all = services.filter((s) => s.page === page);
    const enabled = all.filter((s) => s.enabled);
    const normal = enabled.filter((s) => s.status === "正常").length;
    return {
      value: enabled.length
        ? (normal === enabled.length
            ? String(normal)
            : normal + " / " + enabled.length) + " 条运行中"
        : all.length
          ? "已全部停用"
          : "暂无规则",
      detail:
        "共 " +
        all.length +
        " 条 · " +
        enabled.length +
        " 条启用 · " +
        issues.filter((i) => i.service.page === page).length +
        " 条异常",
    };
  };
  const items = [
    {
      page: "devices",
      icon: MonitorSmartphone,
      value:
        (devices.available
          ? (devices.online === devices.total
              ? String(devices.online)
              : devices.online + " / " + devices.total) + " 台在线"
          : "设备未更新") +
        " · " +
        (snapshot?.binding_count ?? 0) +
        " 条绑定",
      detail:
        devices.total -
        devices.online +
        " 台离线 · " +
        (snapshot?.enabled_binding_count ?? 0) +
        " 条绑定已启用",
    },
    { page: "forward", icon: ArrowLeftRight, ...ruleCounts("forward") },
    { page: "proxy", icon: Workflow, ...ruleCounts("proxy") },
    {
      page: "webdav",
      icon: FolderOpen,
      value:
        (web?.status.startsWith("异常")
          ? "异常"
          : web?.status === "运行中"
            ? "WebDAV"
            : web?.status || "未获取") +
        " · " +
        (snapshot?.enabled_account_count ?? 0) +
        " 个账号",
      detail: web?.detail,
    },
  ] as const;
  const addresses = [ipv4, ipv6];
  const shown = (ip: string) =>
    concealed && ip ? "•••• •••• ••••" : ip || "—";
  function displayLog(entry: LogEntry) {
    if (!concealed) return entry;
    const hide = (s: string) =>
      addresses.reduce((v, ip) => (ip ? v.split(ip).join("••••") : v), s);
    return { ...entry, message: hide(entry.message) };
  }
  return (
    <div className="overview-page">
      <PageHeading
        title="网络总览"
        actions={
          <>
            <button
              className="status-refresh"
              disabled={refreshing}
              aria-label="刷新状态"
              title="刷新状态"
              onClick={refresh}
            >
              {refreshing
                ? "正在刷新"
                : lastRefresh
                  ? relativeTime(lastRefresh) + "更新"
                  : "刷新状态"}
              <RefreshCw size={15} className={refreshing ? "spinning" : ""} />
            </button>
            <div className="create-menu">
              <button
                className="btn btn-primary"
                aria-expanded={menu}
                onClick={() => setMenu((v) => !v)}
              >
                <Plus size={15} />
                新建
                <ChevronDown size={13} />
              </button>
              {menu && (
                <div className="mini-menu">
                  <button
                    onClick={() => {
                      setMenu(false);
                      onNavigate("devices", { create: true });
                    }}
                  >
                    <Cloud size={16} />
                    新增 DDNS 绑定
                  </button>
                  <button
                    onClick={() => {
                      setMenu(false);
                      onNavigate("forward", { create: true });
                    }}
                  >
                    <ArrowLeftRight size={16} />
                    新增端口转发
                  </button>
                  <button
                    onClick={() => {
                      setMenu(false);
                      onNavigate("proxy", { create: true });
                    }}
                  >
                    <Workflow size={16} />
                    新增反向代理
                  </button>
                </div>
              )}
            </div>
          </>
        }
      />
      <section className="network-hero" aria-label="公网地址">
        <NetworkGlobe refreshing={refreshing} />
        <div className="connection-state">
          <i className={"status-dot" + (ipv4 || ipv6 ? "" : " is-muted")} />
          <b>
            {ipv4 && ipv6
              ? "双栈网络"
              : ipv4
                ? "IPv4 网络"
                : ipv6
                  ? "IPv6 网络"
                  : available
                    ? "未获取公网地址"
                    : "等待网络状态"}
          </b>
          <button
            type="button"
            aria-label={concealed ? "显示地址" : "隐藏地址"}
            title={concealed ? "显示地址" : "隐藏地址"}
            onClick={(e) => {
              const block = e.currentTarget
                .closest(".network-hero")
                ?.querySelector(".addresses");
              onToggleAddresses();
              if (!matchMedia("(prefers-reduced-motion: reduce)").matches)
                block?.animate(
                  [
                    { opacity: 0.25, filter: "blur(4px)" },
                    { opacity: 1, filter: "blur(0px)" },
                  ],
                  { duration: 300, easing: "ease-out" },
                );
            }}
          >
            {concealed ? <EyeOff size={16} /> : <Eye size={16} />}
          </button>
        </div>
        <div
          className={
            "addresses" + (shown(ipv6).length > 24 ? " long-address" : "")
          }
        >
          {addresses.map((ip, i) => {
            const label = "公网 IPv" + (i ? 6 : 4);
            return (
              <div className="address" key={label}>
                <span>{label}</span>
                <div>
                  <output>{shown(ip)}</output>
                  <button
                    disabled={!ip}
                    title={"复制" + label}
                    aria-label={"复制" + label}
                    onClick={() => copyAddress(label, ip)}
                  >
                    {copyMessage === label + " 已复制" ? (
                      <Check size={16} />
                    ) : (
                      <Copy size={15} />
                    )}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </section>
      {issues.length ? (
        <section>
          <div className="titleLine">
            <h2>待处理</h2>
            <span className="count">{issues.length}</span>
            {failed && <small className="tone-warning">状态未更新</small>}
            {issues.length > 2 && (
              <button
                className="text-button"
                onClick={() => setShowIssues(true)}
              >
                查看全部
                <ChevronRight size={14} />
              </button>
            )}
          </div>
          <div className="panel">{issues.slice(0, 2).map(issueRow)}</div>
        </section>
      ) : (
        <div className="panel healthy" role="status">
          {failed ? (
            <>
              <CircleAlert className="tone-warning" size={18} />
              无法读取服务状态，请刷新
            </>
          ) : !snapshot ? (
            "正在读取服务状态"
          ) : services.some((s) => s.enabled) ? (
            <>
              <CircleCheck size={18} className="tone-success" />
              {services
                .filter((s) => s.enabled)
                .every((s) =>
                  /正常|运行中|成功|已同步|无需更新|未变化|已更新|已新增/.test(
                    s.status,
                  ),
                )
                ? "已启用的服务均正常"
                : "暂无待处理事项"}
              {available && (
                <span className="subtle">
                  已运行 {formatUptime(status.uptime)}
                </span>
              )}
            </>
          ) : (
            "暂无已启用的服务"
          )}
        </div>
      )}
      <div ref={foot} className="overview-foot">
        <section>
          <div className="titleLine">
            <h2>服务状态</h2>
          </div>
          <div className="panel">
            {items.map(({ page, icon: Icon, value, detail }) => (
              <button
                key={page}
                className="service-link"
                title={detail}
                onClick={() => onNavigate(page)}
              >
                <Icon size={17} />
                {page === "devices" ? "设备与 DDNS" : labels[page]}
                <span className="clip">{snapshot ? value : "—"}</span>
                <ChevronRight size={14} />
              </button>
            ))}
          </div>
        </section>
        <section>
          <div className="titleLine">
            <h2>最近动态</h2>
            <button className="text-button" onClick={() => onNavigate("logs")}>
              全部日志
              <ChevronRight size={14} />
            </button>
          </div>
          <div className="panel recent-feed">
            {snapshot?.logs.length ? (
              snapshot.logs.map(displayLog).map((entry) => (
                <button
                  className="event-link"
                  key={entry.id}
                  onClick={() => showLog(entry)}
                  title={entry.module + " · " + entry.message}
                >
                  <i className={"event-dot " + entry.level.toLowerCase()} />
                  <span className="clip">{entry.message}</span>
                  <time title={formatSyncTime(entry.time)}>
                    {relativeTime(entry.time)}
                  </time>
                </button>
              ))
            ) : (
              <p className="noLinks">{failed ? "无法读取动态" : "暂无动态"}</p>
            )}
          </div>
        </section>
      </div>
      {showIssues && (
        <EditorDrawer
          title={"待处理（" + issues.length + "）"}
          onClose={() => setShowIssues(false)}
          wide
        >
          {issues.map(issueRow)}
        </EditorDrawer>
      )}
      {copyMessage && (
        <div role="status" className="overview-toast">
          {copyMessage}
        </div>
      )}
    </div>
  );
}
