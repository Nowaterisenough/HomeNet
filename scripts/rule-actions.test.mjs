import assert from "node:assert/strict";
import test from "node:test";
import { ruleActionResult } from "../src/utils/ruleActions.ts";

const statuses = [
  { id: "ok", status: "正常" },
  { id: "busy", status: "冲突" },
  { id: "missing", status: "证书缺失" },
];

test("only statuses of selected rules contribute to the action result", () => {
  assert.equal(ruleActionResult(statuses, ["ok"], "enable").type, "success");
  assert.equal(ruleActionResult(statuses, ["busy"], "disable").type, "success");
  assert.equal(ruleActionResult([], ["deleted"], "delete").type, "success");
});

test("a mixed batch reports each type of listener error", () => {
  const mixed = ruleActionResult(statuses, ["ok", "busy", "missing"], "enable");
  assert.equal(mixed.type, "error");
  assert.match(mixed.message, /2 条规则.*冲突、证书缺失/);
});
