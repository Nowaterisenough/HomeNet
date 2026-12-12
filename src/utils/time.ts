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
