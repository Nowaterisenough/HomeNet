import { Channel } from "@tauri-apps/api/core";
import type { UpdateProgress } from "./utils/updateProgress";
import { pollWhileVisible } from "./lib/visiblePolling";
import { MouseEvent, useEffect, useRef, useState } from "react";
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
import type { AppPage, AppUpdateResult, RuntimeStatus, ServiceSummary } from "./types";
import { formatUptime } from "./utils/presentation";
import { useTheme } from "./hooks/useTheme";
import { useWindowChrome } from "./hooks/useWindowChrome";
import { useDeviceInventory } from "./hooks/useDeviceInventory";
import { operationError } from "./utils/errors";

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

const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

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
  const [autoUpdateCheckEnabled, setAutoUpdateCheckEnabled] = useState(false);
  const [pendingAutoUpdateCheck, setPendingAutoUpdateCheck] = useState<boolean | null>(null);
  const [updateChecking, setUpdateChecking] = useState(false);
  const [updateInstalling, setUpdateInstalling] = useState(false);
  const [updateProgress, setUpdateProgress] = useState<UpdateProgress | null>(null);
  const [restarting, setRestarting] = useState(false);
  const [availableUpdate, setAvailableUpdate] =
    useState<AppUpdateResult | null>(null);
  const [updateToConfirm, setUpdateToConfirm] =
    useState<AppUpdateResult | null>(null);
  const [updateStatusMessage, setUpdateStatusMessage] = useState("");
  const [updateStatusType, setUpdateStatusType] = useState<
    "normal" | "success" | "error"
  >("normal");
  const [runtimeError, setRuntimeError] = useState("");
  const updateBusyRef = useRef(false);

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

  async function loadAutoUpdateCheck() {
    try {
      setAutoUpdateCheckEnabled(
        await invokeCommand<boolean>("get_auto_update_check"),
      );
    } catch {
      setAutoUpdateCheckEnabled(false);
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

  async function toggleAutoUpdateCheck(enabled: boolean) {
    setPendingAutoUpdateCheck(enabled);

    try {
      await invokeCommand("set_auto_update_check", { enabled });
      setAutoUpdateCheckEnabled(enabled);
      notifyLogsChanged();
    } catch (error) {
      setUpdateStatusMessage(`设置自动检查更新失败：${String(error)}`);
      setUpdateStatusType("error");
    } finally {
      setPendingAutoUpdateCheck(null);
    }
  }

  async function checkAppUpdate(): Promise<AppUpdateResult | null> {
    if (updateBusyRef.current) return null;
    updateBusyRef.current = true;
    setUpdateChecking(true);
    setUpdateStatusType("normal");
    setUpdateStatusMessage("正在检查更新");

    try {
      const result = await invokeCommand<AppUpdateResult>("check_app_update");
      setAvailableUpdate(result.status === "available" ? result : null);
      setUpdateStatusMessage(result.message);
      setUpdateStatusType(result.status === "up_to_date" ? "success" : "normal");
      notifyLogsChanged();
      return result;
    } catch (error) {
      setUpdateStatusMessage(operationError("检查更新失败", error));
      setUpdateStatusType("error");
      return null;
    } finally {
      setUpdateChecking(false);
      updateBusyRef.current = false;
    }
  }

  async function installAvailableUpdate(update: AppUpdateResult) {
    if (updateBusyRef.current) return;

    updateBusyRef.current = true;
    setUpdateInstalling(true);
    setUpdateProgress(null);
    let listening = true;
    let stage = "检查更新失败";
    setUpdateStatusType("normal");
    setUpdateStatusMessage(
      update.verification === "signed"
        ? `正在下载并验证 ${update.latest_version}`
        : `正在从 GitHub 下载 ${update.latest_version}`,
    );
    try {
      const onProgress = new Channel<UpdateProgress>((event) => {
        if (!listening) return;
        stage = {
          checking: "检查更新失败",
          downloading: "下载更新失败",
          retrying: "下载更新失败",
          verifying: "校验更新失败",
          installing: "安装更新失败",
        }[event.phase];
        setUpdateProgress(event);
        setUpdateStatusMessage(event.message ||
          `正在下载 ${update.latest_version}${event.retry ? "（重试中）" : ""}`);
      });
      const result = await invokeCommand<AppUpdateResult>(
        "install_app_update",
        {
          expectedVersion: update.latest_version,
          onProgress,
        },
      );
      setAvailableUpdate(null);
      setUpdateStatusMessage(result.message);
      setUpdateStatusType("success");
      notifyLogsChanged();
    } catch (error) {
      // The release may have changed or been withdrawn since confirmation.
      setAvailableUpdate(null);
      setUpdateStatusMessage(operationError(stage, error));
      notifyLogsChanged();
      setUpdateStatusType("error");
    } finally {
      listening = false;
      setUpdateProgress(null);
      setUpdateInstalling(false);
      updateBusyRef.current = false;
    }
  }

  function requestUpdateInstallation(update: AppUpdateResult) {
    if (updateBusyRef.current) return;
    setUpdateToConfirm(update);
  }

  async function confirmUpdateInstallation() {
    const update = updateToConfirm;
    if (!update || updateBusyRef.current) return;
    setUpdateToConfirm(null);
    navigate("settings");
    await installAvailableUpdate(update);
  }

  async function handleUpdateAction() {
    if (availableUpdate) {
      requestUpdateInstallation(availableUpdate);
      return;
    }
    const result = await checkAppUpdate();
    if (result?.status === "available") {
      requestUpdateInstallation(result);
    }
  }

  async function restartApp() {
    if (updateBusyRef.current) return;
    updateBusyRef.current = true;
    setRestarting(true);
    setRuntimeError("");
    try {
      await invokeCommand("restart_app");
    } catch (error) {
      setRuntimeError(operationError("重启失败", error));
      setRestarting(false);
      updateBusyRef.current = false;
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
    loadAutoUpdateCheck();
    const refresh = () => void loadRuntimeStatus(true);
    window.addEventListener("homenet:refresh-status", refresh);

    const stop = pollWhileVisible(() => void loadRuntimeStatus(true), 10000);

    return () => {
      window.removeEventListener("homenet:refresh-status", refresh);
      stop();
    };
  }, []);

  useEffect(() => {
    if (!autoUpdateCheckEnabled) return;
    void checkAppUpdate();
    const timer = window.setInterval(
      () => void checkAppUpdate(),
      UPDATE_CHECK_INTERVAL_MS,
    );
    return () => window.clearInterval(timer);
  }, [autoUpdateCheckEnabled]);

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
        autoUpdateCheckEnabled={pendingAutoUpdateCheck ?? autoUpdateCheckEnabled}
        autoUpdateCheckSaving={pendingAutoUpdateCheck !== null}
        updateChecking={updateChecking}
        updateInstalling={updateInstalling}
        updateProgress={updateProgress}
        updateStatusMessage={updateStatusMessage}
        updateStatusType={updateStatusType}
        restarting={restarting}
        onRestart={restartApp}
        availableUpdateVersion={availableUpdate?.latest_version || ""}
        onToggleAutostart={toggleAutoStart}
        onToggleAutoUpdateCheck={toggleAutoUpdateCheck}
        onUpdateAction={handleUpdateAction}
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
          {availableUpdate && (
            <button
              type="button"
              className="chrome-update"
              title={`更新至 ${availableUpdate.latest_version}`}
              disabled={updateChecking || updateInstalling || restarting}
              onClick={() => requestUpdateInstallation(availableUpdate)}
            >
              <ArrowUp size={13} aria-hidden="true" /> 更新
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
      {updateToConfirm ? (
        <UpdateConfirmDialog
          update={updateToConfirm}
          onCancel={() => setUpdateToConfirm(null)}
          onConfirm={confirmUpdateInstallation}
        />
      ) : null}
    </div>
  );
}
