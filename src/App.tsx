import { useAppUpdates } from "./hooks/useAppUpdates";
import { getVersion } from "@tauri-apps/api/app";
import { pollWhileVisible } from "./lib/visiblePolling";
import { MouseEvent, useEffect, useState } from "react";
import DeviceDdnsPanel from "./components/DeviceDdnsPanel";
import ForwardRulesPanel from "./components/ForwardRulesPanel";
import LogPanel from "./components/LogPanel";
import ReverseProxyPanel from "./components/ReverseProxyPanel";
import RuntimeSettingsPanel from "./components/RuntimeSettingsPanel";
import NetworkOverview from "./components/NetworkOverview";
import SelectionIndicator from "./components/SelectionIndicator";
import {
  ArrowLeftRight,
  ArrowUp,
  FolderOpen,
  LayoutDashboard,
  Minus,
  MonitorSmartphone,
  ScrollText,
  SlidersHorizontal,
  Square,
  Waypoints,
  Workflow,
  X,
} from "lucide-react";
import UpdateConfirmDialog from "./components/UpdateConfirmDialog";
import WebDavPanel from "./components/WebDavPanel";
import {
  closeCurrentWindow,
  currentTauriWindow,
  invokeCommand,
  minimizeCurrentWindow,
  startCurrentWindowDrag,
  toggleMaximizeCurrentWindow,
} from "./lib/tauri";
import type { AppPage, RuntimeStatus, ServiceSummary } from "./types";
import { formatUptime } from "./utils/presentation";
import { useTheme } from "./hooks/useTheme";
import { useWindowChrome } from "./hooks/useWindowChrome";
import { useDeviceInventory } from "./hooks/useDeviceInventory";

const emptyStatus: RuntimeStatus = {
  version: "",
  public_ipv4: "",
  public_ipv6: "",
  ddns_status: "",
  last_update_time: "",
  rule_count: 0,
  enabled_rule_count: 0,
  reverse_proxy_rule_count: 0,
  enabled_reverse_proxy_rule_count: 0,
  uptime: 0,
};

const navigation = [
  {
    id: "overview",
    title: "总览",
    icon: LayoutDashboard,
  },
  { id: "devices", title: "设备与 DDNS", icon: MonitorSmartphone },
  { id: "forward", title: "端口转发", icon: ArrowLeftRight },
  { id: "proxy", title: "反向代理", icon: Workflow },
  { id: "webdav", title: "文件服务", icon: FolderOpen },
  { id: "logs", title: "日志", icon: ScrollText },
] as const;

