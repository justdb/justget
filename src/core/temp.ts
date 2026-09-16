/**
 * Temp file lifecycle: naming (via utils/hash.ts), cleanup, merge, atomic rename, resume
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
  /** inclusive end offset */
  end: number;
  tempPath: string;
}

/**
 * Remove temp files older than maxAgeHours in the output directory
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
      // ignore single-file failures
    }
  }
}

/**
 * Build the temp file path for a lease (keyed by its start offset)
 * Build temp file path for a lease keyed by its start offset
 */
export function buildLeaseTempPath(output: string, start: number): string {
  const dir = path.dirname(path.resolve(output));
  return path.join(dir, getRangeTempFileName(output, start));
}

/**
 * Check for a resumable merged temp file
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
 * Merge lease temp files (ordered by start) into the merged temp file
 * Merge lease temp files (ordered by start offset) into one merged temp file
 *
 * Each range is read exactly lease-length long: under extreme conditions
 * (drain stalls after a resize) a writer may over-write a few buffers past
 * the lease boundary; those bytes are ignored here and never leak into the
 * neighboring segment.
 *
 * Manual pump instead of pipeline({end:false}) to avoid listener buildup
 * on the writer across repeated calls.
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
      // read exactly lease length, ignore over-writes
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
 * Atomically rename the merged temp file to the final output path
 * Atomically move merged temp file to the final output path
 */
export function commitMerged(mergedPath: string, output: string): void {
  fs.renameSync(mergedPath, output);
}

/**
 * Remove every temp file belonging to this output (ranges + merged)
 * Remove all temp files related to the output (chunks + merged)
 */
export function removeAllTempFiles(output: string): void {
  removeTempFiles(output, { keepMerged: false });
}

/**
 * Remove range/single-stream temp files, keep merged (for resume)
 * Remove chunk/single-stream temp files, keep the merged file (for resume)
 */
export function removeNonMergedTempFiles(output: string): void {
  removeTempFiles(output, { keepMerged: true });
}

/** shared impl */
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
      // ignore
    }
  }
}

export { getOriginalFromTemp };
