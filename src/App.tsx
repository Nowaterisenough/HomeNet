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
import CloudAccountsPanel from "./components/CloudAccountsPanel";
import SelectionIndicator from "./components/SelectionIndicator";
import {
  ServiceActions,
  useServiceActions,
  type EditorRequest,
} from "./components/ServiceActions";
import QuickSearch from "./components/QuickSearch";
import {
  ArrowLeftRight,
  ArrowUp,
  FolderOpen,
  LayoutDashboard,
  PanelLeft,
  Search,
  Sun,
  Moon,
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
import type { AppPage, RuntimeStatus, PageTarget } from "./types";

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
  { id: "logs", title: "运行日志", icon: ScrollText },
] as const;

export default function App() {
  const [statusData, setStatusData] = useState<RuntimeStatus>({
    ...emptyStatus,
  });
  const [page, setPage] = useState<AppPage>("overview");
  const [theme, setTheme] = useTheme();
  const nativeMacChrome = useWindowChrome(theme);
  const [target, setTarget] = useState<PageTarget>();
  const [visit, setVisit] = useState(0);
  const [editor, setEditor] = useState<EditorRequest>();
  const [searchOpen, setSearchOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [concealed, setConcealed] = useState(() => {
    try {
      return localStorage.getItem("homenet:conceal") === "1";
    } catch {
      return false;
    }
  });
  const dark =
    theme === "dark" ||
    (theme === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
  function toggleAddresses() {
    setConcealed(!concealed);
    try {
      localStorage.setItem("homenet:conceal", concealed ? "0" : "1");
    } catch {
      /* Private webviews can disable storage. */
    }
  }
  useEffect(() => {
    function searchShortcut(e: KeyboardEvent) {
      if (
        e.key.toLowerCase() === "k" &&
        (e.metaKey || e.ctrlKey) &&
        !document.querySelector('[role="dialog"],dialog[open]')
      ) {
        e.preventDefault();
        setSearchOpen(true);
      }
    }
    window.addEventListener("keydown", searchShortcut);
    return () => window.removeEventListener("keydown", searchShortcut);
  }, []);
  function navigate(next: AppPage, service?: PageTarget) {
    setSearchOpen(false);
    if (
      (service?.create || service?.edit) &&
      ["devices", "proxy", "forward"].includes(next)
    ) {
      setEditor({ page: next, target: service });
      return;
    }
    setEditor(undefined);
    if (service) setVisit((n) => n + 1);
    setTarget(service);
    setPage(next);
  }
  const [runtimeAvailable, setRuntimeAvailable] = useState(false);
  const [lastRefresh, setLastRefresh] = useState(0);
  const inventory = useDeviceInventory(
    page === "overview" || page === "devices" || editor?.page === "devices",
  );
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
      const data = await invokeCommand<RuntimeStatus>("get_runtime_status", {
        allowCached,
      });
      setStatusData({ ...emptyStatus, ...data });
      setRuntimeAvailable(true);
      setLastRefresh(Date.now());
    } catch {
      setRuntimeAvailable(false);
    }
  }

  useEffect(() => {
    const appWindow = currentTauriWindow();
    if (!appWindow) return;
    // Release history stays readable before the first network status poll.
    void getVersion()
      .then((version) => {
        if (version)
          setStatusData((data) => (data.version ? data : { ...data, version }));
      })
      .catch(() => {});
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
    <div
      onMouseDown={startWindowDrag}
      className={`window-controls${isMac ? " window-controls-macos" : ""}`}
    >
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
        lastRefresh={lastRefresh}
        concealed={concealed}
        onToggleAddresses={toggleAddresses}
        status={statusData}
        available={runtimeAvailable}
        devices={deviceSummary}
        onNavigate={navigate}
        onRefresh={async () => {
          await Promise.all([loadRuntimeStatus(), inventory.refresh()]);
        }}
      />
    ) : page === "devices" ? (
      <DeviceDdnsPanel
        inventory={inventory}
        initialRecord={target?.record_key}
      />
    ) : page === "forward" ? (
      <ForwardRulesPanel initialRuleId={target?.id?.replace(/^forward:/, "")} />
    ) : page === "proxy" ? (
      <ReverseProxyPanel initialRuleId={target?.id?.replace(/^proxy:/, "")} />
    ) : page === "webdav" ? (
      <WebDavPanel onOpenProxy={() => navigate("proxy")} />
    ) : page === "logs" ? (
      <LogPanel initialModule={target?.module} />
    ) : page === "cloud" ? (
      <CloudAccountsPanel navigate={navigate} initialId={target?.accountId} />
    ) : (
      <RuntimeSettingsPanel
        onCloudAccounts={() => navigate("cloud")}
        concealed={concealed}
        toggleAddresses={toggleAddresses}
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
    <ServiceActions navigate={navigate}>
      <div
        className={
          "window-frame" +
          (collapsed ? " folded" : "") +
          (isMac ? "" : " custom-controls")
        }
        data-native-chrome={nativeMacChrome ? "macos" : undefined}
      >
        <aside className="sidebar">
          <header className="titlebar" onMouseDown={startWindowDrag}>
            {isMac && !nativeMacChrome ? windowControls : null}
            <button
              className="chrome-action fold-trigger"
              type="button"
              onClick={() => setCollapsed(!collapsed)}
              aria-label={collapsed ? "展开侧栏" : "收起侧栏"}
              title={collapsed ? "展开侧栏" : "收起侧栏"}
            >
              <PanelLeft size={17} />
            </button>
          </header>
          <div className="app-brand" onMouseDown={startWindowDrag}>
            <Waypoints size={21} aria-hidden="true" />
            <strong>HomeNet</strong>
          </div>
          <button
            className="search-trigger"
            type="button"
            aria-label="搜索"
            title="搜索设备、规则或账号"
            onClick={() => setSearchOpen(true)}
          >
            <Search size={15} />
            <span>搜索</span>
            <kbd>{isMac ? "⌘ K" : "Ctrl K"}</kbd>
          </button>
          <nav className="app-navigation" aria-label="主导航">
            <SelectionIndicator
              vertical
              selectedIndex={navigation.findIndex((n) => n.id === page)}
            />
            {navigation.map((item) => (
              <button
                key={item.id}
                type="button"
                aria-label={item.title}
                title={item.title}
                aria-current={page === item.id ? "page" : undefined}
                onClick={() => navigate(item.id)}
              >
                <item.icon size={18} />
                <span>{item.title}</span>
              </button>
            ))}
          </nav>
          <div className="side-bottom">
            {runtimeError && (
              <p className="runtime-error" role="alert" title={runtimeError}>
                {runtimeError}
              </p>
            )}
            {!runtimeAvailable && (
              <p className="runtime-offline">本机服务未连接</p>
            )}
            {updates.available && updates.prefs.badge && (
              <button
                type="button"
                className="chrome-update"
                title={updates.message}
                disabled={updates.busy && updates.activity !== "staging"}
                onClick={() =>
                  updates.activity === "staging"
                    ? navigate("settings")
                    : updates.action()
                }
              >
                <ArrowUp size={13} aria-hidden="true" />
                {updates.activity === "staging"
                  ? "下载中"
                  : updates.available.staged
                    ? "更新就绪"
                    : "更新"}
              </button>
            )}
            <div className="titlebar-actions">
              <button
                className="settings-link"
                aria-label="偏好设置"
                title="偏好设置"
                aria-current={
                  page === "settings" || page === "cloud" ? "page" : undefined
                }
                onClick={() => navigate("settings")}
              >
                <SlidersHorizontal size={17} />
                <span>偏好设置</span>
              </button>
              <button
                className="chrome-action"
                type="button"
                onClick={() => setTheme(dark ? "light" : "dark")}
                aria-label={dark ? "切换至浅色" : "切换至深色"}
                title={dark ? "切换至浅色" : "切换至深色"}
              >
                {dark ? <Sun size={17} /> : <Moon size={17} />}
              </button>
            </div>
          </div>
        </aside>
        <div className="workspace">
          {!isMac ? windowControls : null}
          <main
            className="main-content"
            key={page + visit}
            onMouseDown={(e) => {
              if (
                (e.target as HTMLElement).closest(
                  ".page-heading,.runtime-panel > header",
                )
              )
                void startWindowDrag(e);
            }}
          >
            {pageContent}
          </main>
        </div>
        {editor && (
          <OverlayEditor
            request={editor}
            inventory={inventory}
            close={() => setEditor(undefined)}
          />
        )}
        {searchOpen && (
          <QuickSearch
            page={page}
            inventory={inventory}
            pages={[...navigation, { id: "settings", title: "偏好设置" }]}
            navigate={navigate}
            onClose={() => setSearchOpen(false)}
          />
        )}
        {updates.dialog && (
          <UpdateConfirmDialog
            mode={updates.dialog.mode}
            update={updates.dialog.update}
            status={statusData}
            after={updates.after}
            showNotes={
              updates.prefs.when === "before" ||
              updates.dialog.mode !== "install"
            }
            onQuietToday={updates.quietToday}
            onCancel={updates.close}
            onConfirm={updates.confirm}
          />
        )}
      </div>
    </ServiceActions>
  );
}

function OverlayEditor({
  request,
  inventory,
  close,
}: {
  request: EditorRequest;
  inventory: ReturnType<typeof useDeviceInventory>;
  close: () => void;
}) {
  const { notify } = useServiceActions();
  const { page, target } = request;
  function onDismiss(message?: string) {
    close();
    if (message) {
      notify(message);
      window.dispatchEvent(new Event("homenet:rules-changed"));
    }
  }
  const props = { create: target.create, edit: target.edit, onDismiss };
  if (page === "devices")
    return (
      <DeviceDdnsPanel
        {...props}
        initialRecord={target.record_key}
        accountId={target.accountId}
        inventory={inventory}
      />
    );
  if (page === "proxy")
    return (
      <ReverseProxyPanel
        {...props}
        initialRuleId={target.id?.replace(/^proxy:/, "")}
        accountId={target.accountId}
      />
    );
  return (
    <ForwardRulesPanel
      {...props}
      initialRuleId={target.id?.replace(/^forward:/, "")}
    />
  );
}
