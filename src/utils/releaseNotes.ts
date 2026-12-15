export interface Change {
  type: string;
  scope?: string;
  title: string;
  breaking?: boolean;
}
export interface Release {
  version: string;
  changes: Change[];
  previous?: string;
  notes?: string;
}
export interface Feed {
  schema: number;
  releases: Release[];
}
export type UpdatePreferences = {
  channel: "every" | "daily" | "stable";
  interval: "30" | "60" | "360" | "1440";
  when: "before" | "after" | "off";
  badge: boolean;
  autoDownload: boolean;
};

export function preferences(value: Partial<UpdatePreferences> = {}): UpdatePreferences {
  return {
    channel: value.channel === "stable" || value.channel === "daily" ? value.channel : "every",
    interval: value.interval === "30" || value.interval === "60" || value.interval === "1440" ? value.interval : "360",
    when: value.when === "off" || value.when === "after" ? value.when : "before",
    badge: value.badge !== false,
    autoDownload: value.autoDownload === true,
  };
}

export function tag(value: string): string {
  const parts = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(value.trim());
  return parts && parts.slice(1).every((part) => Number.isSafeInteger(Number(part)))
    ? "v" + parts.slice(1).join(".") : "";
}

function compare(a: string, b: string) {
  const left = a.slice(1).split(".").map(Number);
  const right = b.slice(1).split(".").map(Number);
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
}

export function startSession(
  lastRun: string, current: string, previous: string, confirmed: string,
  when: UpdatePreferences["when"], quiet: boolean,
) {
  const last = tag(lastRun), now = tag(current);
  const upgraded = !!last && !!now && compare(now, last) > 0;
  const saved = tag(previous);
  const after = upgraded ? last : last === now && saved && compare(saved, now) < 0 ? saved : "";
  return {
    after,
    show: upgraded && !quiet && when !== "off" && (when === "after" || tag(confirmed) !== now),
  };
}

export function selectReleases(rows: Release[], after: string, target: string, before = 0) {
  const top = tag(target), floor = tag(after);
  const seen = new Set<string>();
  const selected: Release[] = [];
  if (!top) return selected;
  for (const row of rows) {
    const v = tag(row.version);
    if (!v || seen.has(v) || compare(v, top) > 0) continue;
    if (!before && (floor ? compare(v, floor) <= 0 : v !== top)) continue;
    selected.push({ ...row, version: v });
    seen.add(v);
  }
  selected.sort((a, b) => compare(b.version, a.version));
  return before ? selected.slice(0, before + Number(seen.has(top))) : selected;
}

const headings = [
  ["feature", "新功能", "features", "new features", "功能", "feat"],
  ["improvement", "改进", "improvements", "优化"],
  ["performance", "性能改进", "performance improvements", "性能优化", "perf"],
  ["fix", "错误修复", "修复", "bug fixes", "bugfixes", "fixes", "bug修复", "缺陷修复"],
  ["security", "安全"],
  ["change", "其他变更", "changes", "更新", "变更"],
  ["documentation", "文档", "docs"],
  ["other", "其他更新", "维护", "其他", "ci / 构建"],
];
function category(name: string) {
  const key = name.trim().toLowerCase().replace(/\s*(?:[（(]\d+[)）]|[:：])$/, "");
  return headings.find((words) => words.includes(key))?.[0] ?? "other";
}

// Legacy GitHub bodies are parsed as text, never injected as HTML.
export function markdownChanges(markdown: string): Change[] {
  const out: Change[] = [];
  let type = "change", skip = 0;
  for (const line of markdown.split(/\r?\n/).map((s) => s.trim())) {
    const heading = /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
    if (heading) {
      if (skip && heading[1].length > skip) continue;
      skip = /^(安装|下载|安装包说明|install|download|contributors)$/i.test(heading[2]) ? heading[1].length : 0;
      type = category(heading[2]);
      continue;
    }
    if (!line || skip || /^(?:---|<!--|!\[|\||\*{0,2}Full Changelog)/i.test(line)) continue;
    let title = line.replace(/^[-+*]\s+/, "")
      .replace(/\s+by @\S+ in https:\/\/github\.com\/\S+$/i, "")
      .replace(/\[([^\]]+)\]\(https?:\/\/[^)]+\)/g, "$1")
      .replace(/\\([\\*_\[\]])/g, "$1");
    const prefix = /^([a-z]+)(?:\(([^()]+)\))?(!)?:\s+(.+)$/i.exec(title);
    if (prefix) title = prefix[4];
    const breaking = !!prefix?.[3] || title.startsWith("**破坏性变更** ");
    out.push({
      type: prefix ? category(prefix[1]) : type,
      scope: prefix?.[2] ?? "",
      title: title.replace(/^\*\*破坏性变更\*\*\s*/, ""),
      breaking,
    });
  }
  return out;
}

export function sections(rows: Release[], interests: string[] = []) {
  const groups = headings.map(([type, label]) => ({
    type, label, secondary: type === "documentation" || type === "other",
    items: [] as { title: string; version: string; relevant: boolean }[],
  }));
  const seen = new Set<string>();
  for (const row of rows) {
    const changes = row.changes.length ? row.changes : markdownChanges(row.notes ?? "");
    for (const change of changes) {
      if (!change.title.trim()) continue;
      const type = category(change.type);
      const title = (change.breaking ? "破坏性变更 · " : "") + change.title.trim();
      const key = type + "\0" + title;
      if (seen.has(key)) continue;
      seen.add(key);
      const group = groups.find((entry) => entry.type === type)!;
      if (change.breaking) group.secondary = false;
      const relevant = interests.some((term) => term === change.scope || title.includes(term));
      group.items.push({ title, version: row.version, relevant });
    }
  }
  for (const group of groups) group.items.sort((a, b) => Number(b.relevant) - Number(a.relevant));
  return groups.filter((g) => g.items.length);
}
