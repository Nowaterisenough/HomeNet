import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import { Copy, FileText } from "lucide-react";
import type {
  AppPage,
  LogEntry,
  Navigate,
  PageTarget,
  ServiceOverview,
  ServiceSummary,
} from "../types";
import { invokeCommand } from "../lib/tauri";
import { logLevel, logModule, logText } from "../utils/logs";
import {
  repairKind,
  serviceAction,
  serviceIssue,
} from "../utils/serviceHealth";
import { statusTone } from "../utils/presentation";
import IssueDialog from "./IssueDialog";
import ActionDialog from "./ActionDialog";

type Actions = {
  open: (service: ServiceSummary) => void;
  showLog: (entry: LogEntry) => void;
  notify: (message: string) => void;
};
const Context = createContext<Actions | null>(null);
export function useServiceActions() {
  const actions = useContext(Context);
  if (!actions) throw new Error("Missing service action provider");
  return actions;
}

export function ServiceActions({
  navigate,
  children,
}: {
  navigate: Navigate;
  children: ReactNode;
}) {
  const [issue, setIssue] = useState<ServiceSummary>();
  const [entry, setEntry] = useState<LogEntry>();
  const [feedback, setFeedback] = useState<{ message: string }>();
  useEffect(() => {
    if (!feedback) return;
    const t = setTimeout(() => setFeedback(undefined), 2400);
    return () => clearTimeout(t);
  }, [feedback]);
  function notify(message: string) {
    setFeedback({ message });
  }
  function edit(s: ServiceSummary) {
    if (s.id === "ddns") navigate("cloud");
    else if (s.page === "webdav") navigate("webdav");
    else navigate(s.page, { id: s.id, record_key: s.record_key, edit: true });
  }
  function open(service: ServiceSummary) {
    setEntry(undefined);
    if (repairKind(service)) setIssue(service);
    else edit(service);
  }
  function change() {
    for (const event of [
      "homenet:logs-refresh",
      "homenet:refresh-status",
      "homenet:rules-changed",
    ])
      window.dispatchEvent(new Event(event));
  }
  return (
    <Context.Provider value={{ open, showLog: setEntry, notify }}>
      {children}
      {issue && (
        <IssueDialog
          key={issue.id}
          service={issue}
          onClose={() => setIssue(undefined)}
          onChange={change}
          onEdit={() => {
            setIssue(undefined);
            edit(issue);
          }}
          onComplete={(message) => {
            setIssue(undefined);
            notify(message);
          }}
        />
      )}
      {entry && (
        <LogDetails
          key={entry.id}
          entry={entry}
          close={() => setEntry(undefined)}
          moduleLogs={() => {
            setEntry(undefined);
            navigate("logs", { module: entry.module });
          }}
        />
      )}
      {feedback && (
        <div className="overview-toast" role="status">
          {feedback.message}
        </div>
      )}
    </Context.Provider>
  );
}

function LogDetails({
  entry,
  close,
  moduleLogs,
}: {
  entry: LogEntry;
  close: () => void;
  moduleLogs: () => void;
}) {
  const { open, notify } = useServiceActions();
  const [service, setService] = useState<ServiceSummary>();
  const [state, setState] = useState(entry.service_id ? "读取中" : "");
  const [error, setError] = useState("");
  useEffect(() => {
    if (!entry.service_id) return;
    let active = true;
    invokeCommand<ServiceOverview>("get_service_overview").then(
      (result) => {
        if (!active) return;
        const current = result.services.find(
          (item) => item.id === entry.service_id,
        );
        setService(current);
        if (!current) {
          setState("关联服务已移除");
          return;
        }
        const issue = serviceIssue(current);
        const status =
          current.page === "devices" &&
          current.status &&
          !/^(已停用|已启用|等待|正在)/.test(current.status)
            ? "已同步"
            : current.status;
        setState(issue?.label || status);
      },
      () => {
        if (active) setState("读取失败");
      },
    );
    return () => {
      active = false;
    };
  }, [entry]);
  return (
    <ActionDialog
      title="日志详情"
      icon={<FileText size={18} />}
      onClose={close}
      actions={
        <>
          <button
            className="text-button push-left"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(logText(entry));
                notify("日志已复制");
                close();
              } catch {
                setError("复制失败，请手动选择文本");
              }
            }}
          >
            <Copy size={15} />
            复制日志
          </button>
          <button
            className={service ? "btn btn-secondary" : "btn btn-primary"}
            onClick={moduleLogs}
          >
            模块日志
          </button>
          {service && (
            <button className="btn btn-primary" onClick={() => open(service)}>
              {serviceAction(service)}
            </button>
          )}
        </>
      }
    >
      <p className="log-excerpt">{entry.message}</p>
      <dl className="action-details">
        <div>
          <dt>时间</dt>
          <dd>
            {new Date(entry.time.replace(" ", "T")).toLocaleString("zh-CN", {
              hour12: false,
            })}
          </dd>
        </div>
        <div>
          <dt>模块</dt>
          <dd>{logModule(entry.module)}</dd>
        </div>
        <div>
          <dt>级别</dt>
          <dd className={"level-" + entry.level.toLowerCase()}>
            {logLevel(entry.level)}
          </dd>
        </div>
        {state && (
          <div>
            <dt>当前状态</dt>
            <dd
              className={
                "tone-" +
                ((service && serviceIssue(service)?.tone) || statusTone(state))
              }
            >
              {state}
            </dd>
          </div>
        )}
      </dl>
      {error && (
        <p className="action-error" role="alert">
          {error}
        </p>
      )}
    </ActionDialog>
  );
}

export type EditorRequest = { page: AppPage; target: PageTarget };
export type CloseEditor = (message?: string) => void;
