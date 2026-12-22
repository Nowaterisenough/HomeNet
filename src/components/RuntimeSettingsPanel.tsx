import { invokeCommand } from "../lib/tauri";
import type { NetworkInterfaceInfo } from "../types";
import { useCloudAccounts } from "./CloudAccountField";
import { useState, useEffect, useId } from "react";
import { ChevronRight, Cloud, Info } from "lucide-react";
import SelectionIndicator from "./SelectionIndicator";
import type { ThemeMode } from "../types";
import { downloadInfo } from "../utils/updateProgress";
import type { AppUpdates } from "../hooks/useAppUpdates";
import { formatUptime } from "../utils/presentation";

const themeOptions = [
  { value: "system", label: "跟随系统" },
  { value: "light", label: "浅色" },
  { value: "dark", label: "深色" },
] as const;
const onOffOptions = [
  { value: false, label: "关闭" },
  { value: true, label: "开启" },
];

function PreferenceRow<T extends string | boolean>({
  label,
  options,
  value,
  onChange,
  disabled,
  help,
}: {
  label: string;
  options: ReadonlyArray<{ value: T; label: string }>;
  value: T;
  onChange: (value: T) => void;
  disabled?: boolean;
  help?: string;
}) {
  const id = useId();
  return (
    <div className="preference-row">
      <dt>
        <span id={id}>{label}</span>
        {help && (
          <details className="preference-help">
            <summary aria-label={`${label}说明`}>
              <Info size={14} />
            </summary>
            <p>{help}</p>
          </details>
        )}
      </dt>
      <dd
        className="preference-segments"
        role="radiogroup"
        aria-labelledby={id}
      >
        <SelectionIndicator
          selectedIndex={options.findIndex((option) => option.value === value)}
        />
        {options.map((option) => (
          <label key={String(option.value)}>
            <input
              type="radio"
              name={id}
              checked={value === option.value}
              disabled={disabled}
              onChange={() => onChange(option.value)}
            />
            <span>{option.label}</span>
          </label>
        ))}
      </dd>
    </div>
  );
}

interface RuntimeSettingsPanelProps {
  concealed: boolean;
  toggleAddresses: () => void;
  onCloudAccounts: () => void;
  uptime: number;
  version: string;
  autoStartEnabled: boolean;
  autoStartSaving: boolean;
  updates: AppUpdates;
  onToggleAutostart: (enabled: boolean) => void;
  theme: ThemeMode;
  onThemeChange: (theme: ThemeMode) => void;
}

