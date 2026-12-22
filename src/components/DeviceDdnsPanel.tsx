import BindingList from "./BindingList";
import type { CloseEditor } from "./ServiceActions";
import CloudAccountField from "./CloudAccountField";
import { ChangeEvent, useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Cloud,
  Globe,
  Monitor,
  Info,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Wifi,
  WifiOff,
  Zap,
} from "lucide-react";
import EditorDrawer from "./EditorDrawer";
import ConfirmAction from "./ConfirmAction";
import { ddnsIssue } from "../utils/serviceHealth";
import PageHeading from "./PageHeading";
import CreateDdnsBindingDialog from "./CreateDdnsBindingDialog";
import {
  defaultDeviceDdnsConfig as defaultConfig,
  ddnsBindingKey,
  ddnsRecordKey,
} from "../utils/ddns";
import { statusTone } from "../utils/presentation";
import {
  availableIpsForRecordType,
  configuredIpForConfig,
  currentIpForConfig,
  ddnsDeviceEntries,
  offlineDdnsResult,
  recordTypeForConfig,
  uniqueStrings,
} from "../utils/ddnsDevices";
import { invokeCommand } from "../lib/tauri";
import type { DeviceDdnsConfig, LanDevice } from "../types";
import { formatSyncTime } from "../utils/time";
import type { DeviceInventory } from "../hooks/useDeviceInventory";
import {
  deviceRowId,
  isGeneratedLocalMachineConfig,
  matchingDeviceForConfig,
  withBoundDevices,
} from "../utils/devices";

interface DeviceDdnsPanelProps {
  inventory: DeviceInventory;
  onDismiss?: CloseEditor;
  create?: boolean;
  edit?: boolean;
  accountId?: string;
  initialRecord?: [string, string, string];
  className?: string;
}

interface DeviceRow {
  id: string;
  name: string;
  nativeName: string;
  mac: string;
  online: boolean;
  configured: boolean;
  enabled: boolean;
  domain: string;
  lastSync: string;
  boundIp: string;
  raw: LanDevice;
  config: DeviceDdnsConfig | null;
  configs: DeviceDdnsConfig[];
}

function displayName(device: LanDevice, index: number): string {
  return device.hostname || device.display_name || `LAN-DEVICE-${index + 1}`;
}

function normalizeConfig(
  data: Partial<DeviceDdnsConfig> | null | undefined,
): DeviceDdnsConfig {
  return {
    ...defaultConfig,
    ...data,
    enabled: data?.enabled ?? defaultConfig.enabled,
    provider: data?.provider || defaultConfig.provider,
    cloud_account_id: data?.cloud_account_id || "",
    domain: data?.domain || "",
    sub_domain: data?.sub_domain || "",
    record_type: data?.record_type?.trim().toUpperCase() === "A" ? "A" : "AAAA",
    ttl: Number(data?.ttl) || defaultConfig.ttl,
    interval_minutes:
      Number(data?.interval_minutes) || defaultConfig.interval_minutes,
    ip_candidate_index: Math.max(
      1,
      Math.floor(Number(data?.ip_candidate_index) || 1),
    ),
    device_id: data?.device_id || "",
    device_mac: data?.device_mac || "",
    device_name: data?.device_name || "",
    selected_ipv6: data?.selected_ipv6 || "",
    selected_ip: data?.selected_ip || data?.selected_ipv6 || "",
    last_update_time: data?.last_update_time || "",
    last_result: data?.last_result || "",
    last_online: data?.last_online ?? defaultConfig.last_online,
  };
}

function selectedIpForDraft(
  config: DeviceDdnsConfig | null,
  device: LanDevice,
): string {
  return (
    currentIpForConfig(config, device) || configuredIpForConfig(config) || "-"
  );
}

function configuredDomain(config: DeviceDdnsConfig | null): string {
  return config?.domain.trim() ? ddnsRecordKey(config)[1] : "-";
}

function mapDdnsDevice(
  {
    device,
    configs: boundConfigs,
    online,
  }: ReturnType<typeof ddnsDeviceEntries>[number],
  index: number,
  preferredBindingKey = "",
): DeviceRow {
  const config =
    boundConfigs.find(
      (config) => ddnsBindingKey(config) === preferredBindingKey,
    ) ??
    boundConfigs.find(
      (item) => item.enabled && ddnsIssue(item.last_result)?.tone === "error",
    ) ??
    boundConfigs[0] ??
    null;
  const nativeName = displayName(device, index);
  const configuredName =
    config && !isGeneratedLocalMachineConfig(config)
      ? config.device_name.trim()
      : "";
  return {
    id: deviceRowId(device),
    name: configuredName || nativeName,
    nativeName,
    mac: device.mac || "-",
    online,
    configured: Boolean(config),
    enabled: boundConfigs.some((config) => config.enabled),
    domain: configuredDomain(config),
    lastSync: formatSyncTime(config?.last_update_time || ""),
    boundIp: config?.last_synced_ip || "",
    raw: device,
    config,
    configs: boundConfigs,
  };
}

function prioritizeEnabledDeviceRows(rows: DeviceRow[]): DeviceRow[] {
  const enabledRows: DeviceRow[] = [];
  const remainingRows: DeviceRow[] = [];

  for (const row of rows) {
    (row.enabled ? enabledRows : remainingRows).push(row);
  }

  return [...enabledRows, ...remainingRows];
}

