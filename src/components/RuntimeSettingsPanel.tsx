import { useId } from "react";
import { Info } from "lucide-react";
import SelectionIndicator from "./SelectionIndicator";
import type { ThemeMode } from "../types";
import { downloadInfo, type UpdateProgress } from "../utils/updateProgress";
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
  uptime: number;
  version: string;
  autoStartEnabled: boolean;
  autoStartSaving: boolean;
  autoUpdateCheckEnabled: boolean;
  autoUpdateCheckSaving: boolean;
  updateChecking: boolean;
  updateInstalling: boolean;
  updateProgress: UpdateProgress | null;
  updateStatusMessage: string;
  updateStatusType: "normal" | "success" | "error";
  restarting: boolean;
  availableUpdateVersion: string;
  onToggleAutostart: (enabled: boolean) => void;
  onToggleAutoUpdateCheck: (enabled: boolean) => void;
  onUpdateAction: () => void;
  onRestart: () => void;
  theme: ThemeMode;
  onThemeChange: (theme: ThemeMode) => void;
}

export default function RuntimeSettingsPanel({
  uptime,
  version,
  autoStartEnabled,
  autoStartSaving,
  autoUpdateCheckEnabled,
  autoUpdateCheckSaving,
  updateChecking,
  updateInstalling,
  updateProgress,
  updateStatusMessage,
  updateStatusType,
  restarting,
  availableUpdateVersion,
  onToggleAutostart,
  onToggleAutoUpdateCheck,
  onUpdateAction,
  onRestart,
  theme,
  onThemeChange,
}: RuntimeSettingsPanelProps) {
  const updateBusy = updateChecking || updateInstalling || restarting;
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
      : availableUpdateVersion
        ? "安装更新"
        : "检查更新";

  return (
    <section className="panel runtime-panel">
      <header className="panel-header">
        <h1>偏好设置</h1>
      </header>
      <dl className="runtime-list">
        <PreferenceRow
          label="主题外观"
          options={themeOptions}
          value={theme}
          onChange={onThemeChange}
        />
        <PreferenceRow
          label="开机自动启动"
          options={onOffOptions}
          value={autoStartEnabled}
          disabled={autoStartSaving}
          onChange={onToggleAutostart}
        />
        <PreferenceRow
          label="自动检查更新"
          help="每 6 小时检查新版本，安装前由你确认。"
          options={onOffOptions}
          value={autoUpdateCheckEnabled}
          disabled={autoUpdateCheckSaving}
          onChange={onToggleAutoUpdateCheck}
        />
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
              disabled={updateBusy || autoStartSaving || autoUpdateCheckSaving}
              onClick={onRestart}
            >
              {restarting ? "正在重启" : "重启"}
            </button>
          </dd>
        </div>
        <div className="settings-update-row">
          <dt>检查更新</dt>
          <dd>
            <div className="update-detail">
              <div className="update-line">
                <span
                  role="status"
                  className={`update-message update-${updateStatusType}`}
                >
                  {updateStatusMessage}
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
            <button
              className="text-button"
              type="button"
              disabled={updateBusy}
              onClick={onUpdateAction}
            >
              {updateButtonLabel}
            </button>
          </dd>
        </div>
      </dl>
    </section>
  );
}
