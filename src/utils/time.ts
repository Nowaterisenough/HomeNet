export function formatSyncTime(
  value: string,
  fallback = "-",
  now = new Date(),
): string {
  const normalized = value.trim();
  if (!normalized) return fallback;
  const match = normalized.match(/^(\d{4})-(\d\d)-(\d\d)[T ](\d\d:\d\d:\d\d)/);
  if (!match) return normalized;
  const date = new Date(normalized.replace(" ", "T"));
  if (Number.isNaN(date.getTime())) return normalized;
  const pad = (n: number) => String(n).padStart(2, "0");
  const year = date.getFullYear();
  const month = pad(date.getMonth() + 1);
  const day = pad(date.getDate());
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  if (year !== now.getFullYear()) return `${year}-${month}-${day} ${time}`;
  if (date.getMonth() !== now.getMonth() || date.getDate() !== now.getDate())
    return `${month} 月 ${day} 日 ${time}`;
  return `${time}:${pad(date.getSeconds())}`;
}

export function relativeTime(value: string | number, now = Date.now()) {
  const stamp =
    typeof value === "number" ? value : Date.parse(value.replace(" ", "T"));
  if (!Number.isFinite(stamp)) return String(value);
  const minutes = Math.floor((now - stamp) / 60000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return minutes + " 分钟前";
  if (minutes < 1440) return Math.floor(minutes / 60) + " 小时前";
  return Math.floor(minutes / 1440) + " 天前";
}