function buildDdnsRows(
  devices: LanDevice[],
  configs: DeviceDdnsConfig[],
  preferredBindingKey = "",
) {
  return prioritizeEnabledDeviceRows(
    ddnsDeviceEntries(devices, configs).map((entry, index) =>
      mapDdnsDevice(entry, index, preferredBindingKey),
    ),
  );
}

function buildDraft(
  row: DeviceRow,
  configs: DeviceDdnsConfig[],
): DeviceDdnsConfig {
  const existing = row.config;
  const template = existing ?? configs[0] ?? defaultConfig;
  const recordType =
    existing?.record_type?.trim().toUpperCase() === "A" ? "A" : "AAAA";
  const selectedIp = selectedIpForDraft(existing, row.raw);
  const normalizedSelectedIp = selectedIp === "-" ? "" : selectedIp;
  const configuredName =
    existing && !isGeneratedLocalMachineConfig(existing)
      ? existing.device_name
      : "";
  return normalizeConfig({
    ...template,
    enabled: existing?.enabled ?? true,
    device_id: row.raw.id,
    device_mac: row.raw.mac,
    device_name: configuredName || row.name || row.nativeName,
    record_type: recordType,
    ip_candidate_index: Math.max(
      1,
      Math.floor(Number(existing?.ip_candidate_index) || 1),
    ),
    selected_ip: normalizedSelectedIp,
    selected_ipv6: recordType === "AAAA" ? normalizedSelectedIp : "",
    last_update_time: existing?.last_update_time || "",
    last_result: existing?.last_result || "",
    last_online: existing?.last_online ?? false,
    sub_domain: existing?.sub_domain || "",
  });
}

