import { useEffect, useRef, useState } from "react";
import { Channel } from "@tauri-apps/api/core";
import { invokeCommand } from "../lib/tauri";
import type { AppUpdateResult } from "../types";
import type { UpdateProgress } from "../utils/updateProgress";
import { operationError } from "../utils/errors";
import { preferences, startSession, tag, type UpdatePreferences } from "../utils/releaseNotes";

const key = (name: string) => "homenet:updates:" + name;
function read(name: string) {
  try { return localStorage.getItem(key(name)) ?? ""; } catch { return ""; }
}
function save(name: string, value: string) {
  try { localStorage.setItem(key(name), value); } catch { /* Preferences still work in memory. */ }
}
function loadPrefs() {
  try { return preferences(JSON.parse(read("preferences"))); } catch { return preferences(); }
}
const today = () => new Date().toDateString();
const logChanged = () => window.dispatchEvent(new CustomEvent("homenet:logs-refresh"));
type Dialog = { mode: "browse" | "automatic" | "install"; update: AppUpdateResult | null };

export function useAppUpdates(version: string, showSettings: () => void) {
  const [prefs, setPrefs] = useState(loadPrefs);
  const [enabled, setEnabled] = useState(false);
  const [saving, setSaving] = useState(false);
  const [activity, setActivity] = useState<"idle" | "checking" | "staging" | "installing" | "restarting">("idle");
  const [available, setAvailable] = useState<AppUpdateResult | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [progress, setProgress] = useState<UpdateProgress | null>(null);
  const [message, setMessage] = useState("");
  const [tone, setTone] = useState<"normal" | "success" | "error">("normal");
  const [after, setAfter] = useState("");
  const busy = useRef(false);
  const cancelling = useRef(false);
  const [stopping, setStopping] = useState(false);
  const current = tag(version);
  const latest = useRef({ enabled, prefs, dialog });
  latest.current = { enabled, prefs, dialog };

  function status(text: string, color: typeof tone = "normal") {
    setMessage(text);
    setTone(color);
  }

  useEffect(() => {
    let live = true;
    void invokeCommand<boolean>("get_auto_update_check").then((value) => {
      if (live) setEnabled(value);
    }).catch(() => {});
    return () => { live = false; };
  }, []);

  useEffect(() => {
    if (!current) return;
    const session = startSession(read("last"), current, read("after"), read("confirmed"),
      latest.current.prefs.when, read("quiet") === today());
    setAfter(session.after);
    // Delay the write until this is the live mount (including React StrictMode).
    const timer = window.setTimeout(() => {
      save("last", current);
      save("after", session.after);
      if (tag(read("confirmed")) === current) save("confirmed", "");
      if (session.show && latest.current.prefs.when !== "off" && !busy.current &&
          !document.querySelector('[role="dialog"]')) {
        setDialog({mode: "automatic", update: null});
      }
    }, 100);
    return () => window.clearTimeout(timer);
  }, [current]);

  function changePrefs(patch: Partial<UpdatePreferences>) {
    const next = { ...prefs, ...patch };
    if (next.channel !== prefs.channel) {
      setAvailable(null);
      status(enabled ? "" : "渠道已切换，可手动检查更新");
    }
    setPrefs(next);
    save("preferences", JSON.stringify(next));
  }

  async function toggleCheck(value: boolean) {
    setSaving(true);
    try {
      await invokeCommand("set_auto_update_check", { enabled: value });
      setEnabled(value);
      logChanged();
    } catch (error) {
      status(operationError("设置自动检查更新失败", error), "error");
    } finally {
      setSaving(false);
    }
  }

  async function transfer(update: AppUpdateResult, install: boolean) {
    if (busy.current) return;
    busy.current = true;
    cancelling.current = false;
    setActivity(install ? "installing" : "staging");
    setProgress(null);
    let listening = true;
    let stage = "检查更新失败";
    status("正在核对更新版本");
    const onProgress = new Channel<UpdateProgress>((event) => {
      if (!listening) return;
      stage = {
        checking: "检查更新失败", downloading: "下载更新失败", retrying: "下载更新失败",
        verifying: "校验更新失败", installing: "安装更新失败",
      }[event.phase];
      setProgress(event);
      status(event.message || `正在下载 ${tag(update.latest_version)}${event.retry ? "（重试中）" : ""}`);
    });
    const args = { expectedVersion: update.latest_version, channel: prefs.channel, onProgress };
    if (install) save("confirmed", tag(update.latest_version));
    try {
      const result = install
        ? await invokeCommand<AppUpdateResult>("install_app_update", args)
        : await invokeCommand<AppUpdateResult>("prepare_app_update", args);
      if (!install) {
        save("fetchedAt", String(Date.now()));
        save("cancelled", "");
      }
      setAvailable(install ? null : result);
      status(result.message, "success");
    } catch (error) {
      if (install) save("confirmed", "");
      const cancelled = !install && cancelling.current;
      // Never offer an old confirmation after the backend rejected a changed release.
      setAvailable(cancelled ? update : null);
      status(cancelled ? "已取消预下载" : operationError(stage, error), cancelled ? "normal" : "error");
    } finally {
      listening = false;
      setActivity("idle");
      setStopping(false);
      setProgress(null);
      busy.current = false;
      logChanged();
    }
  }

  async function cancelDownload() {
    if (activity !== "staging" || cancelling.current) return;
    cancelling.current = true;
    setStopping(true);
    save("cancelled", tag(available?.latest_version ?? ""));
    try { await invokeCommand("cancel_update_download"); }
    catch (error) {
      cancelling.current = false;
      setStopping(false);
      status(operationError("取消下载失败", error), "error");
    }
  }

  async function check(automatic = false) {
    if (busy.current || latest.current.dialog) return;
    const {channel} = prefs;
    busy.current = true;
    setActivity("checking");
    status("正在检查更新");
    let result: AppUpdateResult | undefined;
    try {
      result = await invokeCommand<AppUpdateResult>("check_app_update", { channel });
      setAvailable(result.status === "available" ? result : null);
      status(result.message, result.status === "up_to_date" ? "success" : "normal");
    } catch (error) {
      status(operationError("检查更新失败", error), "error");
    } finally {
      setActivity("idle");
      busy.current = false;
      logChanged();
    }
    if (result?.status !== "available" || latest.current.dialog) return;
    if (!automatic) {
      if (prefs.when === "before") setDialog({mode: "install", update: result});
      return;
    }
    const elapsed = Date.now() - Number(read("fetchedAt"));
    if (latest.current.enabled && latest.current.prefs.autoDownload && !result.staged && result.can_stage &&
        read("cancelled") !== tag(result.latest_version) && (elapsed >= 86400000 || elapsed < 0)) {
      await transfer(result, false);
    }
  }

  useEffect(() => {
    if (!enabled) return;
    const run = () => { if (latest.current.enabled) void check(true); };
    const first = window.setTimeout(run, 2000);
    const timer = window.setInterval(run, Number(prefs.interval) * 60000);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(timer);
    };
  }, [enabled, prefs.interval, prefs.channel]);

  async function restart() {
    if (busy.current) return;
    busy.current = true;
    setActivity("restarting");
    try { await invokeCommand("restart_app"); }
    catch (error) {
      busy.current = false;
      setActivity("idle");
      status(operationError("重启失败", error), "error");
    }
  }

  function confirm(install: boolean) {
    if (dialog?.mode !== "install" || !dialog.update || busy.current) return;
    setDialog(null);
    showSettings();
    void transfer(dialog.update, install);
  }

  function action() {
    if (busy.current) return;
    if (available) setDialog({mode: "install", update: available});
    else void check();
  }

  return {
    prefs, changePrefs, enabled, saving, toggleCheck, activity, stopping, available, dialog, after,
    message, tone, progress, busy: activity !== "idle", action, cancelDownload, restart,
    browse: () => setDialog({mode: "browse", update: available}),
    close: () => setDialog(null),
    quietToday: (quiet: boolean) => save("quiet", quiet ? today() : ""),
    confirm,
  };
}
export type AppUpdates = ReturnType<typeof useAppUpdates>;
