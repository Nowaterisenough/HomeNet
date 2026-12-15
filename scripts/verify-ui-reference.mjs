import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
const missing = [];

const requiredChecks = [
  ["package.json", '"build": "tsc --noEmit -p tsconfig.json && vite build"'],
  ["package.json", '"react"'],
  ["package.json", '"react-dom"'],
  ["package.json", '"lucide-react"'],
  ["package.json", '"@vitejs/plugin-react"'],
  ["vite.config.ts", 'from "@vitejs/plugin-react"'],
  ["vite.config.ts", "plugins: [react()]"],
  ["index.html", '<div id="root"></div>'],
  ["index.html", 'src="/src/main.tsx"'],
  ["src/main.tsx", "ReactDOM.createRoot"],
  ["src/main.tsx", 'from "./App"'],
  ["src/App.tsx", 'from "./components/NetworkOverview"'],
  ["src/App.tsx", 'from "./components/ForwardRulesPanel"'],
  ["src/App.tsx", 'from "./components/DeviceDdnsPanel"'],
  ["src/App.tsx", 'from "./components/ReverseProxyPanel"'],
  ["src/App.tsx", 'from "./components/LogPanel"'],
  ["src/App.tsx", 'from "./components/RuntimeSettingsPanel"'],
  ["src/App.tsx", 'from "./components/UpdateConfirmDialog"'],
  ["src/App.tsx", 'from "./components/WebDavPanel"'],
  ["src/App.tsx", 'invokeCommand<RuntimeStatus>("get_runtime_status", { allowCached })'],
  ["src/hooks/useAppUpdates.ts", 'invokeCommand<AppUpdateResult>("check_app_update",'],
  ["src/hooks/useAppUpdates.ts", 'invokeCommand<AppUpdateResult>("install_app_update",'],
  ["src/hooks/useAppUpdates.ts", 'invokeCommand<AppUpdateResult>("prepare_app_update",'],
  ["src/components/UpdateConfirmDialog.tsx", 'invokeCommand<Feed>("get_release_notes",'],
  ["src/App.tsx", 'useAppUpdates('],
  ["src/App.tsx", 'invokeCommand<boolean>("get_auto_start")'],
  ["src/App.tsx", 'invokeCommand("set_auto_start"'],
  ["src/hooks/useAppUpdates.ts", 'invokeCommand<boolean>("get_auto_update_check")'],
  ["src/hooks/useAppUpdates.ts", 'invokeCommand("set_auto_update_check"'],
  ["src/App.tsx", 'aria-label="主导航"'],
  ["src/hooks/useAppUpdates.ts", "正在检查更新"],
  ["src/hooks/useAppUpdates.ts", "检查更新失败"],
  ["src/types.ts", "export interface AppUpdateResult"],
  ["src/types.ts", '"unavailable"'],
  ["src/components/RuntimeSettingsPanel.tsx", "检查更新"],
  ["src/components/RuntimeSettingsPanel.tsx", "自动检查更新"],
  ["src/components/UpdateConfirmDialog.tsx", 'role="dialog"'],
  ["src/components/UpdateConfirmDialog.tsx", "下载并安装"],
  ["src/components/ForwardRulesPanel.tsx", '"mutate_forward_rules"'],
  ["src/components/ReverseProxyPanel.tsx", '"mutate_reverse_proxy_rules"'],
  ["src-tauri/src/lib.rs", "commands::rules::mutate_forward_rules"],
  ["src-tauri/src/lib.rs", "commands::rules::mutate_reverse_proxy_rules"],
  [
    "src/components/ForwardRulesPanel.tsx",
    'invokeCommand<ForwardRule[]>("list_forward_rules")',
  ],
  [
    "src/components/ForwardRulesPanel.tsx",
    'invokeCommand<ForwardRule>("save_forward_rule"',
  ],
  [
    "src/hooks/useDeviceInventory.ts",
    'invokeCommand<LanDevice[]>("list_lan_devices")',
  ],
  [
    "src/hooks/useDeviceInventory.ts",
    'invokeCommand<DeviceDdnsConfig[]>("list_device_ddns_configs")',
  ],
  [
    "src/components/DeviceDdnsPanel.tsx",
    'invokeCommand("save_device_ddns_config"',
  ],
  [
    "src/components/DeviceDdnsPanel.tsx",
    'invokeCommand("delete_device_ddns_config"',
  ],
  ["src/components/DeviceDdnsPanel.tsx", "function updateIpv6CandidateIndex"],
  ["src/components/DeviceDdnsPanel.tsx", "selectedIpv6Candidate"],
  ["src/components/DeviceDdnsPanel.tsx", "prioritizeEnabledDeviceRows"],
  ["src/components/DeviceDdnsPanel.tsx", "device-status-icons"],
  ["src/components/DeviceDdnsPanel.tsx", "formatSyncTime"],
  ["src/components/DeviceDdnsPanel.tsx", "EditorDrawer"],
  [
    "src/components/ReverseProxyPanel.tsx",
    'invokeCommand<ReverseProxyRule[]>("list_reverse_proxy_rules")',
  ],
  [
    "src/components/ReverseProxyPanel.tsx",
    'invokeCommand<ReverseProxyRule>("save_reverse_proxy_rule"',
  ],
  [
    "src/components/ReverseProxyPanel.tsx",
    'invokeCommand<ReverseProxyRule>("issue_reverse_proxy_certificate"',
  ],
  ["src/components/ReverseProxyPanel.tsx", "匹配域名"],
  ["src/components/ReverseProxyPanel.tsx", "DDNS"],
  ["src/components/ReverseProxyPanel.tsx", "证书配置"],
  [
    "src/components/WebDavPanel.tsx",
    'invokeCommand<WebDavConfigView>("get_webdav_config")',
  ],
  [
    "src/components/WebDavPanel.tsx",
    'invokeCommand<WebDavConfigView>("save_webdav_config"',
  ],
  [
    "src/components/WebDavPanel.tsx",
    'invokeCommand<string | null>("select_webdav_directory")',
  ],
  ["src/components/WebDavPanel.tsx", "Argon2id"],
  [
    "src/components/LogPanel.tsx",
    'invokeCommand<LogChanges>("get_log_changes",',
  ],
  ["src/components/EditorDrawer.tsx", 'aria-modal="true"'],
  [
    "src/components/NetworkOverview.tsx",
    'invokeCommand<ServiceOverview>("get_service_overview")',
  ],
  ["src/lib/tauri.ts", "currentTauriWindow"],
  ["src/styles/global.css", "--titlebar-height"],
  ["src/styles/panels.css", ".modal-backdrop"],
  ["src/styles/panels.css", ".ipv6-candidate-value"],
  ["src/styles/panels.css", ".webdav-panel"],
  ["src-tauri/tauri.conf.json", '"productName": "HomeNet"'],
  ["src-tauri/Info.plist", "NSLocalNetworkUsageDescription"],
  ["src-tauri/tauri.conf.json", '"title": "HomeNet"'],
  ["src-tauri/tauri.conf.json", '"width": 1080'],
  ["src-tauri/tauri.conf.json", '"height": 740'],
  ["src-tauri/tauri.conf.json", '"minWidth": 840'],
  ["src-tauri/tauri.conf.json", '"devUrl": "http://localhost:1420"'],
  ["src-tauri/tauri.conf.json", '"updater"'],
  ["src-tauri/tauri.updater.conf.json", '"createUpdaterArtifacts": true'],
  ["src-tauri/Cargo.toml", 'name = "homenet"'],
  ["src-tauri/Cargo.toml", 'name = "HomeNet"'],
  ["src-tauri/Cargo.toml", "tauri-plugin-updater"],
  ["src-tauri/Cargo.toml", "dav-server"],
  ["src-tauri/Cargo.toml", "argon2"],
  ["src-tauri/src/lib.rs", "commands::create_device_ddns_config"],
  ["src-tauri/src/commands.rs", "release_from_official_page"],
  ["src-tauri/src/commands.rs", "verify_inferred_update_asset"],
  ["src-tauri/src/commands.rs", "install_app_update"],
  ["src-tauri/src/commands.rs", "check_app_update"],
  ["src-tauri/src/commands.rs", "expected_version"],
  ["src-tauri/src/commands.rs", 'option_env!("HOMENET_UPDATER_PUBLIC_KEY")'],
  ["src-tauri/src/commands/rules.rs", "list_reverse_proxy_rules"],
  ["src-tauri/src/commands/rules.rs", "save_reverse_proxy_rule"],
  ["src-tauri/src/commands/rules.rs", "enable_reverse_proxy_rule"],
  ["src-tauri/src/commands.rs", "issue_reverse_proxy_certificate"],
  ["src-tauri/src/commands.rs", "save_webdav_config"],
  ["src-tauri/src/commands.rs", "set_webdav_enabled"],
  ["src-tauri/src/commands.rs", "select_webdav_directory"],
  ["src-tauri/src/certificates.rs", "issue_certificate"],
  ["src-tauri/src/commands.rs", "UPDATE_MANIFEST_URL"],
  ["src-tauri/src/commands.rs", "Verification::Signed"],
  ["src-tauri/src/commands/update_download.rs", "verify_signature(bytes, public_key, signature)"],
  ["src-tauri/src/commands/update_download.rs", "header::RANGE"],
  ["src-tauri/src/commands.rs", "UpdateNetwork::detect().await"],
  ["src/hooks/useAppUpdates.ts", "new Channel<UpdateProgress>"],
  ["src/components/RuntimeSettingsPanel.tsx", "更新包下载进度"],
  ["src-tauri/src/commands.rs", "install_unsigned_app_update"],
  ["src-tauri/src/commands.rs", 'matches!(self.installer, Installer::Signed(..))'],
  ["src-tauri/src/commands.rs", '"github_https"'],
  ["src/components/UpdateConfirmDialog.tsx", 'update?.verification === "signed"'],
  ["src-tauri/src/commands.rs", "clear_macos_application_quarantine"],
  ["src-tauri/src/commands.rs", 'open -n "$APP_PATH"'],
  ["src-tauri/src/commands.rs", "xattr -dr {} {}"],
  ["src-tauri/src/tray.rs", 'const TRAY_TOOLTIP: &str = "HomeNet";'],
  ["src-tauri/src/tray.rs", "TrayIconEvent::DoubleClick"],
  ["src-tauri/src/tray.rs", "TrayIconAction::RestoreMainWindow"],
  ["src-tauri/src/tray.rs", "TrayIconAction::TogglePopover"],
  ["src-tauri/src/tray.rs", "TrayIconAction::ShowContextMenu"],
  [
    "src-tauri/src/tray.rs",
    '#[cfg(not(target_os = "macos"))] let builder = builder.menu(&menu);',
  ],
  ["src-tauri/src/tray.rs", 'tauri::include_image!("icons/tray-icon.png")'],
  ["src-tauri/src/tray.rs", "window.popup_menu(&menu)"],
  ["src-tauri/src/tray.rs", "tauri::WindowEvent::Focused(false)"],
  ["src-tauri/src/tray.rs", 'WebviewUrl::App("index.html?view=tray".into())'],
  ["src/main.tsx", "isTray ? <TrayStatus /> : <App />"],
  [
    "src/components/TrayStatus.tsx",
    'invokeCommand<TraySnapshot>("get_tray_snapshot", { allowCached })',
  ],
  [
    "src/components/TrayStatus.tsx",
    'invokeCommand("open_main_window", { page })',
  ],
  ["src/components/TrayStatus.tsx", 'invokeCommand("quit_app")'],
  ["src/components/TrayStatus.tsx", "if (!active) return"],
  ["src/components/TrayStatus.tsx", 'event.key === "Escape"'],
  ["src-tauri/capabilities/tray.json", '"windows": ["tray-status"]'],
  ["src/hooks/useTheme.ts", 'window.addEventListener("storage", syncTheme)'],
  ["src-tauri/src/config.rs", "pub reverse_proxy_rules: Vec<ReverseProxyRule>"],
  ["src-tauri/src/config.rs", "pub webdav: WebDavConfig"],
  ["src-tauri/src/reverse_proxy.rs", "pub struct ReverseProxyManager"],
  ["src-tauri/src/webdav.rs", "pub struct WebDavManager"],
  ["src-tauri/src/webdav.rs", "DavMethodSet::WEBDAV_RO"],
  ["src-tauri/src/lib.rs", "tauri_plugin_updater::Builder::new().build()"],
  ["src-tauri/src/lib.rs", "reverse_proxy_background_task"],
  ["src-tauri/src/lib.rs", "webdav_background_task"],
];

