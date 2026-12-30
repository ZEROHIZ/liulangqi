/**
 * 副机定时清理模块。
 * 核心职责：
 * 清理 inbox/、data/screenshots/、midscene_run/report/ 中超过 retentionDays（默认 3 天）的历史视频、截图与报告，防止副机硬盘爆满。
 */

import { existsSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";

function cleanDirOlderThan(dirPath, cutoffMs) {
  let removed = 0;
  let freedBytes = 0;
  if (!dirPath || !existsSync(dirPath)) return { removed, freedBytes };

  for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = join(dirPath, entry.name);
    try {
      const st = statSync(full);
      if (st.mtimeMs < cutoffMs) {
        unlinkSync(full);
        removed += 1;
        freedBytes += st.size;
      }
    } catch {
      // 单个文件占用时跳过，留待下轮清理
    }
  }
  return { removed, freedBytes };
}

export function runCleanup(config) {
  const days = Number(config.retentionDays) > 0 ? Number(config.retentionDays) : 3;
  const cutoffMs = Date.now() - days * 24 * 60 * 60 * 1000;
  const targets = [config.inboxDir, config.screenshotsDir, config.reportsDir];

  let totalRemoved = 0;
  let totalFreedBytes = 0;
  for (const dir of targets) {
    const r = cleanDirOlderThan(dir, cutoffMs);
    totalRemoved += r.removed;
    totalFreedBytes += r.freedBytes;
  }

  return {
    retentionDays: days,
    removedFiles: totalRemoved,
    freedMb: Number((totalFreedBytes / (1024 * 1024)).toFixed(2)),
    ranAt: new Date().toISOString(),
  };
}

