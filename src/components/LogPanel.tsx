import { pollWhileVisible } from "../lib/visiblePolling";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { RefreshCw, Trash2 } from "lucide-react";
import { invokeCommand } from "../lib/tauri";
import type { LogEntry } from "../types";

function levelClass(level: string): string {
  switch (level.toUpperCase()) {
    case "INFO":
      return "level-info";
    case "WARN":
    case "WARNING":
      return "level-warn";
    case "ERROR":
      return "level-error";
    default:
      return "level-info";
  }
}

function formatTime(timeStr: string): string {
  try {
    const date = new Date(timeStr);
    if (Number.isNaN(date.getTime())) return timeStr;
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
      date.getHours(),
    )}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  } catch {
    return timeStr;
  }
}

interface LogChanges {
  reset: boolean;
  entries: LogEntry[];
  total: number;
}

export default memo(function LogPanel() {
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [levelFilter, setLevelFilter] = useState("全部级别");
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");

  const cursor = useRef<string | null>(null);
  const pending = useRef<Promise<void> | null>(null);
  const clearing = useRef(false);

  const filteredLogs = useMemo(() => {
    if (levelFilter === "全部级别") return logs;
    return logs.filter((log) => log.level.toUpperCase() === levelFilter);
  }, [levelFilter, logs]);

  function loadLogs(showProgress = false) {
    if (clearing.current || pending.current) return;
    if (showProgress) setRefreshing(true);
    pending.current = invokeCommand<LogChanges>("get_log_changes", {
      afterId: cursor.current,
    })
      .then(({ entries, reset, total }) => {
        if (reset || entries.length) {
          cursor.current = entries[0]?.id ?? null;
          setLogs((previous) =>
            reset ? entries : entries.concat(previous).slice(0, total),
          );
        }
        setError("");
      })
      .catch((failure) => setError(`读取日志失败：${String(failure)}`))
      .finally(() => {
        pending.current = null;
        if (showProgress && !clearing.current) setRefreshing(false);
      });
  }

  async function clearLogs() {
    if (clearing.current) return;
    clearing.current = true;
    setRefreshing(true);
    try {
      await pending.current;
      await invokeCommand("clear_logs");
      cursor.current = null;
      setLogs([]);
      setError("");
    } catch (failure) {
      setError(`清空日志失败：${String(failure)}`);
    } finally {
      clearing.current = false;
      setRefreshing(false);
    }
  }

  useEffect(() => {
    const refresh = () => loadLogs();
    window.addEventListener("homenet:logs-refresh", refresh);
    const stop = pollWhileVisible(refresh, 5000);
    return () => {
      stop();
      window.removeEventListener("homenet:logs-refresh", refresh);
    };
  }, []);

  return (
    <section className="panel log-panel">
      <header className="panel-header">
        <h2>最近日志</h2>
        <div className="toolbar">
          <button
            className="btn btn-secondary"
            type="button"
            disabled={refreshing}
            onClick={clearLogs}
          >
            <Trash2 size={13} strokeWidth={2.1} />
            清空
          </button>
          <select
            className="level-select"
            aria-label="日志级别"
            value={levelFilter}
            onChange={(event) => setLevelFilter(event.target.value)}
          >
            <option>全部级别</option>
            <option>INFO</option>
            <option>WARN</option>
            <option>ERROR</option>
          </select>
          <button
            className="btn btn-secondary"
            type="button"
            disabled={refreshing}
            onClick={() => loadLogs(true)}
          >
            <RefreshCw
              className={refreshing ? "spinning" : undefined}
              size={13}
              strokeWidth={2.1}
            />
            刷新
          </button>
        </div>
      </header>

      {error ? (
        <p className="status-message msg-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="log-table" role="table" aria-label="最近日志">
        <div className="log-head" role="row">
          <span>时间</span>
          <span>级别</span>
          <span>模块</span>
          <span>消息</span>
        </div>
        {filteredLogs.length === 0 ? (
          <div className="empty-state">暂无日志记录</div>
        ) : null}
        {filteredLogs.map((log) => (
          <div key={log.id} className="log-row" role="row">
            <time className="log-time">{formatTime(log.time)}</time>
            <span className={`log-level ${levelClass(log.level)}`}>
              {log.level.toUpperCase()}
            </span>
            <span className="log-module">{log.module}</span>
            <span className="log-message">{log.message}</span>
          </div>
        ))}
      </div>
    </section>
  );
});