export default function DeviceDdnsPanel({
  inventory,
  initialRecord,
  onDismiss,
  create = false,
  edit = false,
  accountId,
  className = "",
}: DeviceDdnsPanelProps) {
  const devices = inventory.devices;
  const configs = useMemo(
    () => inventory.configs.map(normalizeConfig),
    [inventory.configs],
  );
  const [detailed, setDetailed] = useState(false);
  const [selectedId, setSelectedId] = useState("");
  const pendingRecord = useRef(
    initialRecord ? JSON.stringify(initialRecord) : "",
  );
  const [selectedBindingKey, setSelectedBindingKey] = useState(
    pendingRecord.current,
  );
  const [removal, setRemoval] = useState<DeviceRow | null>(null);
  const [editingRecordKey, setEditingRecordKey] = useState<ReturnType<
    typeof ddnsRecordKey
  > | null>(null);
  const [createDialogOpen, setCreateDialogOpen] = useState(create);
  const [draft, setDraft] = useState<DeviceDdnsConfig | null>(null);
  const [configDialogOpen, setConfigDialogOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const loading = inventory.loading;
  const [mutating, setMutating] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [statusMessage, setStatusMessage] = useState("");
  const [messageType, setMessageType] = useState<"info" | "success" | "error">(
    "info",
  );
  const [page, setPage] = useState(0);
  const lastScan =
    inventory.lastScan === null
      ? ""
      : new Date(inventory.lastScan).toLocaleTimeString("zh-CN", {
          hour12: false,
        });
  const selectionRef = useRef({ selectedId, configDialogOpen });
  selectionRef.current = { selectedId, configDialogOpen };

  const rows = useMemo(
    () => buildDdnsRows(devices, configs, selectedBindingKey),
    [configs, devices, selectedBindingKey],
  );
  const selectedRow = useMemo(
    () => rows.find((row) => row.id === selectedId) ?? null,
    [rows, selectedId],
  );
  const filteredDevices = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    if (!query) return rows;
    return rows.filter((device) =>
      [
        device.name,
        device.nativeName,
        device.mac,
        device.domain,
        ...device.configs.map(configuredDomain),
        device.boundIp,
        ...device.raw.ipv4,
        ...device.raw.ipv6,
        ...device.raw.global_ipv6,
      ].some((value) => value.toLowerCase().includes(query)),
    );
  }, [rows, searchQuery]);
  const pageCount = Math.max(1, Math.ceil(filteredDevices.length / 6));
  const currentPage = Math.min(page, pageCount - 1);
  const visibleDevices = filteredDevices.slice(
    currentPage * 6,
    currentPage * 6 + 6,
  );
  const availableIpOptions = useMemo(() => {
    if (!selectedRow || !draft) return [];
    return availableIpsForRecordType(
      selectedRow.raw,
      recordTypeForConfig(draft),
    );
  }, [draft, selectedRow]);
  const bindingIp =
    selectedRow && currentIpForConfig(selectedRow.config, selectedRow.raw);
  const draftIp = selectedRow && currentIpForConfig(draft, selectedRow.raw);
  const selectedIpv6Candidate = useMemo(() => {
    if (!draft || recordTypeForConfig(draft) !== "AAAA") return "";
    const candidateIndex = Math.max(
      1,
      Math.floor(Number(draft.ip_candidate_index) || 1),
    );
    return availableIpOptions[candidateIndex - 1] || "";
  }, [availableIpOptions, draft]);
  const previewRows = useMemo(() => {
    const domain = draft?.domain.trim() ?? "";
    if (!selectedRow || !domain) return [];
    return [[deviceDisplayNameForDraft(), configuredDomain(draft)]];
  }, [draft, selectedRow]);

  function deviceDisplayNameForDraft(): string {
    if (!selectedRow || !draft) return "";
    return draft.device_name.trim() || selectedRow.nativeName;
  }

  function syncDraftWithSelection(
    nextConfigs = configs,
    nextRows = rows,
    nextSelectedId = selectedId,
  ) {
    const row = nextRows.find((item) => item.id === nextSelectedId) ?? null;
    setDraft(row ? buildDraft(row, nextConfigs) : null);
  }

  async function loadConfigsData(): Promise<DeviceDdnsConfig[]> {
    return (await inventory.refreshConfigs()).map(normalizeConfig);
  }

  async function loadDevices() {
    await inventory.refresh();
  }

  useEffect(() => {
    const selection = selectionRef.current;
    if (pendingRecord.current && inventory.configError && !configs.length) {
      onDismiss?.(inventory.configError);
      return;
    }
    if (pendingRecord.current && inventory.configsLoaded) {
      const index = rows.findIndex((row) =>
        row.configs.some(
          (config) => ddnsBindingKey(config) === pendingRecord.current,
        ),
      );
      if (index < 0 && onDismiss) {
        onDismiss("未找到对应的 DDNS 绑定");
        return;
      }
      pendingRecord.current = "";
      if (index !== -1) {
        const match = rows[index];
        setPage(Math.floor(index / 6));
        setSelectedId(match.id);
        setDraft(buildDraft(match, configs));
        if (edit) {
          selectionRef.current = {
            selectedId: match.id,
            configDialogOpen: true,
          };
          openConfigDialog(match);
        }
        return;
      }
    }
    const current = rows.find((row) => row.id === selection.selectedId);
    const next =
      selection.configDialogOpen && current
        ? current
        : (visibleDevices.find((row) => row.id === selection.selectedId) ??
          visibleDevices[0] ??
          null);
    setSelectedId(next?.id ?? "");
    if (!selection.configDialogOpen) {
      setSelectedBindingKey(next?.config ? ddnsBindingKey(next.config) : "");
      setDraft(next ? buildDraft(next, configs) : null);
    } else if (!current) {
      onDismiss?.("设备或绑定已变更");
      setConfigDialogOpen(false);
      setEditingRecordKey(null);
      setDraft(next ? buildDraft(next, configs) : null);
    }
  }, [
    rows,
    configs,
    currentPage,
    searchQuery,
    inventory.configsLoaded,
    inventory.configError,
  ]);

  function selectRow(row: DeviceRow) {
    setSelectedId(row.id);
    setSelectedBindingKey(row.config ? ddnsBindingKey(row.config) : "");
    if (!configDialogOpen) {
      setDraft(buildDraft(row, configs));
    }
  }

  function openConfigDialog(row: DeviceRow) {
    setStatusMessage("");
    setSelectedId(row.id);
    setSelectedBindingKey(row.config ? ddnsBindingKey(row.config) : "");
    if (!row.config) {
      setCreateDialogOpen(true);
      return;
    }
    setEditingRecordKey(ddnsRecordKey(row.config));
    setDraft(buildDraft(row, configs));
    setConfigDialogOpen(true);
  }

  function closeConfigDialog() {
    onDismiss?.();
    setConfigDialogOpen(false);
    setEditingRecordKey(null);
    syncDraftWithSelection();
  }

  function notifyDataChanged() {
    window.dispatchEvent(new CustomEvent("homenet:logs-refresh"));
    window.dispatchEvent(new CustomEvent("homenet:refresh-status"));
  }

  function validateDraft(requireEnabled: boolean): string {
    if (!selectedRow || !draft) return "请选择要配置的 DDNS 设备";
    if (!selectedRow.raw.mac.trim()) return "绑定设备必须有 MAC 地址";
    if (requireEnabled && !draft.enabled) return "请先启用同步";
    if (requireEnabled && !draftIp) return "设备离线，等待上线后再同步";
    if (!draft.cloud_account_id) {
      return "请选择阿里云账号";
    }
    if (!draft.domain.trim()) return "请填写主域名";
    if (!["A", "AAAA"].includes(draft.record_type.trim().toUpperCase())) {
      return "记录类型仅支持 A 或 AAAA";
    }
    if (
      availableIpOptions.length > 0 &&
      draft.record_type.trim().toUpperCase() === "AAAA"
    ) {
      const candidateIndex = Math.max(
        1,
        Math.floor(Number(draft.ip_candidate_index) || 1),
      );
      if (candidateIndex > availableIpOptions.length) {
        return `当前只有 ${availableIpOptions.length} 个可用于 DDNS 的公网 IPv6 候选`;
      }
    }
    if (draft.sub_domain.trim().includes(","))
      return "每条绑定请填写一个子域名";
    return "";
  }

  function buildPayload(): DeviceDdnsConfig | null {
    if (!selectedRow || !draft) return null;
    const recordType =
      draft.record_type.trim().toUpperCase() === "A" ? "A" : "AAAA";
    const candidateIndex = Math.max(
      1,
      Math.floor(Number(draft.ip_candidate_index) || 1),
    );
    const selectedIp = draftIp || configuredIpForConfig(draft);
    return {
      ...draft,
      provider: draft.provider || defaultConfig.provider,
      sub_domain: draft.sub_domain.trim(),
      record_type: recordType,
      ttl: Number(draft.ttl) || defaultConfig.ttl,
      interval_minutes:
        Number(draft.interval_minutes) || defaultConfig.interval_minutes,
      ip_candidate_index: candidateIndex,
      device_id: selectedRow.raw.id,
      device_mac: selectedRow.raw.mac,
      device_name: deviceDisplayNameForDraft(),
      selected_ip: selectedIp,
      selected_ipv6: recordType === "AAAA" ? selectedIp : "",
    };
  }

  async function saveSelectedConfig(
    showSuccess = true,
  ): Promise<DeviceDdnsConfig | null> {
    const error = validateDraft(false);
    if (error) {
      setStatusMessage(error);
      setMessageType("error");
      return null;
    }

    const payload = buildPayload();
    if (!payload) return null;

    setMutating(true);
    try {
      await invokeCommand("save_device_ddns_config", {
        config: payload,
        originalRecordKey: configDialogOpen
          ? editingRecordKey
          : selectedRow?.config
            ? ddnsRecordKey(selectedRow.config)
            : null,
      });
      if (configDialogOpen) setEditingRecordKey(ddnsRecordKey(payload));
      const nextConfigs = await loadConfigsData();
      const nextKey = ddnsBindingKey(payload);
      setSelectedBindingKey(nextKey);
      const nextRows = buildDdnsRows(devices, nextConfigs, nextKey);
      syncDraftWithSelection(nextConfigs, nextRows);
      if (showSuccess) {
        onDismiss?.("绑定已保存");
        setStatusMessage("设备 DDNS 绑定已保存");
        setMessageType("success");
        setConfigDialogOpen(false);
        setEditingRecordKey(null);
      }
      notifyDataChanged();
      return payload;
    } catch (error) {
      setStatusMessage(`保存设备 DDNS 绑定失败：${String(error)}`);
      setMessageType("error");
      return null;
    } finally {
      setMutating(false);
      window.setTimeout(() => setStatusMessage(""), 4200);
    }
  }

  async function unbindDevice(row: DeviceRow) {
    setMutating(true);
    try {
      await invokeCommand("delete_device_ddns_config", {
        deviceId: row.raw.id,
        deviceMac: row.raw.mac,
        recordKey: row.config ? ddnsRecordKey(row.config) : null,
      });
      const nextConfigs = await loadConfigsData();
      const nextRows = buildDdnsRows(devices, nextConfigs, selectedBindingKey);
      syncDraftWithSelection(
        nextConfigs,
        nextRows,
        selectedId === row.id ? row.id : selectedId,
      );
      setConfigDialogOpen(false);
      onDismiss?.("已解除绑定");
      setStatusMessage("设备 DDNS 绑定已解除");
      setMessageType("success");
      notifyDataChanged();
    } catch (error) {
      setStatusMessage(`解除设备 DDNS 绑定失败：${String(error)}`);
      setMessageType("error");
    } finally {
      setMutating(false);
      window.setTimeout(() => setStatusMessage(""), 4200);
    }
  }

  async function syncNow() {
    const error = validateDraft(true);
    if (error) {
      setStatusMessage(error);
      setMessageType("error");
      return;
    }

    setSyncing(true);
    try {
      const payload = await saveSelectedConfig(false);
      if (!payload) return;
      const acceptScan = inventory.captureSyncScan();
      const report = await invokeCommand<{
        message: string;
        offline: boolean;
        devices: LanDevice[];
      }>("trigger_device_ddns_update", { config: payload });
      const latest = acceptScan(report.devices);
      const nextConfigs = await loadConfigsData();
      const nextRows = buildDdnsRows(
        withBoundDevices(latest, nextConfigs),
        nextConfigs,
        ddnsBindingKey(payload),
      );
      syncDraftWithSelection(nextConfigs, nextRows);
      setStatusMessage(report.message || "设备 DDNS 已同步");
      setMessageType(report.offline ? "info" : "success");
      notifyDataChanged();
    } catch (error) {
      setStatusMessage(`设备 DDNS 同步失败：${String(error)}`);
      setMessageType("error");
    } finally {
      if (onDismiss) window.dispatchEvent(new Event("homenet:rules-changed"));
      setSyncing(false);
      window.setTimeout(() => setStatusMessage(""), 5200);
    }
  }

  function updateDraft<K extends keyof DeviceDdnsConfig>(
    key: K,
    value: DeviceDdnsConfig[K],
  ) {
    setDraft((current) => (current ? { ...current, [key]: value } : current));
  }

  function updateIpv6CandidateIndex(value: number) {
    const candidateIndex = Math.max(1, Math.floor(Number(value) || 1));
    const selectedIp =
      availableIpOptions[candidateIndex - 1] ||
      (availableIpOptions.length === 0 ? configuredIpForConfig(draft) : "");
    setDraft((current) =>
      current
        ? {
            ...current,
            ip_candidate_index: candidateIndex,
            selected_ip: selectedIp,
            selected_ipv6: selectedIp,
          }
        : current,
    );
  }

  function onDraftCheckbox(
    key: keyof DeviceDdnsConfig,
    event: ChangeEvent<HTMLInputElement>,
  ) {
    updateDraft(key, event.target.checked as never);
  }

  async function createdBinding(binding: DeviceDdnsConfig) {
    const nextConfigs = (await inventory.refreshConfigs()).map(normalizeConfig);
    const nextDevices = withBoundDevices(devices, nextConfigs);
    const target = matchingDeviceForConfig(binding, nextDevices);
    const key = ddnsBindingKey(binding);
    const nextRows = buildDdnsRows(nextDevices, nextConfigs, key);
    setSelectedBindingKey(key);
    if (target) {
      const id = deviceRowId(target);
      setSelectedId(id);
      setPage(
        Math.floor(
          Math.max(
            0,
            nextRows.findIndex((row) => row.id === id),
          ) / 6,
        ),
      );
    }
    setSearchQuery("");
    setCreateDialogOpen(false);
    onDismiss?.("绑定已创建");
    setStatusMessage(`已新增 DDNS 绑定：${configuredDomain(binding)}`);
    setMessageType("success");
    notifyDataChanged();
    window.setTimeout(() => setStatusMessage(""), 4200);
  }

  async function toggleBinding(binding: DeviceDdnsConfig) {
    if (mutating || syncing) return;
    setMutating(true);
    setStatusMessage("");
    try {
      await invokeCommand("save_device_ddns_config", {
        config: { ...binding, enabled: !binding.enabled },
        originalRecordKey: ddnsRecordKey(binding),
      });
      await inventory.refreshConfigs();
      notifyDataChanged();
    } catch (e) {
      setStatusMessage("更新绑定失败：" + String(e));
      setMessageType("error");
    } finally {
      setMutating(false);
    }
  }
  const selectedStatus = !selectedRow?.configured
    ? "未绑定"
    : !selectedRow.config?.enabled
      ? "已停用"
      : !bindingIp
        ? offlineDdnsResult
        : selectedRow.config.last_result === offlineDdnsResult
          ? "等待下次同步"
          : selectedRow.config.last_result || "等待首次同步";

  return (
    <>
      {!onDismiss && (
        <div className={`device-ddns-stack ${className}`.trim()}>
          <PageHeading
            title="设备与 DDNS"
            actions={
              <>
                <button
                  className="text-button"
                  onClick={() => setDetailed((v) => !v)}
                >
                  {detailed ? "绑定列表" : "设备详情"}
                </button>
                <button
                  aria-label="扫描设备"
                  title="扫描设备"
                  className="chrome-action"
                  type="button"
                  disabled={loading || mutating || syncing}
                  onClick={() => loadDevices()}
                >
                  <RefreshCw size={15} className={loading ? "spinning" : ""} />
                </button>
                <button
                  className="btn btn-primary"
                  type="button"
                  disabled={mutating || syncing}
                  onClick={() => {
                    setStatusMessage("");
                    setCreateDialogOpen(true);
                  }}
                >
                  <Plus size={15} />
                  新增绑定
                </button>
              </>
            }
          />
          {(inventory.deviceError || inventory.configError) &&
          !configDialogOpen ? (
            <p className="status-message msg-error" role="status">
              {inventory.deviceError || inventory.configError}
            </p>
          ) : null}
          {statusMessage && !configDialogOpen ? (
            <p className={`status-message msg-${messageType}`} role="status">
              {statusMessage}
            </p>
          ) : null}
          {!rows.length && inventory.configsLoaded && !inventory.configError ? (
            <section className="panel no-bindings">
              <Cloud size={28} />
              <h2>还没有 DDNS 绑定</h2>
              <p>选择局域网设备或手动填写 MAC 地址，就能为设备绑定域名。</p>
            </section>
          ) : !detailed ? (
            <BindingList
              rows={rows}
              busy={mutating || syncing}
              onEdit={(row, config) =>
                openConfigDialog({
                  ...row,
                  config,
                  domain: configuredDomain(config),
                })
              }
              onToggle={toggleBinding}
            />
          ) : (
            <div className="device-layout">
              <div className="device-list-column">
                <label className="search-box">
                  <Search size={16} />
                  <input
                    aria-label="搜索 DDNS 设备"
                    type="search"
                    placeholder="设备、IP、域名或 MAC"
                    value={searchQuery}
                    onChange={(event) => {
                      setSearchQuery(event.target.value);
                      setPage(0);
                    }}
                  />
                </label>
                <section className="panel devices-list-panel">
                  <header className="panel-header">
                    <h2>
                      DDNS 设备 <small>{rows.length}</small>
                    </h2>
                    <span className="text-muted">
                      {rows.filter((row) => row.online).length} 在线 ·{" "}
                      {rows.filter((row) => !row.online).length} 离线
                    </span>
                  </header>
                  <div className="device-list">
                    {!visibleDevices.length ? (
                      <div className="empty-state">
                        {loading && !inventory.configsLoaded
                          ? "正在读取 DDNS 绑定"
                          : inventory.configError && !inventory.configsLoaded
                            ? "暂时无法读取 DDNS 设备，请重试"
                            : searchQuery
                              ? "没有匹配的 DDNS 设备"
                              : "暂无 DDNS 设备，点击「新增绑定」添加"}
                      </div>
                    ) : (
                      visibleDevices.map((device) => (
                        <button
                          type="button"
                          key={device.id}
                          className={`device-list-row ${selectedId === device.id ? "is-selected" : ""}`}
                          aria-pressed={selectedId === device.id}
                          disabled={mutating || syncing}
                          onClick={() => selectRow(device)}
                        >
                          <span className="device-avatar">
                            <Monitor size={20} />
                          </span>
                          <span className="device-list-copy">
                            <strong title={device.name}>{device.name}</strong>
                            <small
                              title={device.configs
                                .map(configuredDomain)
                                .join("、")}
                            >
                              {device.domain}
                            </small>
                          </span>
                          <span className="device-status-icons">
                            {!device.online ? (
                              <span className="state-label tone-neutral">
                                <WifiOff size={13} />
                                离线
                              </span>
                            ) : !device.enabled ? (
                              <span className="badge badge-neutral">
                                已停用
                              </span>
                            ) : device.configs.some(
                                (config) =>
                                  config.enabled &&
                                  ddnsIssue(config.last_result)?.tone ===
                                    "error",
                              ) ? (
                              <span className="state-label tone-error">
                                同步失败
                              </span>
                            ) : device.configs.length > 1 ? (
                              <span className="badge">
                                {device.configs.length} 条
                              </span>
                            ) : (
                              <span className="state-label tone-success">
                                <Wifi size={13} />
                                在线
                              </span>
                            )}
                          </span>
                        </button>
                      ))
                    )}
                  </div>
                  <footer className="list-footer">
                    <span title="每 60 秒自动扫描设备">
                      {loading
                        ? lastScan
                          ? "后台刷新中，显示上次结果"
                          : "正在更新设备状态"
                        : lastScan
                          ? `${lastScan} 更新`
                          : "等待状态更新"}
                    </span>
                    <div className="toolbar">
                      <span>
                        {currentPage + 1} / {pageCount}
                      </span>
                      <button
                        className="icon-action"
                        type="button"
                        aria-label="上一页设备"
                        disabled={currentPage === 0}
                        onClick={() => setPage(currentPage - 1)}
                      >
                        <ChevronLeft size={15} />
                      </button>
                      <button
                        className="icon-action"
                        type="button"
                        aria-label="下一页设备"
                        disabled={currentPage === pageCount - 1}
                        onClick={() => setPage(currentPage + 1)}
                      >
                        <ChevronRight size={15} />
                      </button>
                    </div>
                  </footer>
                </section>
              </div>
              <section
                className="panel device-detail"
                aria-label="所选设备详情"
              >
                {selectedRow ? (
                  <>
                    <header className="device-detail-header">
                      <span className="device-avatar">
                        <Monitor size={23} />
                      </span>
                      <div>
                        <h2 title={selectedRow.name}>{selectedRow.name}</h2>
                        <p>
                          最后发现：
                          {formatSyncTime(selectedRow.raw.last_seen, "暂无")}
                        </p>
                      </div>
                      <span
                        className={`state-label ${selectedRow.online ? "tone-success" : "tone-neutral"}`}
                      >
                        <span className="status-dot" />
                        {selectedRow.online ? "在线" : "离线"}
                      </span>
                    </header>
                    <div className="device-detail-body">
                      <div className="detail-section-heading">
                        <h3>网络信息</h3>
                        {selectedRow.online &&
                        selectedRow.raw.global_ipv6.length > 0 ? (
                          <span className="badge">公网 IPv6</span>
                        ) : (
                          <span className="badge badge-neutral">
                            {selectedRow.online
                              ? "无公网 IPv6"
                              : "离线 · 上次地址"}
                          </span>
                        )}
                      </div>
                      <dl className="detail-list">
                        <div>
                          <dt>IPv4 地址</dt>
                          <dd className="mono">
                            {selectedRow.raw.ipv4.join(" / ") || "--"}
                          </dd>
                        </div>
                        <div>
                          <dt>IPv6 地址</dt>
                          <dd className="mono">
                            {!selectedRow.raw.global_ipv6.length &&
                              !selectedRow.raw.ipv6.length &&
                              "--"}
                            {uniqueStrings([
                              ...selectedRow.raw.global_ipv6,
                              ...selectedRow.raw.ipv6,
                            ]).map((ip) => (
                              <span className="ip-line" key={ip}>
                                {ip}
                              </span>
                            ))}
                          </dd>
                        </div>
                        <div>
                          <dt>MAC 地址</dt>
                          <dd className="mono">{selectedRow.mac}</dd>
                        </div>
                      </dl>
                      {selectedRow.raw.source === "icmp-reply" &&
                      !selectedRow.raw.mac ? (
                        <p className="form-note">
                          <Info size={15} />
                          <span>
                            {selectedRow.online
                              ? "已通过网络回包确认在线。"
                              : "此前通过网络回包发现，当前未收到响应。"}
                            系统未提供 MAC，暂按 IP
                            显示；为避免地址变化后误绑，不能仅凭此 IP 自动绑定
                            DDNS。
                          </span>
                        </p>
                      ) : null}
                      <div className="detail-separator" />
                      <div className="detail-section-heading">
                        <h3>DDNS 绑定</h3>
                        {selectedRow.configs.length > 1 ? (
                          <select
                            className="ddns-binding-select"
                            aria-label="选择 DDNS 绑定"
                            disabled={mutating || syncing}
                            value={
                              selectedRow.config
                                ? ddnsBindingKey(selectedRow.config)
                                : ""
                            }
                            onChange={(event) =>
                              setSelectedBindingKey(event.target.value)
                            }
                          >
                            {selectedRow.configs.map((config) => (
                              <option
                                key={ddnsBindingKey(config)}
                                value={ddnsBindingKey(config)}
                              >
                                {configuredDomain(config)} ·{" "}
                                {config.record_type}
                              </option>
                            ))}
                          </select>
                        ) : null}
                        <span
                          className={`badge ${selectedRow.config?.enabled ? "" : "badge-neutral"}`}
                        >
                          {selectedRow.config?.enabled
                            ? "已启用"
                            : selectedRow.configured
                              ? "已停用"
                              : "未绑定"}
                        </span>
                      </div>
                      {selectedRow.config ? (
                        <>
                          <div className="binding-preview">
                            {selectedRow.configs.length === 1 && (
                              <strong>
                                <Globe size={15} />
                                {selectedRow.domain}
                              </strong>
                            )}
                            <p className="mono">
                              {recordTypeForConfig(selectedRow.config)} ·{" "}
                              {selectedRow.boundIp || "暂无已同步地址"}
                              {selectedRow.boundIp && !bindingIp
                                ? "（上次地址）"
                                : ""}
                            </p>
                          </div>
                          <dl className="detail-list">
                            <div>
                              <dt>服务商</dt>
                              <dd>阿里云 DNS</dd>
                            </div>
                            <div>
                              <dt>同步策略</dt>
                              <dd>
                                每 {selectedRow.config.interval_minutes} 分钟 ·
                                TTL {selectedRow.config.ttl} 秒
                              </dd>
                            </div>
                            <div>
                              <dt>最近同步</dt>
                              <dd title={selectedRow.config.last_update_time}>
                                {selectedRow.lastSync}
                              </dd>
                            </div>
                            <div>
                              <dt>同步结果</dt>
                              <dd
                                title={selectedStatus}
                                className={`tone-${ddnsIssue(selectedStatus)?.tone || statusTone(selectedStatus)}`}
                              >
                                {selectedStatus.startsWith("无需更新")
                                  ? "已与服务商记录一致"
                                  : selectedStatus}
                              </dd>
                            </div>
                          </dl>
                        </>
                      ) : (
                        <div className="binding-preview">
                          <strong>为这台设备绑定一个域名</strong>
                          <p>自动将 A / AAAA 记录更新到所选设备地址。</p>
                        </div>
                      )}
                    </div>
                    <footer className="device-detail-footer">
                      <button
                        className="text-button danger-text"
                        disabled={
                          !selectedRow.configured || mutating || syncing
                        }
                        onClick={() => setRemoval(selectedRow)}
                      >
                        <Trash2 size={14} />
                        解除绑定
                      </button>
                      <div className="toolbar">
                        {selectedRow.config?.enabled ? (
                          <button
                            className="btn btn-secondary"
                            disabled={mutating || syncing || !bindingIp}
                            title={
                              !bindingIp
                                ? "设备离线，等待上线后再同步"
                                : undefined
                            }
                            onClick={syncNow}
                          >
                            <RefreshCw
                              size={14}
                              className={syncing ? "spinning" : ""}
                            />
                            立即同步
                          </button>
                        ) : null}
                        <button
                          className="btn btn-primary"
                          disabled={mutating || syncing}
                          onClick={() => openConfigDialog(selectedRow)}
                        >
                          <Pencil size={14} />
                          {selectedRow.configured ? "编辑绑定" : "配置绑定"}
                        </button>
                      </div>
                    </footer>
                  </>
                ) : (
                  <div className="empty-state">
                    {rows.length
                      ? searchQuery
                        ? "没有匹配的设备，请调整搜索条件"
                        : "选择 DDNS 设备以查看网络信息和绑定"
                      : "添加 DDNS 绑定后，在这里查看设备详情"}
                  </div>
                )}
              </section>
            </div>
          )}
        </div>
      )}
      {removal?.config && (
        <ConfirmAction
          title="解除 DDNS 绑定？"
          action="确认解除"
          detail={`将停止为「${removal.name}」同步 ${removal.domain}（${removal.config.record_type}）。服务商已有的 DNS 记录会保留。`}
          onCancel={() => setRemoval(null)}
          onConfirm={() => {
            setRemoval(null);
            void unbindDevice(removal);
          }}
        />
      )}
      {createDialogOpen ? (
        <CreateDdnsBindingDialog
          initialAccount={create ? accountId : undefined}
          devices={devices}
          configs={configs}
          initialDevice={selectedRow?.raw ?? null}
          template={selectedRow?.config ?? configs[0] ?? null}
          loading={inventory.loading}
          discoveryError={inventory.deviceError}
          onRefreshDevices={inventory.refresh}
          onClose={() => {
            setCreateDialogOpen(false);
            onDismiss?.();
          }}
          onCreated={createdBinding}
        />
      ) : null}
      {configDialogOpen && selectedRow && draft ? (
        <EditorDrawer
          compact
          title="编辑绑定"
          eyebrow="DEVICE BINDING"
          onClose={closeConfigDialog}
          busy={mutating || syncing}
          footer={
            <>
              <button
                className="text-button danger-text"
                disabled={mutating || syncing}
                onClick={() => setRemoval(selectedRow)}
              >
                解除绑定
              </button>
              <button
                className="text-button"
                type="button"
                disabled={mutating || syncing || !draftIp || !draft.enabled}
                title={!draftIp ? "设备离线，等待上线后再同步" : undefined}
                onClick={syncNow}
              >
                <Zap size={14} />
                立即同步
              </button>
              <button
                className="btn btn-secondary"
                type="button"
                disabled={mutating || syncing}
                onClick={closeConfigDialog}
              >
                取消
              </button>
              <button
                className="btn btn-primary"
                type="button"
                disabled={mutating || syncing}
                onClick={() => saveSelectedConfig()}
              >
                {mutating ? "正在保存" : "保存"}
              </button>
            </>
          }
        >
          {statusMessage ? (
            <p className={`status-message msg-${messageType}`} role="status">
              {statusMessage}
            </p>
          ) : null}
          <div className="form-grid">
            <label className="field-label wide-field">
              <span>设备名称</span>
              <input
                data-focus
                value={draft.device_name}
                onChange={(event) =>
                  updateDraft("device_name", event.target.value)
                }
              />
            </label>
            <CloudAccountField
              value={draft.cloud_account_id}
              onChange={(id) => updateDraft("cloud_account_id", id)}
              disabled={mutating || syncing}
            />
            <label className="field-label">
              <span>子域名（可选）</span>
              <input
                value={draft.sub_domain}
                onChange={(event) =>
                  updateDraft("sub_domain", event.target.value)
                }
              />
            </label>
            <label className="field-label">
              <span>主域名</span>
              <input
                value={draft.domain}
                onChange={(event) => updateDraft("domain", event.target.value)}
              />
            </label>
            <label className="field-label">
              <span>记录类型</span>
              <select
                value={draft.record_type}
                onChange={(event) =>
                  updateDraft("record_type", event.target.value)
                }
              >
                <option value="AAAA">AAAA - IPv6</option>
                <option value="A">A - IPv4</option>
              </select>
            </label>
            <label className="field-label">
              <span>同步间隔（分钟）</span>
              <input
                value={draft.interval_minutes}
                type="number"
                min={1}
                max={1440}
                onChange={(event) =>
                  updateDraft("interval_minutes", Number(event.target.value))
                }
              />
            </label>
            <details className="advanced wide-field">
              <summary>高级设置</summary>
              <div className="form-grid">
                <label className="field-label candidate-index-field">
                  <span>
                    {recordTypeForConfig(draft) === "AAAA"
                      ? "候选顺位"
                      : "绑定 IP"}
                  </span>
                  {recordTypeForConfig(draft) === "AAAA" ? (
                    <div className="candidate-index-control">
                      <input
                        value={draft.ip_candidate_index}
                        type="number"
                        min={1}
                        max={Math.max(
                          availableIpOptions.length,
                          draft.ip_candidate_index || 1,
                        )}
                        onChange={(event) =>
                          updateIpv6CandidateIndex(Number(event.target.value))
                        }
                      />
                      <small
                        className={`ipv6-candidate-value${selectedIpv6Candidate ? "" : " is-empty"}`}
                      >
                        {selectedIpv6Candidate
                          ? selectedIpv6Candidate
                          : availableIpOptions.length === 0
                            ? "未发现可用 IPv6 候选"
                            : `第 ${draft.ip_candidate_index} 顺位暂无地址`}
                      </small>
                    </div>
                  ) : (
                    <select
                      value={draft.selected_ip}
                      onChange={(event) =>
                        updateDraft("selected_ip", event.target.value)
                      }
                    >
                      <option value="">自动选择</option>
                      {availableIpOptions.map((ip) => (
                        <option key={ip} value={ip}>
                          {ip}
                        </option>
                      ))}
                    </select>
                  )}
                </label>
                <label className="field-label">
                  <span>最短 TTL</span>
                  <input
                    value={draft.ttl}
                    type="number"
                    min={60}
                    max={86400}
                    onChange={(event) =>
                      updateDraft("ttl", Number(event.target.value))
                    }
                  />
                </label>
                <label className="field-label">
                  <span>绑定设备</span>
                  <input
                    value={selectedRow.raw.mac || "未获取到 MAC 地址"}
                    type="text"
                    disabled
                  />
                </label>
                <label className="setting-toggle">
                  <span>启用同步</span>
                  <input
                    type="checkbox"
                    checked={draft.enabled}
                    onChange={(event) => onDraftCheckbox("enabled", event)}
                  />
                </label>
              </div>
              <aside className="preview-card">
                <h3>当前生效预览</h3>
                {previewRows.length === 0 ? (
                  <div className="preview-empty">暂无可预览解析</div>
                ) : null}
                {previewRows.map(([device, domain]) => (
                  <div key={device} className="preview-row">
                    <span>{device}</span>
                    <strong>→</strong>
                    <span>{domain}</span>
                  </div>
                ))}
                <p>共 {previewRows.length} 条绑定</p>
              </aside>

              <p className="form-note">
                <Info size={15} />
                保存后由后台按间隔更新，立即同步会同时保存配置。
              </p>
            </details>
          </div>
        </EditorDrawer>
      ) : null}
    </>
  );
}
