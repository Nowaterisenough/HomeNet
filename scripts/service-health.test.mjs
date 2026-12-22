import assert from "node:assert/strict";
import test from "node:test";
import {
  certificateHint,
  ddnsIssue,
  filterRules,
  ruleIssue,
  serviceIssues,
  repairKind,
  issueDescription,
} from "../src/utils/serviceHealth.ts";
import { filterLogs, logText } from "../src/utils/logs.ts";
import { formatSyncTime } from "../src/utils/time.ts";

const now = Date.parse("2026-12-12T00:00:00Z");
const forward = {
  id: "a",
  enabled: true,
  status: "正常",
  remark: "家庭 NAS",
  protocol: "TCP",
  listen_addr: "::",
  listen_port: 9000,
  target_ip: "192.0.2.30",
  target_port: 443,
};
const proxy = {
  id: "proxy",
  enabled: true,
  status: "正常",
  tls: "auto",
  protocol: "HTTPS",
  domain: "photos.home.example",
  remark: "照片",
  listen_addr: "::",
  listen_port: 443,
  backend_ip: "2001:db8::1",
  backend_port: 8000,
  certificate_last_error: "",
  certificate_expires_at: "2026-12-26T00:00:00Z",
};

test("overview and tray show enabled service faults before offline warnings", () => {
  const items = serviceIssues([
    { page: "devices", enabled: true, status: "设备离线，等待上线后自动同步" },
    { page: "forward", enabled: false, status: "冲突", listen_port: 3000 },
    { page: "forward", enabled: true, status: "冲突", listen_port: 8124 },
    { page: "proxy", enabled: true, status: "证书缺失" },
    { page: "proxy", enabled: true, status: "正常", renewal_failed: true },
    { page: "devices", enabled: true, status: "HTTP 请求失败，操作超时" },
    { page: "webdav", enabled: true, status: "异常：目录不可用" },
  ]);
  assert.deepEqual(
    items.map((i) => i.label),
    [
      "端口 8124 冲突",
      "证书缺失",
      "签发失败",
      "同步超时",
      "服务异常",
      "设备离线",
    ],
  );
  assert.equal(items.at(-1).tone, "warning");
});

test("new, idle, and successfully synced bindings are not reported as failures", () => {
  for (const status of [
    "",
    "已启用",
    "等待同步",
    "等待下次同步",
    "无需更新，当前值已是 192.0.2.1",
    "已更新：test",
    "已新增：test",
  ])
    assert.equal(ddnsIssue(status), null);
  assert.equal(ddnsIssue("DNS 服务商拒绝请求").label, "同步失败");
});

test("certificate warning starts 14 days before the estimated expiry and ignores stale manual metadata", () => {
  assert.equal(certificateHint("", now), null);
  assert.equal(certificateHint("bad timestamp", now), null);
  assert.equal(
    certificateHint(proxy.certificate_expires_at, now).label,
    "预计剩 14 天",
  );
  assert.equal(ruleIssue(proxy, now - 1), null);
  assert.equal(ruleIssue(proxy, now).tone, "warning");
  assert.equal(ruleIssue({ ...proxy, enabled: false }, now), null);
  assert.equal(ruleIssue({ ...proxy, tls: "manual" }, now), null);
  assert.equal(
    ruleIssue({ ...proxy, certificate_last_error: "failed" }, now).label,
    "签发失败",
  );
  assert.equal(
    ruleIssue(
      { ...proxy, certificate_expires_at: new Date(now).toISOString() },
      now,
    ).tone,
    "error",
  );
  assert.equal(ruleIssue({ ...proxy, status: "冲突" }, now).label, "冲突");
});

test("rule filters respect multiple terms, IPv6 endpoints and disabled statuses", () => {
  const rows = [
    forward,
    { ...forward, id: "b", enabled: false, status: "冲突" },
    { ...forward, id: "c", status: "冲突", listen_port: 9001 },
  ];
  const result = filterRules(rows, "nas 192.0.2", "issue");
  assert.deepEqual(result.counts, {
    all: 3,
    enabled: 2,
    disabled: 1,
    issue: 1,
  });
  assert.deepEqual(
    result.visible.map((r) => r.id),
    ["c"],
  );
  assert.equal(filterRules(rows, "[::]:9000", "disabled").visible[0].id, "b");
  assert.equal(
    filterRules([proxy], "PHOTOS [2001:db8::1]:8000", "enabled").visible.length,
    1,
  );
  assert.equal(filterRules(rows, "not-present", "all").visible.length, 0);
});

test("log search combines severity, module and keywords, preserving copy order", () => {
  const row = {
    time: "2026-12-02 12:00:00",
    level: "error",
    module: "转发",
    message: "NAS 端口 8124 冲突",
  };
  const rows = [row, { ...row, module: "反代" }, { ...row, level: "warning" }];
  assert.deepEqual(filterLogs(rows, "ERROR", "转发", "8124 nas"), [row]);
  assert.deepEqual(filterLogs(rows, "WARN", "", ""), [rows[2]]);
  assert.deepEqual(filterLogs(rows, "", "", ""), rows);
  assert.equal(
    logText(row),
    "2026-12-02 12:00:00 [ERROR] [转发] NAS 端口 8124 冲突",
  );
});

test("an old sync is distinguishable from today's sync in local time", () => {
  const today = new Date(2026, 11, 12, 12);
  assert.equal(formatSyncTime("2026-12-12 11:20:31", "-", today), "11:20:31");
  assert.equal(
    formatSyncTime("2026-12-10 23:51:02", "-", today),
    "12 月 10 日 23:51",
  );
  assert.equal(
    formatSyncTime("2025-12-10 23:51:02", "-", today),
    "2025-12-10 23:51",
  );
  assert.equal(formatSyncTime("", "暂无", today), "暂无");
});

test("quick actions distinguish port conflicts, automatic renewal and manual TLS", () => {
  const conflict = { ...forward, page: "forward", status: "冲突" };
  assert.equal(repairKind(conflict), "port");
  assert.equal(issueDescription(conflict), "TCP 端口 9000 已被占用");
  assert.equal(repairKind({ ...conflict, enabled: false }), null);
  const tls = { page: "proxy", status: "证书错误", enabled: true };
  assert.equal(repairKind(tls), null);
  assert.equal(repairKind({ ...tls, renewal_failed: true }), "cert");
});
