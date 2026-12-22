export type AppPage =
  | "overview"
  | "devices"
  | "forward"
  | "proxy"
  | "webdav"
  | "logs"
  | "settings"
  | "cloud";
export type ThemeMode = "system" | "light" | "dark";

export interface AppConfig {
  version: string;
  auto_start: boolean;
  auto_check_updates: boolean;
  start_minimized: boolean;
  log_level: string;
  ipv6_interface: string;
  ddns: DdnsConfig;
  device_ddns: DeviceDdnsConfig;
  device_ddns_configs: DeviceDdnsConfig[];
  forward_rules: ForwardRule[];
  reverse_proxy_rules: ReverseProxyRule[];
}

export interface DdnsConfig {
  enabled: boolean;
  provider: string;
  cloud_account_id: string;
  domain: string;
  sub_domain: string;
  record_type: string;
  ttl: number;
  interval_minutes: number;
}

export interface ForwardRule {
  id: string;
  enabled: boolean;
  protocol: string;
  listen_addr: string;
  listen_port: number;
  target_ip: string;
  target_port: number;
  mode: string;
  remark: string;
  status: string;
}

export interface RuntimeStatus {
  version: string;
  public_ipv4: string;
  public_ipv6: string;
  ddns_status: string;
  last_update_time: string;
  rule_count: number;
  enabled_rule_count: number;
  reverse_proxy_rule_count: number;
  enabled_reverse_proxy_rule_count: number;
  uptime: number;
}

export interface ServiceSummary {
  id: string;
  page: AppPage;
  name: string;
  detail: string;
  status: string;
  enabled: boolean;
  listen_port?: number;
  protocol?: string;
  search_terms?: string;
  cloud_account_name?: string;
  record_key?: [string, string, string];
  certificate_expires_at?: string;
  renewal_failed?: boolean;
}

export interface TraySnapshot extends ServiceOverview {
  runtime: RuntimeStatus;
}

export interface ServiceOverview {
  enabled_account_count: number;
  binding_count: number;
  enabled_binding_count: number;
  services: ServiceSummary[];
  logs: LogEntry[];
}

export interface ReverseProxyRule {
  id: string;
  enabled: boolean;
  protocol: "HTTP" | "HTTPS" | string;
  domain: string;
  listen_addr: string;
  listen_port: number;
  backend_ip: string;
  backend_port: number;
  tls: string;
  certificate: string;
  acme_email: string;
  acme_dns_provider: string;
  cloud_account_id: string;
  acme_dns_domain: string;
  acme_directory_url: string;
  certificate_path: string;
  private_key_path: string;
  certificate_expires_at: string;
  certificate_last_issued_at: string;
  certificate_last_error: string;
  remark: string;
  status: string;
}

export interface WebDavRuntimeStatus {
  state: "running" | "disabled" | "error" | string;
  message: string;
  endpoint: string;
  active_since: string;
}

export interface WebDavAccountView {
  id: string;
  username: string;
  read_only: boolean;
  enabled: boolean;
  password_configured: boolean;
  last_used: string;
}

export interface WebDavConfigView {
  enabled: boolean;
  listen_addr: string;
  listen_port: number;
  root_path: string;
  global_read_only: boolean;
  accounts: WebDavAccountView[];
  status: WebDavRuntimeStatus;
}

export interface SaveWebDavAccountRequest {
  id: string;
  username: string;
  password: string;
  read_only: boolean;
  enabled: boolean;
}

export interface SaveWebDavConfigRequest {
  enabled: boolean;
  listen_addr: string;
  listen_port: number;
  root_path: string;
  global_read_only: boolean;
  accounts: SaveWebDavAccountRequest[];
}

export interface AppUpdateResult {
  status: "available" | "up_to_date" | "installed" | "unavailable" | string;
  current_version: string;
  latest_version: string;
  message: string;
  notes: string;
  verification: "signed" | "github_https" | string;
  staged: boolean;
  can_stage: boolean;
}

export interface NetworkInterfaceInfo {
  name: string;
  ipv4: string[];
  ipv6: string[];
  has_global_ipv6: boolean;
}

export interface LogEntry {
  service_id?: string;
  id: string;
  time: string;
  level: string;
  module: string;
  message: string;
}

export interface DeviceDdnsConfig {
  enabled: boolean;
  provider: string;
  cloud_account_id: string;
  domain: string;
  sub_domain: string;
  record_type: string;
  ttl: number;
  interval_minutes: number;
  ip_candidate_index: number;
  device_id: string;
  device_mac: string;
  device_name: string;
  selected_ipv6: string;
  selected_ip: string;
  last_synced_ip: string;
  last_update_time: string;
  last_result: string;
  last_online: boolean;
}

export interface LanDevice {
  id: string;
  display_name: string;
  hostname: string;
  mac: string;
  ipv4: string[];
  ipv6: string[];
  global_ipv6: string[];
  online: boolean;
  source: string;
  last_seen: string;
}

export interface CloudLink {
  id: string;
  kind: "devices" | "proxy" | "local";
  name: string;
  domain: string;
  enabled: boolean;
  status: string;
  record_key?: [string, string, string];
  expires_at: string;
}
export interface CloudAccount {
  id: string;
  name: string;
  masked_key: string;
  verify_domain: string;
  is_default: boolean;
  verified_at: number;
  verification_failed: boolean;
  links: CloudLink[];
}
export interface PageTarget {
  module?: string;
  id?: string;
  record_key?: [string, string, string];
  create?: boolean;
  edit?: boolean;
  accountId?: string;
}
export type Navigate = (page: AppPage, target?: PageTarget) => void;