export default function RuntimeSettingsPanel({
  concealed,
  toggleAddresses,
  onCloudAccounts,
  uptime,
  version,
  autoStartEnabled,
  autoStartSaving,
  updates,
  onToggleAutostart,
  theme,
  onThemeChange,
}: RuntimeSettingsPanelProps) {
  const {
    activity,
    progress: updateProgress,
    busy: updateBusy,
    available,
    message: updateStatusMessage,
    tone: updateStatusType,
    prefs,
    changePrefs,
  } = updates;
  const { accounts, loaded, error: accountsError } = useCloudAccounts();
  const [minimized, setMinimized] = useState<boolean>();
  const [iface, setIface] = useState<string>();
  const [interfaces, setInterfaces] = useState<NetworkInterfaceInfo[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    const fail = (e: unknown) => setError(String(e));
    invokeCommand<boolean>("get_start_minimized")
      .then(setMinimized)
      .catch(fail);
    invokeCommand<string>("get_ipv6_interface").then(setIface).catch(fail);
    invokeCommand<NetworkInterfaceInfo[]>("list_network_interfaces")
      .then((r) => setInterfaces(r || []))
      .catch(fail);
  }, []);
  async function savePreference(value: boolean | string) {
    setSaving(true);
    setError("");
    try {
      if (typeof value === "boolean") {
        await invokeCommand("set_start_minimized", { enabled: value });
        setMinimized(value);
      } else {
        await invokeCommand("set_ipv6_interface", { interfaceName: value });
        setIface(value);
        window.dispatchEvent(new Event("homenet:refresh-status"));
      }
    } catch (e) {
      setError("保存失败，" + String(e));
    } finally {
      setSaving(false);
    }
  }
  const updateInstalling = activity === "installing" || activity === "staging";
  const restarting = activity === "restarting";
  const updateChecking = activity === "checking";
  const download =
    updateProgress && ["downloading", "retrying"].includes(updateProgress.phase)
      ? downloadInfo(updateProgress)
      : null;
  const updateButtonLabel = updateInstalling
    ? (
        {
          checking: "正在核对",
          downloading: "下载中",
          retrying: "等待重试",
          verifying: "正在校验",
          installing: "正在安装",
        } as const
      )[updateProgress?.phase ?? "checking"]
    : updateChecking
      ? "正在检查"
      : available
        ? available.staged
          ? "重启以更新"
          : "安装更新"
        : "检查更新";

  return (
    <section className="panel runtime-panel">
      <header className="panel-header">
        <h1>偏好设置</h1>
      </header>
      <button className="toCloud" onClick={onCloudAccounts}>
        <Cloud size={18} />
        <b>云服务账号</b>
        <span>
          {accountsError
            ? "读取失败"
            : !loaded
              ? "正在读取"
              : accounts.length
                ? "阿里云 DNS · " + accounts.length + " 个账号"
                : "添加账号"}
        </span>
        <ChevronRight size={15} />
      </button>
      <h2 className="settings-section">通用</h2>
      <dl className="runtime-list">
        <PreferenceRow
          label="外观"
          options={themeOptions}
          value={theme}
          onChange={onThemeChange}
        />
        <PreferenceSwitch
          label="登录时启动"
          checked={autoStartEnabled}
          disabled={autoStartSaving}
          change={onToggleAutostart}
        />
        <PreferenceSwitch
          label="启动时最小化"
          checked={!!minimized}
          disabled={saving || minimized == null}
          change={savePreference}
        />
      </dl>
      {error && (
        <p className="action-error" role="alert">
          {error}
        </p>
      )}
      <h2 className="settings-section">网络</h2>
      <dl className="runtime-list">
        <div>
          <dt>
            <label htmlFor="v6-interface">IPv6 网络接口</label>
          </dt>
          <dd>
            <select
              className="level-select"
              id="v6-interface"
              value={iface ?? ""}
              onChange={(e) => savePreference(e.target.value)}
              disabled={saving || iface == null}
            >
              <option value="">自动选择</option>
              {iface && !interfaces.some((i) => i.name === iface) && (
                <option value={iface}>{iface}（不可用）</option>
              )}
              {interfaces.map((i) => (
                <option key={i.name} value={i.name}>
                  {i.name}
                </option>
              ))}
            </select>
          </dd>
        </div>
        <PreferenceSwitch
          label="隐藏公网地址"
          checked={concealed}
          change={toggleAddresses}
        />
      </dl>
      <h2 className="settings-section">软件更新</h2>
      <dl className="runtime-list">
        <PreferenceSwitch
          label="自动检查更新"
          checked={updates.enabled}
          disabled={updates.saving || updateBusy}
          change={updates.toggleCheck}
        />
        <div className="settings-update-row">
          <dt>版本状态</dt>
          <dd>
            <div className="update-detail">
              <div className="update-line">
                <span
                  role="status"
                  className={`update-message update-${updateStatusType}`}
                >
                  {updateStatusMessage ||
                    (updates.enabled ? "已启用自动检查" : "手动检查")}
                </span>
                {download && (
                  <span className="update-transfer">
                    {download.percent !== undefined && (
                      <strong>{download.percent}%</strong>
                    )}
                    <span>{download.size}</span>
                    {download.rate && <span>{download.rate}</span>}
                  </span>
                )}
              </div>
              {download && (
                <progress
                  aria-label="更新包下载进度"
                  className="update-progress"
                  max={100}
                  value={download.percent}
                />
              )}
            </div>
            {activity === "staging" ? (
              <button
                className="text-button"
                type="button"
                disabled={updates.stopping}
                onClick={updates.cancelDownload}
              >
                {updates.stopping ? "正在取消" : "取消下载"}
              </button>
            ) : (
              <button
                className="text-button"
                type="button"
                disabled={updateBusy}
                onClick={updates.action}
              >
                {updateButtonLabel}
              </button>
            )}
          </dd>
        </div>
        <div>
          <dt>更新内容</dt>
          <dd>
            <button
              className="text-button"
              type="button"
              disabled={version === "--" || activity === "installing"}
              onClick={updates.browse}
            >
              打开
            </button>
          </dd>
        </div>
        <PreferenceRow
          label="何时显示更新内容"
          help="关闭自动展示后，仍可从上方手动查看。"
          options={
            [
              { value: "before", label: "更新前" },
              { value: "after", label: "更新后" },
              { value: "off", label: "关闭" },
            ] as const
          }
          value={prefs.when}
          onChange={(when) => changePrefs({ when })}
        />
        <PreferenceRow
          label="侧栏更新按钮"
          options={onOffOptions}
          value={prefs.badge}
          onChange={(badge) => changePrefs({ badge })}
        />

        <PreferenceRow
          label="检查间隔"
          options={
            [
              { value: "30", label: "30 分钟" },
              { value: "60", label: "1 小时" },
              { value: "360", label: "6 小时" },
              { value: "1440", label: "24 小时" },
            ] as const
          }
          value={prefs.interval}
          disabled={!updates.enabled || updateBusy}
          onChange={(interval) => changePrefs({ interval })}
        />
        <PreferenceRow
          label="更新渠道"
          help="只选正式发布。每日版在 UTC 20:00 选版，稳定版在每周一选择发布已满三天的版本。"
          options={
            [
              { value: "every", label: "每个版本" },
              { value: "daily", label: "每日版" },
              { value: "stable", label: "稳定版" },
            ] as const
          }
          value={prefs.channel}
          disabled={updateBusy}
          onChange={(channel) => changePrefs({ channel })}
        />
        <PreferenceRow
          label="自动下载更新"
          help="每 24 小时最多预下载一次有签名或 SHA-256 的更新。下载完成后不自动安装。"
          options={onOffOptions}
          value={prefs.autoDownload}
          disabled={!updates.enabled || updateBusy}
          onChange={(autoDownload) => changePrefs({ autoDownload })}
        />
      </dl>
      <h2 className="settings-section">关于</h2>
      <dl className="runtime-list">
        <div>
          <dt>运行时长</dt>
          <dd>{formatUptime(uptime)}</dd>
        </div>
        <div>
          <dt>关于 HomeNet</dt>
          <dd className="about-actions">
            <span>{version}</span>
            <button
              className="text-button"
              type="button"
              disabled={updateBusy || autoStartSaving || updates.saving}
              onClick={updates.restart}
            >
              {restarting ? "正在重启" : "重启"}
            </button>
          </dd>
        </div>
      </dl>
    </section>
  );
}

function PreferenceSwitch({
  label,
  checked,
  disabled,
  change,
}: {
  label: string;
  checked: boolean;
  disabled?: boolean;
  change: (v: boolean) => void;
}) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>
        <label className="toggle-switch">
          <input
            type="checkbox"
            aria-label={label}
            checked={checked}
            disabled={disabled}
            onChange={(e) => change(e.target.checked)}
          />
          <span className="toggle-slider" />
        </label>
      </dd>
    </div>
  );
}
