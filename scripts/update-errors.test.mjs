import assert from "node:assert/strict";
import test from "node:test";
import { downloadInfo } from "../src/utils/updateProgress.ts";
import { operationError } from "../src/utils/errors.ts";
test("update error messages contain one operation prefix", () => {
  for (const error of [
    "GitHub HTTP 403",
    "检查更新失败：GitHub HTTP 403",
    "检查更新失败: 检查更新失败：GitHub HTTP 403",
    new Error("检查或安装更新失败：GitHub HTTP 403"),
  ]) {
    assert.equal(
      operationError("检查更新失败", error),
      "检查更新失败：GitHub HTTP 403",
    );
  }
});

test("update progress handles resumed bytes, unknown lengths and slow links", () => {
  const partial = { downloaded: 1536, total: 4096, bytes_per_second: 512 };
  assert.deepEqual(downloadInfo(partial), {
    percent: 37,
    size: "1.5 KiB / 4.0 KiB",
    rate: "512 B/s",
  });
  assert.deepEqual(
    downloadInfo({ downloaded: 2097152, total: null, bytes_per_second: 0 }),
    {
      percent: undefined,
      size: "已下载 2.00 MiB",
      rate: "",
    },
  );
  assert.equal(downloadInfo({ ...partial, downloaded: 4095 }).percent, 99);
  assert.equal(downloadInfo({ ...partial, downloaded: 4096 }).percent, 100);
});