export default function App() {
  const [statusData, setStatusData] = useState<RuntimeStatus>({
    ...emptyStatus,
  });
  const [page, setPage] = useState<AppPage>("overview");
  const [theme, setTheme] = useTheme();
  const nativeMacChrome = useWindowChrome(theme);
  const [target, setTarget] = useState<ServiceSummary>();
  function navigate(next: AppPage, service?: ServiceSummary) {
    setTarget(service);
    setPage(next);
  }
  const [runtimeAvailable, setRuntimeAvailable] = useState(false);
  const [lastRefresh, setLastRefresh] = useState("");
  const inventory = useDeviceInventory(page === "overview" || page === "devices");
  const deviceSummary = {
    online: inventory.devices.filter((device) => device.online).length,
    total: inventory.devices.length,
    available: inventory.devicesLoaded,
  };
  const [autoStartEnabled, setAutoStartEnabled] = useState(false);
  const [autoStartSaving, setAutoStartSaving] = useState(false);
  const updates = useAppUpdates(statusData.version, () => navigate("settings"));
  const [runtimeError, setRuntimeError] = useState("");

  async function loadRuntimeStatus(allowCached = false) {
    try {
      const data = await invokeCommand<RuntimeStatus>("get_runtime_status", { allowCached });
      setStatusData({ ...emptyStatus, ...data });
      setRuntimeAvailable(true);
      setLastRefresh(new Date().toLocaleTimeString("zh-CN", { hour12: false }));
    } catch {
      setRuntimeAvailable(false);
    }
  }

  useEffect(() => {
    const appWindow = currentTauriWindow();
    if (!appWindow) return;
    // Release history stays readable before the first network status poll.
    void getVersion().then((version) => {
      if (version) setStatusData((data) => data.version ? data : { ...data, version });
    }).catch(() => {});
    let disposed = false;
    let unlisten: (() => void) | undefined;
    async function navigateFromTray() {
      const target = await invokeCommand<AppPage | null>("take_main_page");
      if (!disposed && target) navigate(target);
    }
    void appWindow
      .listen("homenet:navigate", () => {
        void navigateFromTray().catch(console.warn);
      })
      .then((stop) => {
        if (disposed) stop();
        else {
          unlisten = stop;
          void navigateFromTray().catch(console.warn);
        }
      })
      .catch(console.warn);
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  async function loadAutoStart() {
    try {
      setAutoStartEnabled(await invokeCommand<boolean>("get_auto_start"));
    } catch {
      setAutoStartEnabled(false);
    }
  }

  function notifyLogsChanged() {
    window.dispatchEvent(new CustomEvent("homenet:logs-refresh"));
  }

  async function toggleAutoStart(enabled: boolean) {
    const previous = autoStartEnabled;
    setAutoStartEnabled(enabled);
    setAutoStartSaving(true);
    setRuntimeError("");

    try {
      await invokeCommand("set_auto_start", { enabled });
      notifyLogsChanged();
    } catch (error) {
      setAutoStartEnabled(previous);
      setRuntimeError(`设置开机自启动失败：${String(error)}`);
    } finally {
      setAutoStartSaving(false);
    }
  }

  async function startWindowDrag(event: MouseEvent<HTMLElement>) {
    if (event.button !== 0) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest("button, input, select, textarea, a, label")) return;
    try {
      await startCurrentWindowDrag();
    } catch (error) {
      console.warn("启动窗口拖动失败:", error);
    }
  }

  useEffect(() => {
    loadAutoStart();
    const refresh = () => void loadRuntimeStatus(true);
    window.addEventListener("homenet:refresh-status", refresh);

    const stop = pollWhileVisible(() => void loadRuntimeStatus(true), 10000);

    return () => {
      window.removeEventListener("homenet:refresh-status", refresh);
      stop();
    };
  }, []);

  const isMac = /Mac/.test(navigator.platform);
  const windowControls = (
    <div className={`window-controls${isMac ? " window-controls-macos" : ""}`}>
      <button
        className="window-control control-minimize"
        type="button"
        aria-label="最小化"
        onClick={minimizeCurrentWindow}
      >
        <Minus size={14} />
      </button>
      <button
        className="window-control control-maximize"
        type="button"
        aria-label="最大化"
        onClick={toggleMaximizeCurrentWindow}
      >
        <Square size={12} />
      </button>
      <button
        className="window-control control-close"
        type="button"
        aria-label="关闭"
        title="关闭窗口，后台服务继续运行"
        onClick={closeCurrentWindow}
      >
        <X size={14} />
      </button>
    </div>
  );
  const pageContent =
    page === "overview" ? (
      <NetworkOverview
        status={statusData}
        available={runtimeAvailable}
        devices={deviceSummary}
        onNavigate={navigate}
        onRefresh={async () => {
          await Promise.all([loadRuntimeStatus(), inventory.refresh()]);
        }}
      />
    ) : page === "devices" ? (
      <DeviceDdnsPanel inventory={inventory} initialRecord={target?.record_key} />
    ) : page === "forward" ? (
      <ForwardRulesPanel initialRuleId={target?.id.replace(/^forward:/, "")} />
    ) : page === "proxy" ? (
      <ReverseProxyPanel initialRuleId={target?.id.replace(/^proxy:/, "")} />
    ) : page === "webdav" ? (
      <WebDavPanel onOpenProxy={() => navigate("proxy")} />
    ) : page === "logs" ? (
      <LogPanel />
    ) : (
      <RuntimeSettingsPanel
        uptime={statusData.uptime}
        version={statusData.version || "--"}
        autoStartEnabled={autoStartEnabled}
        autoStartSaving={autoStartSaving}
        updates={updates}
        onToggleAutostart={toggleAutoStart}
        theme={theme}
        onThemeChange={setTheme}
      />
    );

  return (
    <div
      className="window-frame"
      data-native-chrome={nativeMacChrome ? "macos" : undefined}
    >
      <header className="titlebar" onMouseDown={startWindowDrag}>
        {isMac && !nativeMacChrome ? windowControls : null}
        <div className="app-brand">
          <Waypoints size={21} aria-hidden="true" />
          <strong>HomeNet</strong>
        </div>
        <nav className="app-navigation" aria-label="主导航">
          <SelectionIndicator selectedIndex={navigation.findIndex((item) => item.id === page)} />
          {navigation.map((item) => (
            <button
              key={item.id}
              type="button"
              aria-label={item.title}
              title={item.title}
              aria-current={page === item.id ? "page" : undefined}
              onClick={() => navigate(item.id)}
            >
              <item.icon size={16} />
              <span>{item.title}</span>
            </button>
          ))}
        </nav>
        <div className="titlebar-actions">
          {updates.available && updates.prefs.badge && (
            <button
              type="button"
              className="chrome-update"
              title={updates.message}
              disabled={updates.busy && updates.activity !== "staging"}
              onClick={() => updates.activity === "staging" ? navigate("settings") : updates.action()}
            >
              <ArrowUp size={13} aria-hidden="true" />
              {updates.activity === "staging" ? "下载中" : updates.available.staged ? "更新就绪" : "更新"}
            </button>
          )}
          <button
            className="chrome-action"
            aria-label="偏好设置"
            title="偏好设置"
            aria-current={page === "settings" ? "page" : undefined}
            onClick={() => navigate("settings")}
          >
            <SlidersHorizontal size={17} />
          </button>
        </div>
        {!isMac ? windowControls : null}
      </header>
      <main className="main-content" key={page}>
        {pageContent}
      </main>
      <footer className="app-footer">
        <span>
          <span
            className={`status-dot ${runtimeAvailable ? "" : "is-muted"}`}
          />
          {runtimeAvailable ? "本机服务已连接" : "本机服务未连接"}
          {lastRefresh ? ` · 最近刷新 ${lastRefresh}` : ""}
        </span>
        <span role="status" title={runtimeError} className="runtime-error">
          {runtimeError}
        </span>
        <span>
          {runtimeAvailable
            ? `已运行 ${formatUptime(statusData.uptime)} · v${statusData.version}`
            : "所有配置保存在本机"}
        </span>
      </footer>
      {updates.dialog && (
        <UpdateConfirmDialog
          mode={updates.dialog.mode}
          update={updates.dialog.update}
          status={statusData}
          after={updates.after}
          showNotes={updates.prefs.when === "before" || updates.dialog.mode !== "install"}
          onQuietToday={updates.quietToday}
          onCancel={updates.close}
          onConfirm={updates.confirm}
        />
      )}
    </div>
  );
}
