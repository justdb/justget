/**
 * 临时文件生命周期：命名（复用 utils/hash.ts）、清理、合并、原子改名、恢复
 * Temp file lifecycle: naming, cleanup, merging, atomic rename, resume
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { once } from 'node:events';
import {
  generateShortHash,
  getMergedTempFileName,
  getOriginalFromTemp,
  getRangeTempFileName,
  isTempFile,
} from '../utils/hash.js';
import { TEMP_FILE_CONFIG } from '../config.js';

export interface LeaseFile {
  start: number;
  /** 含端字节 / inclusive end offset */
  end: number;
  tempPath: string;
}

/**
 * 清理目标文件同目录下超过 maxAgeHours 的旧临时文件
 * Clean stale temp files (older than maxAgeHours) in the target dir
 */
export function cleanupOldTempFiles(targetPath: string): void {
  const dir = path.dirname(path.resolve(targetPath));
  const hash = generateShortHash(targetPath);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  const now = Date.now();
  for (const entry of entries) {
    if (!entry.isFile() || !isTempFile(entry.name) || !entry.name.includes(hash)) continue;
    try {
      const stat = fs.statSync(path.join(dir, entry.name));
      const ageHours = (now - stat.mtimeMs) / (1000 * 60 * 60);
      if (ageHours > TEMP_FILE_CONFIG.maxAgeHours) {
        fs.unlinkSync(path.join(dir, entry.name));
      }
    } catch {
      // 忽略单个文件失败
    }
  }
}

/**
 * 生成区间租约临时文件路径（按区间起点命名）
 * Build temp file path for a lease keyed by its start offset
 */
export function buildLeaseTempPath(output: string, start: number): string {
  const dir = path.dirname(path.resolve(output));
  return path.join(dir, getRangeTempFileName(output, start));
}

/**
 * 检查是否存在可恢复的 merged 临时文件
 * Check for a resumable merged temp file
 */
export function findResumableMerged(output: string, expectedSize?: number): string | null {
  const merged = path.join(path.dirname(path.resolve(output)), getMergedTempFileName(output));
  try {
    const stat = fs.statSync(merged);
    if (expectedSize !== undefined) {
      if (stat.size < expectedSize * TEMP_FILE_CONFIG.resumeThreshold) return null;
    }
    return merged;
  } catch {
    return null;
  }
}

/**
 * 按 start 顺序合并区间临时文件到 merged 临时文件
 * Merge lease temp files (ordered by start offset) into one merged temp file
 *
 * 每段按租约长度精确读取：写入端极端情况下（resize 后 drain 卡顿）可能
 * 越界多写几个 buffer，超出租约边界的字节在此被忽略，不会污染相邻段。
 *
 * 手动泵数据而非复用 pipeline({end:false})，避免在同一个写流上累积监听器
 * manual pump avoids listener accumulation from repeated pipeline({end:false}) calls
 */
export async function mergeChunks(leaseFiles: LeaseFile[], mergedPath: string): Promise<void> {
  const ordered = [...leaseFiles].sort((a, b) => a.start - b.start);
  const out = fs.createWriteStream(mergedPath, { flags: 'w' });
  let outError: Error | undefined;
  out.on('error', (e) => {
    outError = e;
  });
  try {
    for (const lease of ordered) {
      // 按租约长度精确读取，越界写入的字节被忽略 / read exactly lease length, ignore over-writes
      const expected = lease.end - lease.start + 1;
      const src = fs.createReadStream(lease.tempPath, { end: expected - 1 });
      for await (const data of src) {
        if (outError) throw outError;
        if (!out.write(data)) await once(out, 'drain');
      }
    }
    out.end();
    await once(out, 'finish');
  } finally {
    out.destroy();
  }
}

/**
 * 原子改名：merged 临时文件 → 最终输出文件
 * Atomically move merged temp file to the final output path
 */
export function commitMerged(mergedPath: string, output: string): void {
  fs.renameSync(mergedPath, output);
}

/**
 * 删除该输出文件相关的全部临时文件（chunk + merged）
 * Remove all temp files related to the output (chunks + merged)
 */
export function removeAllTempFiles(output: string): void {
  removeTempFiles(output, { keepMerged: false });
}

/**
 * 删除分块/单流临时文件，保留 merged（供断点续传）
 * Remove chunk/single-stream temp files, keep the merged file (for resume)
 */
export function removeNonMergedTempFiles(output: string): void {
  removeTempFiles(output, { keepMerged: true });
}

/** 内部实现：按是否保留 merged 删除临时文件 / shared impl */
function removeTempFiles(output: string, opts: { keepMerged: boolean }): void {
  const dir = path.dirname(path.resolve(output));
  const hash = generateShortHash(output);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !isTempFile(entry.name) || !entry.name.includes(hash)) continue;
    if (opts.keepMerged && entry.name === getMergedTempFileName(output)) continue;
    try {
      fs.unlinkSync(path.join(dir, entry.name));
    } catch {
      // 忽略
    }
  }
}

export { getOriginalFromTemp };