for (const [file, needle] of requiredChecks) {
  const filePath = join(root, file);
  if (!existsSync(filePath)) {
    missing.push(`${file}: file is missing`);
    continue;
  }

  const content = readFileSync(filePath, "utf8");
  // Match the implementation independently of source formatting.
  if (
    !content
      .replace(/\s+/g, "")
      .replace(/,(?=[)}])/g, "")
      .includes(needle.replace(/\s+/g, ""))
  ) {
    missing.push(`${file}: ${needle}`);
  }
}

const forbiddenChecks = [
  ["package.json", '"vue"'],
  ["package.json", '"vue-tsc"'],
  ["package.json", '"@vitejs/plugin-vue"'],
  ["package.json", '"@lucide/vue"'],
  ["vite.config.ts", "@vitejs/plugin-vue"],
  ["index.html", 'id="app"'],
  ["index.html", 'src="/src/main.ts"'],
  ["src/vite-env.d.ts", "*.vue"],
  ["src/vite-env.d.ts", 'from "vue"'],
  ["src/App.tsx", 'import { Menu } from "lucide-react"'],
  ["src/App.tsx", 'className="menu-button"'],
  ["src/App.tsx", "window.confirm"],
  ["src/styles/global.css", ".menu-button"],
  ["src/components/DeviceDdnsPanel.tsx", "Global Unicast IPv6"],
  ["src/styles/panels.css", ".global-ipv6-hint"],
  [".github/workflows/build.yml", "Read-UpdaterSignature"],
  [".github/workflows/build.yml", "macos_signing_enabled"],
];

for (const [file, needle] of forbiddenChecks) {
  const filePath = join(root, file);
  if (!existsSync(filePath)) {
    continue;
  }

  const content = readFileSync(filePath, "utf8");
  if (content.includes(needle)) {
    missing.push(`${file}: remove stale implementation '${needle}'`);
  }
}

const removedVueFiles = [
  "src/main.ts",
  "src/App.vue",
  "src/components/DdnsPanel.vue",
  "src/components/DeviceDdnsPanel.vue",
  "src/components/ForwardRulesPanel.vue",
  "src/components/LogPanel.vue",
  "src/components/ReverseProxyPanel.vue",
  "src/components/RuntimeSettingsPanel.vue",
  "src/components/StatusCard.vue",
  "src/composables/useDraggableModal.ts",
  "src/assets/vue.svg",
];

for (const file of removedVueFiles) {
  if (existsSync(join(root, file))) {
    missing.push(`${file}: stale Vue file should be removed`);
  }
}

if (missing.length > 0) {
  console.error("Reference UI checks failed:");
  for (const item of missing) {
    console.error(`- Missing ${item}`);
  }
  process.exit(1);
}

console.log("Reference UI checks passed.");
