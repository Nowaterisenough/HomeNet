import { useState, useEffect, useRef } from "react";
import {
  Cloud,
  Search,
  ArrowLeftRight,
  MonitorSmartphone,
  FolderOpen,
  Workflow,
  LayoutDashboard,
  ScrollText,
  SlidersHorizontal,
} from "lucide-react";
import type {
  AppPage,
  CloudAccount,
  Navigate,
  ServiceOverview,
} from "../types";
import { invokeCommand } from "../lib/tauri";
import { useServiceActions } from "./ServiceActions";
import { ddnsBindingKey } from "../utils/ddns";
import { matchingDeviceForConfig } from "../utils/devices";
import type { DeviceInventory } from "../hooks/useDeviceInventory";
import { serviceIssue, issueDescription } from "../utils/serviceHealth";
import ActionDialog from "./ActionDialog";

const icons = {
  overview: LayoutDashboard,
  devices: MonitorSmartphone,
  forward: ArrowLeftRight,
  proxy: Workflow,
  cloud: Cloud,
  webdav: FolderOpen,
  logs: ScrollText,
  settings: SlidersHorizontal,
};
interface Result {
  page: AppPage;
  label: string;
  hint: string;
  terms: string;
  open: () => void;
}
export default function QuickSearch({
  page,
  inventory,
  pages,
  navigate,
  onClose,
}: {
  page: AppPage;
  inventory: DeviceInventory;
  pages: readonly { id: AppPage; title: string }[];
  navigate: Navigate;
  onClose: () => void;
}) {
  const { open } = useServiceActions();
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const [overview, setOverview] = useState<ServiceOverview>();
  const [accounts, setAccounts] = useState<CloudAccount[]>([]);
  const [error, setError] = useState(false);
  const active = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    invokeCommand<ServiceOverview>("get_service_overview")
      .then(setOverview)
      .catch(() => setError(true));
    invokeCommand<CloudAccount[]>("list_cloud_accounts")
      .then(setAccounts)
      .catch(() => setError(true));
  }, []);
  const terms = query.trim().toLowerCase().split(/\s+/);
  const services = overview?.services ?? [];
  const byDomain = new Map(
    accounts.flatMap((account) =>
      account.links.map((link) => [link.domain, link.name] as const),
    ),
  );
  const addresses = new Map(
    inventory.configs.map((binding) => {
      const device = matchingDeviceForConfig(binding, inventory.devices);
      return [
        ddnsBindingKey(binding),
        [
          device?.hostname,
          device?.display_name,
          device?.mac,
          ...(device?.ipv4 ?? []),
          ...(device?.ipv6 ?? []),
          ...(device?.global_ipv6 ?? []),
        ].join(" "),
      ];
    }),
  );
  const results: Result[] = [
    ...services
      .filter((s) => query.trim() || serviceIssue(s))
      .map((s) => ({
        page: s.page,
        label:
          s.page === "devices" && s.id !== "ddns"
            ? s.detail.split(" · ")[1] || s.name
            : s.name,
        hint:
          s.page === "devices" && !serviceIssue(s)
            ? s.name
            : issueDescription(s),
        terms: [
          s.name,
          s.detail,
          s.status,
          s.protocol,
          s.search_terms,
          s.cloud_account_name,
          s.record_key ? addresses.get(JSON.stringify(s.record_key)) : "",
          s.listen_port,
          byDomain.get(s.name),
        ].join(" "),
        open: () => {
          onClose();
          open(s);
        },
      })),
    ...accounts
      .filter(() => query.trim())
      .map((a) => ({
        page: "cloud" as const,
        label: a.name,
        hint: "阿里云 DNS",
        terms: a.masked_key,
        open: () => navigate("cloud", { accountId: a.id }),
      })),
    {
      page: "cloud" as const,
      label: "云服务账号",
      hint: "偏好设置",
      terms: "阿里云 AccessKey 密钥 凭据 DNS",
      open: () => navigate("cloud"),
    },
    ...pages
      .filter((p) => p.id !== page)
      .map((p) => ({
        page: p.id,
        label: p.title,
        hint: "",
        terms: p.id === "webdav" ? "WebDAV" : p.id,
        open: () => navigate(p.id),
      })),
  ].filter((row) =>
    terms.every((term) =>
      (row.label + " " + row.hint + " " + row.terms)
        .toLowerCase()
        .includes(term),
    ),
  );
  useEffect(() => {
    active.current?.scrollIntoView({ block: "nearest" });
  }, [index]);
  return (
    <ActionDialog
      title="搜索"
      className="search-dialog"
      onClose={onClose}
      icon={<Search size={18} />}
    >
      <input
        data-focus
        type="search"
        aria-label="搜索设备、规则或账号"
        placeholder="名称、域名、地址或端口"
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setIndex(0);
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Enter") results[index]?.open();
          if (
            (e.key === "ArrowUp" || e.key === "ArrowDown") &&
            results.length
          ) {
            e.preventDefault();
            setIndex(
              (index + (e.key === "ArrowUp" ? -1 : 1) + results.length) %
                results.length,
            );
          }
        }}
      />
      <div className="search-results">
        {results.map((r, i) => {
          const Icon = icons[r.page];
          return (
            <button
              key={i}
              ref={i === index ? active : null}
              aria-current={i === index}
              onClick={r.open}
            >
              <Icon size={17} />
              <span className="clip">{r.label}</span>
              <small className="clip">{r.hint}</small>
            </button>
          );
        })}
        {!results.length && <p>未找到匹配项</p>}
        {error && <p>部分服务未能加载</p>}
      </div>
      <div className="search-keys">
        <kbd>↑ ↓</kbd>选择<kbd>↵</kbd>打开<kbd>Esc</kbd>关闭
      </div>
    </ActionDialog>
  );
}
