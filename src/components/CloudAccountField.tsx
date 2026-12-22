import { useCallback, useEffect, useRef, useState, useId } from "react";
import { Cloud, Eye, EyeOff, KeyRound, LoaderCircle, Plus } from "lucide-react";
import type { CloudAccount } from "../types";
import { invokeCommand } from "../lib/tauri";
import { useServiceActions } from "./ServiceActions";
import ActionDialog from "./ActionDialog";

export function useCloudAccounts() {
  const [accounts, setAccounts] = useState<CloudAccount[]>([]);
  const [error, setError] = useState("");
  const [loaded, setLoaded] = useState(false);
  const generation = useRef(0);
  const refresh = useCallback(async () => {
    const n = ++generation.current;
    try {
      const data = await invokeCommand<CloudAccount[]>("list_cloud_accounts");
      if (n === generation.current) {
        setAccounts(data);
        setError("");
      }
    } catch (err) {
      if (n === generation.current)
        setError("读取云服务账号失败：" + String(err));
    } finally {
      if (n === generation.current) setLoaded(true);
    }
  }, []);
  useEffect(() => {
    void refresh();
    return () => {
      generation.current++;
    };
  }, [refresh]);
  return { accounts, refresh, error, loaded };
}

export function CloudAccountForm({
  account,
  first = false,
  onClose,
  onSaved,
}: {
  account?: CloudAccount;
  first?: boolean;
  onClose: () => void;
  onSaved: (id: string) => void;
}) {
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const formId = useId();
  const action = account ? "验证并更新" : "验证并保存";
  async function save(form: HTMLFormElement) {
    if (busy) return;
    const data = new FormData(form);
    const text = (k: string) => String(data.get(k) || "").trim();
    setBusy(true);
    setError("");
    try {
      const id = await invokeCommand<string>("save_cloud_account", {
        request: {
          id: account?.id ?? null,
          name: account?.name ?? text("name"),
          access_key_id: text("key"),
          access_key_secret: text("secret"),
          verify_domain: text("host"),
          make_default: !account && (first || data.has("primary")),
        },
      });
      form.reset();
      onSaved(id);
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <ActionDialog
      title={account ? "更新密钥" : "添加阿里云账号"}
      icon={account ? <KeyRound size={18} /> : <Cloud size={18} />}
      busy={busy}
      onClose={onClose}
      actions={
        <>
          <button
            className="btn btn-secondary"
            disabled={busy}
            type="button"
            onClick={onClose}
          >
            取消
          </button>
          <button
            className="btn btn-primary"
            disabled={busy}
            form={formId}
            type="submit"
          >
            {busy ? (
              <>
                <LoaderCircle className="spinning" size={15} />
                正在验证
              </>
            ) : (
              action
            )}
          </button>
        </>
      }
    >
      <form
        id={formId}
        autoComplete="off"
        onSubmit={(e) => {
          e.preventDefault();
          void save(e.currentTarget);
        }}
      >
        <fieldset className="action-form" disabled={busy}>
          {account ? (
            <div className="key-summary">
              <strong>{account.name}</strong>
              <span className="mono">{account.masked_key}</span>
            </div>
          ) : (
            <label className="field-label">
              账号名称
              <input
                name="name"
                data-focus
                required
                maxLength={40}
                placeholder="例如，家庭网络"
              />
            </label>
          )}
          <label className="field-label">
            {account ? "新 AccessKey ID" : "AccessKey ID"}
            <input
              name="key"
              data-focus={account ? "" : undefined}
              type="text"
              required
              autoComplete="off"
              spellCheck={false}
              placeholder="输入 AccessKey ID"
            />
          </label>
          <div className="field-label">
            <label htmlFor={formId + "secret"}>
              {account ? "新 AccessKey Secret" : "AccessKey Secret"}
            </label>
            <div className="field-control secret-field">
              <input
                id={formId + "secret"}
                name="secret"
                required
                autoComplete="new-password"
                spellCheck={false}
                type={show ? "text" : "password"}
                placeholder="输入 AccessKey Secret"
              />
              <button
                type="button"
                aria-label={show ? "隐藏密钥" : "显示密钥"}
                className="chrome-action"
                onClick={() => setShow(!show)}
              >
                {show ? <EyeOff size={16} /> : <Eye size={16} />}
              </button>
            </div>
          </div>
          <details open={!!account?.verify_domain} className="verify-domain">
            <summary>指定验证域名（可选）</summary>
            <label className="field-label">
              仅有单个域名权限时填写
              <input
                name="host"
                placeholder="nas.example.com"
                defaultValue={account?.verify_domain}
                spellCheck={false}
              />
            </label>
          </details>
          {account ? (
            account.links.length > 0 && (
              <p>验证通过后，{account.links.length} 项关联服务将使用新密钥。</p>
            )
          ) : (
            <label className="set-default">
              设为默认账号
              <input
                name="primary"
                type="checkbox"
                className="switch-input"
                defaultChecked={first}
                disabled={first}
              />
            </label>
          )}
        </fieldset>
        {error && (
          <p role="alert" className="action-error">
            {error}
          </p>
        )}
      </form>
    </ActionDialog>
  );
}

export default function CloudAccountField({
  value,
  onChange,
  disabled = false,
  selectDefault = false,
}: {
  value: string;
  onChange: (id: string) => void;
  disabled?: boolean;
  selectDefault?: boolean;
}) {
  const { accounts, loaded, refresh, error } = useCloudAccounts();
  const { notify } = useServiceActions();
  const [adding, setAdding] = useState(false);
  const id = useId();
  const preferred = accounts.find((a) => a.is_default);
  useEffect(() => {
    if (selectDefault && !value && preferred) onChange(preferred.id);
  }, [preferred, value, onChange, selectDefault]);
  const missing = value && !accounts.some((a) => a.id === value);
  return (
    <div className="field-label account-field">
      <div>
        <label htmlFor={id}>阿里云账号</label>
        <button
          type="button"
          className="text-button"
          disabled={disabled}
          onClick={() => setAdding(true)}
        >
          <Plus size={13} />
          添加账号
        </button>
      </div>
      <select
        id={id}
        value={value}
        disabled={disabled || !accounts.length}
        onChange={(e) => onChange(e.target.value)}
      >
        <option value="" disabled>
          {!loaded
            ? "正在读取"
            : accounts.length
              ? "选择云服务账号"
              : "暂无账号"}
        </option>
        {missing && (
          <option disabled value={value}>
            {loaded ? "请重新选择账号" : "正在读取"}
          </option>
        )}
        {accounts.map((a) => (
          <option key={a.id} value={a.id}>
            {a.name}
            {a.is_default ? "（默认）" : ""} · 尾号 {a.masked_key.slice(-4)}
          </option>
        ))}
      </select>
      {error && (
        <button
          className="text-button"
          type="button"
          title={error}
          onClick={refresh}
        >
          读取失败，重新加载
        </button>
      )}
      {adding && (
        <CloudAccountForm
          first={loaded && !error && !accounts.length}
          onClose={() => setAdding(false)}
          onSaved={(next) => {
            setAdding(false);
            onChange(next);
            notify("账号已添加并选中");
            window.dispatchEvent(new Event("homenet:accounts-changed"));
            void refresh();
          }}
        />
      )}
    </div>
  );
}
