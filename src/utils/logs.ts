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
    const text = [log.time, severity, log.module, log.message]
      .join(" ")
      .toLowerCase();
    return terms.every((term) => text.includes(term));
  });
}

export function logText(log: LogEntry) {
  return `${log.time} [${log.level.toUpperCase()}] [${log.module}] ${log.message}`;
}
