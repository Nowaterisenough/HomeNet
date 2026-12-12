export interface UpdateProgress {
  phase: "checking" | "downloading" | "retrying" | "verifying" | "installing";
  downloaded: number;
  total: number | null;
  bytes_per_second: number;
  retry: number;
  message: string;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${Math.floor(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export function downloadInfo(progress: UpdateProgress) {
  const { downloaded, total, bytes_per_second: speed } = progress;
  const percent =
    total && total > 0
      ? Math.min(100, Math.floor((100 * downloaded) / total))
      : undefined;
  const size =
    total && total > 0
      ? `${formatBytes(downloaded)} / ${formatBytes(total)}`
      : `已下载 ${formatBytes(downloaded)}`;
  const rate = speed > 0 ? `${formatBytes(speed)}/s` : "";
  return { percent, size, rate };
}
