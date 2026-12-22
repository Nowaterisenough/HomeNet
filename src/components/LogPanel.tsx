import { pollWhileVisible } from "../lib/visiblePolling";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { Copy, RefreshCw, Search, Trash2 } from "lucide-react";
import ConfirmAction from "./ConfirmAction";
import PageHeading from "./PageHeading";
import { useServiceActions } from "./ServiceActions";
import { filterLogs, logText, logLevel, logModule } from "../utils/logs";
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

export default memo(function LogPanel({
  initialModule = "",
}: {
  initialModule?: string;
}) {
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [level, setLevel] = useState("");
  const { showLog } = useServiceActions();
  const [module, setModule] = useState(initialModule);
  const [query, setQuery] = useState("");
  const [confirmClear, setConfirmClear] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");

  const cursor = useRef<string | null>(null);
  const pending = useRef<Promise<void> | null>(null);
  const clearing = useRef(false);

  const modules = useMemo(() => {
    const values = new Set(logs.map((entry) => entry.module));
    if (module) values.add(module);
    return [...values].sort((a, b) => a.localeCompare(b, "zh-CN"));
  }, [logs, module]);
  const filteredLogs = useMemo(
    () => filterLogs(logs, level, module, query),
    [logs, level, module, query],
  );
  useEffect(() => {
    if (!feedback) return;
    const timer = window.setTimeout(() => setFeedback(""), 2400);
    return () => window.clearTimeout(timer);
  }, [feedback]);

  async function copy(entries: LogEntry[]) {
    try {
      await navigator.clipboard.writeText(entries.map(logText).join("\n"));
      setFeedback(`已复制 ${entries.length} 条日志`);
    } catch {
      setFeedback("复制失败，请手动选择日志内容");
    }
  }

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
    setConfirmClear(false);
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
    <div className="logs-page">
      <PageHeading
        title="运行日志"
        actions={
          <>
            <button
              className="btn btn-secondary"
              disabled={refreshing || !logs.length}
              onClick={() => setConfirmClear(true)}
            >
              <Trash2 size={14} />
              清空
            </button>
            <button
              className="btn btn-secondary"
              disabled={refreshing}
              onClick={() => loadLogs(true)}
            >
              <RefreshCw size={14} className={refreshing ? "spinning" : ""} />
              刷新
            </button>
            <button
              className="btn btn-secondary"
              disabled={!filteredLogs.length}
              onClick={() => copy(filteredLogs)}
            >
              <Copy size={14} />
              复制日志
            </button>
          </>
        }
      />
      <div className="log-controls">
        <label className="search-box">
          <Search size={15} />
          <input
            type="search"
            aria-label="搜索日志"
            placeholder="搜索消息、地址或时间"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        <select
          className="level-select"
          aria-label="日志级别"
          value={level}
          onChange={(e) => setLevel(e.target.value)}
        >
          <option value="">全部级别</option>
          <option value="INFO">信息</option>
          <option value="WARN">警告</option>
          <option value="ERROR">错误</option>
          <option value="DEBUG">调试</option>
        </select>
        <select
          className="level-select"
          aria-label="日志模块"
          value={module}
          onChange={(e) => setModule(e.target.value)}
        >
          <option value="">全部模块</option>
          {modules.map((value) => (
            <option key={value} value={value}>
              {logModule(value)}
            </option>
          ))}
        </select>
      </div>
      {error && (
        <p className="status-message msg-error" role="alert">
          {error}
        </p>
      )}
      <section className="panel log-panel">
        <div className="log-table" role="table" aria-label="最近日志">
          <div className="log-head" role="row">
            {["时间", "级别", "模块", "事件", "复制"].map((name) => (
              <span role="columnheader" key={name}>
                {name}
              </span>
            ))}
          </div>
          {!filteredLogs.length && (
            <div className="empty-state">
              {logs.length ? "没有符合筛选条件的日志" : "暂无日志记录"}
            </div>
          )}
          {filteredLogs.map((log) => (
            <div
              key={log.id}
              className="log-row"
              role="row"
              tabIndex={0}
              onClick={() => {
                if (!window.getSelection()?.toString()) showLog(log);
              }}
              onKeyDown={(e) => {
                if (
                  e.target === e.currentTarget &&
                  (e.key === "Enter" || e.key === " ")
                ) {
                  e.preventDefault();
                  showLog(log);
                }
              }}
            >
              <time
                role="cell"
                className="log-time"
                title={formatTime(log.time)}
              >
                {formatTime(log.time).slice(-8)}
              </time>
              <span
                role="cell"
                className={`log-level ${levelClass(log.level)}`}
              >
                {logLevel(log.level)}
              </span>
              <span role="cell" className="log-module">
                {logModule(log.module)}
              </span>
              <span role="cell" className="log-message">
                {log.message}
              </span>
              <span role="cell">
                <button
                  className="icon-action"
                  title="复制此条日志"
                  aria-label={`复制 ${log.module} ${log.time} 日志`}
                  onClick={(e) => {
                    e.stopPropagation();
                    void copy([log]);
                  }}
                >
                  <Copy size={14} />
                </button>
              </span>
            </div>
          ))}
        </div>
        <footer className="list-footer">
          <span role="status">{feedback}</span>
          <span>
            显示 {filteredLogs.length} / {logs.length} 条日志
          </span>
        </footer>
      </section>
      {confirmClear && (
        <ConfirmAction
          title="清空全部运行日志？"
          action="确认清空"
          detail="将清空本次运行的全部日志，包括已被筛选隐藏的记录。磁盘上的日志文件会保留。"
          onCancel={() => setConfirmClear(false)}
          onConfirm={clearLogs}
        />
      )}
    </div>
  );
});
