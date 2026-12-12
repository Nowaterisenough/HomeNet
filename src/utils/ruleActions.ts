export type RuleAction = "enable" | "disable" | "delete";

export function ruleActionResult(
  rules: { id: string; status: string }[],
  ids: string[],
  action: RuleAction,
) {
  const selected = new Set(ids);
  if (action === "enable") {
    const issues = rules.filter((rule) => selected.has(rule.id) && rule.status !== "正常");
    if (issues.length) {
      return {
        type: "error" as const,
        message: `${issues.length} 条规则未正常启动，${[...new Set(issues.map((rule) => rule.status || "等待启动"))].join("、")}`,
      };
    }
  }
  const verb = { enable: "启用", disable: "停用", delete: "删除" }[action];
  return { type: "success" as const, message: `已${verb} ${selected.size} 条规则` };
}
