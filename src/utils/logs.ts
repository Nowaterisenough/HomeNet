import type { LogEntry } from "../types";

export function filterLogs(
  logs: LogEntry[],
  level: string,
  module: string,
  query: string,
) {
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  return logs.filter((log) => {
    const severity = log.level.toUpperCase().replace(/^WARNING$/, "WARN");
    if (level && level !== severity) return false;
    if (module && module !== log.module) return false;
    if (!terms.length) return true;
    const text = [
      log.time,
      severity,
      logLevel(severity),
      log.module,
      logModule(log.module),
      log.message,
    ]
      .join(" ")
      .toLowerCase();
    return terms.every((term) => text.includes(term));
  });
}

export function logText(log: LogEntry) {
  return `${log.time} [${log.level.toUpperCase()}] [${log.module}] ${log.message}`;
}

export function logLevel(level: string) {
  return (
    (
      {
        INFO: "信息",
        DEBUG: "调试",
        WARN: "警告",
        WARNING: "警告",
        ERROR: "错误",
      } as Record<string, string>
    )[level.toUpperCase()] ?? level
  );
}
export function logModule(module: string) {
  return (
    (
      {
        转发: "端口转发",
        反代: "反向代理",
        设备DDNS: "设备 DDNS",
        WebDAV: "文件服务",
      } as Record<string, string>
    )[module] ?? module
  );
}
