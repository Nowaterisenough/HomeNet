import { useState } from "react";
import { Search } from "lucide-react";
import type { DeviceDdnsConfig, LanDevice } from "../types";
import { ddnsBindingKey, ddnsRecordKey } from "../utils/ddns";
import { currentIpForConfig } from "../utils/ddnsDevices";
import { ddnsIssue } from "../utils/serviceHealth";
import SelectionIndicator from "./SelectionIndicator";
import { useSwitchMotion } from "../hooks/useSwitchMotion";

interface BindingGroup {
  name: string;
  nativeName: string;
  raw: LanDevice;
  configs: DeviceDdnsConfig[];
}

export default function BindingList<T extends BindingGroup>({
  rows,
  busy,
  onEdit,
  onToggle,
}: {
  rows: T[];
  busy: boolean;
  onEdit: (row: T, binding: DeviceDdnsConfig) => void;
  onToggle: (binding: DeviceDdnsConfig) => void;
}) {
  const [filter, setFilter] = useState("全部");
  const [query, setQuery] = useState("");
  const motion = useSwitchMotion<HTMLDivElement>(filter);
  const entries = rows
    .flatMap((row) => row.configs.map((binding) => ({ row, binding })))
    .filter(({ row, binding }) => {
      if (filter !== "全部" && binding.enabled !== (filter === "已启用"))
        return false;
      const d = row.raw;
      const text = [
        row.name,
        row.nativeName,
        binding.device_name,
        d.mac,
        ...d.ipv4,
        ...d.ipv6,
        ...d.global_ipv6,
        ddnsRecordKey(binding)[1],
        binding.record_type,
      ]
        .join(" ")
        .toLowerCase();
      return query
        .trim()
        .toLowerCase()
        .split(/\s+/)
        .every((s) => text.includes(s));
    });
  return (
    <>
      <div className="rules-toolbar">
        <div className="filter-tabs" role="group" aria-label="绑定状态">
          <SelectionIndicator
            selectedIndex={["全部", "已启用", "已停用"].indexOf(filter)}
          />
          {["全部", "已启用", "已停用"].map((v) => (
            <button
              key={v}
              aria-pressed={filter === v}
              onClick={() => setFilter(v)}
            >
              {v}
            </button>
          ))}
        </div>
        <label className="search-box">
          <Search size={15} />
          <input
            type="search"
            aria-label="搜索 DDNS 设备"
            placeholder="搜索设备、域名或 IP"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
      </div>
      <section className="panel binding-list" aria-label="DDNS 绑定">
        <div className="binding-columns">
          <span>设备</span>
          <span>局域网地址</span>
          <span>域名</span>
          <span>同步状态</span>
          <span>启用</span>
        </div>
        <div ref={motion}>
          {!entries.length && <p className="empty-state">没有符合条件的绑定</p>}
          {entries.map(({ row, binding: b }) => {
            const device = row.raw;
            const ip = device.online ? device.ipv4[0] || device.ipv6[0] : "";
            const domain = ddnsRecordKey(b)[1];
            const issue = ddnsIssue(b.last_result);
            const pending =
              !b.last_result || /^(等待|已启用|已停用)/.test(b.last_result);
            const status = !b.enabled
              ? "已停用"
              : !device.online
                ? "设备离线"
                : !currentIpForConfig(b, device)
                  ? "暂无地址"
                  : issue?.label === "设备离线"
                    ? "等待同步"
                    : (issue?.label ??
                      (pending
                        ? "等待同步"
                        : b.last_result.startsWith("正在同步")
                          ? "正在同步"
                          : "已同步"));
            const tone = !b.enabled
              ? "neutral"
              : status === "已同步"
                ? "success"
                : issue?.tone || "warning";
            const name = b.device_name || row.name;
            return (
              <div
                key={ddnsBindingKey(b)}
                className="binding-columns binding-item"
              >
                <button
                  className="binding-entry"
                  onClick={() => onEdit(row, b)}
                  disabled={busy}
                  aria-label={"编辑 " + domain + " " + b.record_type}
                >
                  <strong className="clip" title={name}>
                    {name}
                  </strong>
                  <span className="clip" title={ip}>
                    {ip || "—"}
                  </span>
                  <span className="clip" title={domain + " · " + b.record_type}>
                    {domain}
                    {row.configs.length > 1 && <small>{b.record_type}</small>}
                  </span>
                  <span
                    className={"state-label tone-" + tone}
                    title={b.last_result}
                  >
                    <i className="status-dot" />
                    {status}
                  </span>
                </button>
                <label className="toggle-switch">
                  <input
                    type="checkbox"
                    aria-label={"启用 " + domain + " " + b.record_type}
                    checked={b.enabled}
                    onChange={() => onToggle(b)}
                    disabled={busy}
                  />
                  <span className="toggle-slider" />
                </label>
              </div>
            );
          })}
        </div>
      </section>
    </>
  );
}
