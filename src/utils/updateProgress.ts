export interface UpdateProgress {
  phase: "checking" | "downloading" | "retrying" | "verifying" | "installing";
  downloaded: number;
  total: number | null;
  bytes_per_second: number;
  retry: number;
  message: string;
}
