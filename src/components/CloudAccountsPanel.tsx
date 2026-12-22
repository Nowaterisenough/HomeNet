import { useEffect, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Cloud,
  LoaderCircle,
  MonitorSmartphone,
  Plus,
  ShieldCheck,
} from "lucide-react";
import type { CloudAccount, CloudLink, Navigate } from "../types";
import { invokeCommand } from "../lib/tauri";
import { certificateHint, ddnsIssue, expiryText } from "../utils/serviceHealth";
import { useServiceActions } from "./ServiceActions";
import { relativeTime } from "../utils/time";
import { CloudAccountForm, useCloudAccounts } from "./CloudAccountField";
import ActionDialog from "./ActionDialog";
import SelectionIndicator from "./SelectionIndicator";

const filters = ["全部", "DDNS", "自动证书"];
type Dialog = "add" | "rotate" | "rename" | "remove" | "assign_local";

function Waves() {
  return (
    <svg
      aria-hidden="true"
      className="weave"
      viewBox="0 0 272 98"
      preserveAspectRatio="none"
    >
      {Array.from({ length: 22 }, (_, i) => {
        const f = i / 21;
        return (
          <path
            key={i}
            d={`M-5 ${45 + f * 75} C76 ${f * 84} 109 ${153 - 40 * f} 188 ${73 - 48 * f} S274 ${48 - f * 52} 306 ${82 + 44 * f}`}
          />
        );
      })}
    </svg>
  );
}
function Tile({
  a,
  active,
  onSelect,
}: {
  a: CloudAccount;
  active: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      className={"cloudTile" + (active ? " chosen" : "")}
      aria-pressed={active}
      onClick={onSelect}
    >
      <Waves />
      <span className="cloudLogo">
        <Cloud size={24} />
      </span>
      <span className="tileText">
        <span className="tileName">
          <b className="clip">{a.name}</b>
          {a.is_default && <span className="cloudBadge">默认</span>}
        </span>
        <span className="provider">阿里云 DNS</span>
      </span>
      <span className="pickMark">{active && <Check size={12} />}</span>
    </button>
  );
}
function linkState(r: CloudLink) {
  if (!r.enabled) return "已停用";
  if (r.kind === "proxy")
    return r.status
      ? "签发失败"
      : expiryText(certificateHint(r.expires_at)?.label || "等待签发");
  if (r.kind === "local") return "已启用";
  if (!r.status || r.status.startsWith("等待")) return "等待同步";
  if (r.status.startsWith("正在同步")) return "正在同步";
  return ddnsIssue(r.status)?.label || "已同步";
}
function linkTone(r: CloudLink) {
  if (!r.enabled) return "";
  if (r.kind !== "proxy") return ddnsIssue(r.status)?.tone || "";
  if (r.status) return "error";
  return certificateHint(r.expires_at)?.tone || "";
}
function linkedPage(r: CloudLink, navigate: Navigate) {
  if (r.kind === "proxy")
    navigate("proxy", { id: "proxy:" + r.id, edit: true });
  else navigate("devices", { record_key: r.record_key, edit: true });
}
export default function CloudAccountsPanel({
  navigate,
  initialId,
}: {
  navigate: Navigate;
  initialId?: string;
}) {
  const { notify } = useServiceActions();
  const { accounts, loaded, error, refresh } = useCloudAccounts();
  useEffect(() => {
    window.addEventListener("homenet:rules-changed", refresh);
    window.addEventListener("homenet:accounts-changed", refresh);

    return () => {
      window.removeEventListener("homenet:rules-changed", refresh);
      window.removeEventListener("homenet:accounts-changed", refresh);
    };
  }, [refresh]);
  const [selected, setSelected] = useState(initialId);
  const [filter, setFilter] = useState(0);
  const [dialog, setDialog] = useState<Dialog>();
  const [menu, setMenu] = useState(false);
  const [busy, setBusy] = useState("");
  const [message, setMessage] = useState("");
  const a =
    accounts.find((x) => x.id === selected) ??
    accounts.find((x) => x.is_default) ??
    accounts[0];
  const visible =
    a?.links.filter(
      (r) => filter === 0 || (r.kind === "proxy") === (filter === 2),
    ) ?? [];
  useEffect(() => {
    if (!menu) return;
    const outside = (e: PointerEvent) => {
      if (!(e.target as HTMLElement).closest(".cloud-menu")) setMenu(false);
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenu(false);
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [menu]);
  function select(id: string) {
    setSelected(id);
    setFilter(0);
    setMessage("");
    setMenu(false);
  }
  function open(d: Dialog) {
    if (d === "remove") setFilter(0);
    setMessage("");
    setMenu(false);
    setDialog(d);
  }
  async function apply(
    action: "verify" | "default" | "rename" | "remove" | "assign_local",
    value?: string,
  ) {
    if (!a || busy) return;
    setBusy(action);
    setMessage("");
    setMenu(false);
    try {
      if (action === "verify")
        await invokeCommand("verify_cloud_account", { id: a.id });
      else
        await invokeCommand("manage_cloud_account", {
          id: a.id,
          action,
          value,
        });
      setDialog(undefined);
      notify(
        {
          verify: "验证通过",
          rename: "账号名称已更新",
          remove: "账号已移除",
          default: "已设为默认账号",
          assign_local: "本机 DDNS 账号已更新",
        }[action],
      );
      if (action === "remove") setFilter(0);
    } catch (e) {
      setMessage(String(e));
    } finally {
      await refresh();
      setBusy("");
    }
  }
  const hasLinks = !!a?.links.length;
  const close = () => {
    setDialog(undefined);
    setMessage("");
  };
  const renderMessage = message && (
    <p role="alert" className="action-error">
      {message}
    </p>
  );
  const title =
    dialog === "remove"
      ? "移除账号"
      : dialog === "rename"
        ? "重命名账号"
        : "更换本机 DDNS 账号";
  const hasError = !!a?.verification_failed;
  return (
    <div className="accounts-page">
      <header className="page-heading">
        <div className="crumb">
          <button className="crumbBack" onClick={() => navigate("settings")}>
            偏好设置
          </button>
          <ChevronRight size={16} />
          <h1>云服务账号</h1>
        </div>
        <button
          className="btn btn-primary"
          disabled={!!busy || !loaded}
          onClick={() => open("add")}
        >
          <Plus size={15} />
          添加账号
        </button>
      </header>
      {error && (
        <p className="action-error">
          {error}{" "}
          <button className="text-button" onClick={refresh}>
            重新加载
          </button>
        </p>
      )}
      {!a && !error && (
        <div className="panel noLinks">
          <Cloud size={31} />
          {loaded ? "暂无云服务账号" : "正在读取"}
        </div>
      )}
      {a && (
        <div className="cloudPage">
          {accounts.length <= 3 && (
            <div
              className="cloudStrip"
              role="group"
              aria-label="选择云服务账号"
            >
              {accounts.map((item) => (
                <Tile
                  key={item.id}
                  a={item}
                  active={item === a}
                  onSelect={() => {
                    if (!busy) select(item.id);
                  }}
                />
              ))}
            </div>
          )}
          {accounts.length >= 3 && (
            <label className="cloudTile chosen compactSwitch">
              <Waves />
              <span className="cloudLogo">
                <Cloud size={23} />
              </span>
              <b className="clip">{a.name} · 阿里云 DNS</b>
              <span className="whichCloud">
                切换账号 <ChevronDown size={15} />
              </span>
              <select
                aria-label="切换云服务账号"
                value={a.id}
                disabled={!!busy}
                onChange={(e) => select(e.target.value)}
              >
                {accounts.map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.name}
                    {x.is_default ? "（默认）" : ""}
                  </option>
                ))}
              </select>
            </label>
          )}
          <section>
            <div className="titleLine cloudHead">
              <h2>访问密钥</h2>
              <div className="cloud-menu">
                <button
                  className="text-button manageCloud"
                  disabled={!!busy}
                  aria-expanded={menu}
                  onClick={() => setMenu(!menu)}
                >
                  管理账号 <ChevronDown size={14} />
                </button>
                {menu && (
                  <div className="mini-menu">
                    <button onClick={() => open("rename")}>重命名</button>
                    {!a.is_default && (
                      <button onClick={() => apply("default")}>
                        设为默认账号
                      </button>
                    )}
                    <button
                      className="tone-error"
                      onClick={() => open("remove")}
                    >
                      移除账号
                    </button>
                  </div>
                )}
              </div>
            </div>
            <div key={a.id} className="panel creds">
              <div className="keyRow">
                <span>AccessKey ID</span>
                <span className="masked">{a.masked_key}</span>
                <button
                  className="btn btn-secondary"
                  disabled={!!busy}
                  onClick={() => open("rotate")}
                >
                  更新密钥
                </button>
              </div>
              <div className="keyRow">
                <span>连接状态</span>
                <div className="verifyState" role="status">
                  {busy === "verify" ? (
                    "验证中"
                  ) : a.verified_at ? (
                    <>
                      <span
                        className={hasError ? "tone-error" : "tone-success"}
                      >
                        <i className="verification-dot" />
                        {hasError ? "验证失败" : "验证通过"}
                      </span>
                      <time
                        className="subtle"
                        title={new Date(a.verified_at).toLocaleString("zh-CN")}
                      >
                        {relativeTime(a.verified_at)}
                      </time>
                    </>
                  ) : (
                    "尚未验证"
                  )}
                </div>
                <button
                  className="btn btn-secondary"
                  disabled={!!busy}
                  onClick={() => apply("verify")}
                >
                  {busy === "verify" && (
                    <LoaderCircle className="spinning" size={13} />
                  )}
                  验证连接
                </button>
              </div>
            </div>
            {!dialog && renderMessage}
          </section>
          <section className="usage">
            <div className="titleLine cloudHead">
              <h2>关联服务</h2>
              <span className="count">{visible.length}</span>
              {hasLinks && (
                <div className="filter-tabs">
                  <SelectionIndicator selectedIndex={filter} />
                  {filters.map((t, i) => (
                    <button
                      key={t}
                      aria-pressed={i === filter}
                      onClick={() => setFilter(i)}
                    >
                      {t}
                    </button>
                  ))}
                </div>
              )}
            </div>
            <div className="panel linkedServices" key={a.id + filter}>
              {visible.length ? (
                visible.map((r) => (
                  <button
                    className="attachedRow"
                    key={r.kind + r.id}
                    onClick={() =>
                      r.kind === "local"
                        ? open("assign_local")
                        : linkedPage(r, navigate)
                    }
                  >
                    <span className="useName">
                      {r.kind === "proxy" ? (
                        <ShieldCheck size={17} />
                      ) : (
                        <MonitorSmartphone size={17} />
                      )}
                      <span className="clip">{r.name}</span>
                    </span>
                    <span className="useDomain clip">{r.domain}</span>
                    <span className="useType">
                      {r.kind === "proxy" ? "自动证书" : "DDNS"}
                    </span>
                    <span className={"useState tone-" + linkTone(r)}>
                      {linkState(r)}
                    </span>
                    <ChevronRight size={14} />
                  </button>
                ))
              ) : (
                <div className="noLinks">
                  暂无关联服务
                  <div className="toolbar">
                    {filter !== 2 && (
                      <button
                        className="text-button"
                        onClick={() =>
                          navigate("devices", { create: true, accountId: a.id })
                        }
                      >
                        新增 DDNS 绑定
                      </button>
                    )}
                    {filter !== 1 && (
                      <button
                        className="text-button"
                        onClick={() =>
                          navigate("proxy", { create: true, accountId: a.id })
                        }
                      >
                        新增反向代理
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>
          </section>
        </div>
      )}
      {dialog &&
        (dialog === "add" || dialog === "rotate" ? (
          <CloudAccountForm
            first={!accounts.length}
            account={dialog === "rotate" ? a : undefined}
            onClose={close}
            onSaved={(id) => {
              close();
              select(id);
              notify(dialog === "rotate" ? "密钥已更新" : "账号已添加");
              void refresh();
            }}
          />
        ) : (
          a && (
            <ActionDialog
              title={title}
              onClose={close}
              busy={!!busy}
              actions={
                <>
                  <button
                    className="btn btn-secondary"
                    disabled={!!busy}
                    onClick={close}
                  >
                    {dialog === "remove" && hasLinks ? "查看关联服务" : "取消"}
                  </button>
                  {!(dialog === "remove" && hasLinks) && (
                    <button
                      className={
                        dialog === "remove"
                          ? "btn btn-danger"
                          : "btn btn-primary"
                      }
                      disabled={
                        !!busy ||
                        (dialog === "assign_local" && accounts.length === 1)
                      }
                      type="submit"
                      form="manageAccount"
                    >
                      {dialog === "remove" ? "移除" : "保存"}
                    </button>
                  )}
                </>
              }
            >
              <form
                id="manageAccount"
                onSubmit={(e) => {
                  e.preventDefault();
                  void apply(
                    dialog,
                    String(new FormData(e.currentTarget).get("value") ?? ""),
                  );
                }}
              >
                {dialog === "rename" ? (
                  <label className="field-label">
                    账号名称
                    <input
                      data-focus
                      required
                      name="value"
                      defaultValue={a.name}
                      maxLength={40}
                    />
                  </label>
                ) : dialog === "remove" ? (
                  <p>
                    {hasLinks
                      ? "该账号仍关联 " +
                        a.links.length +
                        " 项服务，请先在关联服务中更换账号。"
                      : "确认从 HomeNet 移除「" + a.name + "」？"}
                  </p>
                ) : accounts.length === 1 ? (
                  <p>请先添加另一个阿里云账号。</p>
                ) : (
                  <label className="field-label">
                    选择新账号
                    <select name="value">
                      {accounts
                        .filter((x) => x.id !== a.id)
                        .map((x) => (
                          <option value={x.id} key={x.id}>
                            {x.name}
                          </option>
                        ))}
                    </select>
                  </label>
                )}
                {renderMessage}
              </form>
            </ActionDialog>
          )
        ))}
    </div>
  );
}
