/**
 * Temporary file naming and management utilities
 */

import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { TEMP_FILE_CONFIG } from '../config.js';

/**
 * Generate a short hash for a string
 */
export function generateShortHash(input: string, length: number = TEMP_FILE_CONFIG.hashLength): string {
  const hash = crypto.createHash('sha256').update(input).digest('hex');
  return hash.slice(0, length);
}

/**
 * Get temporary file name for a chunk
 *
 * Format: .justget-{basename}-{hash}-{source}-{chunk}.{ext}
 */
export function getTempFileName(
  originalName: string,
  sourceId: string,
  chunkIndex: number
): string {
  const basename = path.basename(originalName);
  const ext = path.extname(originalName);
  const nameWithoutExt = ext ? basename.slice(0, -ext.length) : basename;
  const hash = generateShortHash(originalName);

  return `${TEMP_FILE_CONFIG.prefix}${nameWithoutExt}-${hash}-${sourceId}-${chunkIndex}${ext}`;
}

/**
 * Get merged temporary file name
 *
 * Format: .justget-{basename}-{hash}.merged{ext}
 */
export function getMergedTempFileName(originalName: string): string {
  const basename = path.basename(originalName);
  const ext = path.extname(originalName);
  const nameWithoutExt = ext ? basename.slice(0, -ext.length) : basename;
  const hash = generateShortHash(originalName);

  return `${TEMP_FILE_CONFIG.prefix}${nameWithoutExt}-${hash}.merged${ext}`;
}

/**
 * Get the directory for temporary files
 */
export function getTempDir(targetPath: string): string {
  return path.dirname(path.resolve(targetPath));
}

/**
 * Check if a path is a JustGet temporary file
 */
export function isTempFile(filePath: string): boolean {
  const basename = path.basename(filePath);
  return basename.startsWith(TEMP_FILE_CONFIG.prefix);
}

/**
 * 分块临时文件：.justget-{name}-{hash}-{source}-{index}{ext}
 * Chunk temp file pattern
 */
const CHUNK_TEMP_RE = /^\.justget-(.+)-([0-9a-f]{5,})-([^-]+)-(\d+)(\.[^.]*)?$/;

/**
 * 区间租约临时文件：.justget-{name}-{hash}-r{start}{ext}
 * Range-lease temp file pattern
 */
const RANGE_TEMP_RE = /^\.justget-(.+)-([0-9a-f]{5,})-r(\d+)(\.[^.]*)?$/;

/**
 * merged 临时文件：.justget-{name}-{hash}.merged{ext}
 * Merged temp file pattern
 */
const MERGED_TEMP_RE = /^\.justget-(.+)-([0-9a-f]{5,})\.merged(\.[^.]*)?$/;

/**
 * Get base original filename from temp filename
 * 支持分块与 merged 两种格式 / supports both chunk and merged formats
 */
export function getOriginalFromTemp(tempPath: string): string {
  const basename = path.basename(tempPath);
  const rangeMatch = RANGE_TEMP_RE.exec(basename);
  if (rangeMatch) return rangeMatch[1] + (rangeMatch[4] ?? '');
  const chunkMatch = CHUNK_TEMP_RE.exec(basename);
  if (chunkMatch) return chunkMatch[1] + (chunkMatch[5] ?? '');
  const mergedMatch = MERGED_TEMP_RE.exec(basename);
  if (mergedMatch) return mergedMatch[1] + (mergedMatch[3] ?? '');
  return basename;
}

/**
 * Extract hash from temp filename
 * 支持分块与 merged 两种格式 / supports both chunk and merged formats
 */
export function getHashFromTemp(tempPath: string): string | null {
  const basename = path.basename(tempPath);
  const rangeMatch = RANGE_TEMP_RE.exec(basename);
  if (rangeMatch) return rangeMatch[2];
  const chunkMatch = CHUNK_TEMP_RE.exec(basename);
  if (chunkMatch) return chunkMatch[2];
  const mergedMatch = MERGED_TEMP_RE.exec(basename);
  if (mergedMatch) return mergedMatch[2];
  return null;
}

/**
 * 区间租约临时文件名：.justget-{name}-{hash}-r{start}{ext}
 * 以区间起点命名，切分/接管/跨会话恢复时确定性可解析
 * Range-lease temp name keyed by start offset (deterministic for splits & resume)
 */
export function getRangeTempFileName(originalName: string, start: number): string {
  const basename = path.basename(originalName);
  const ext = path.extname(originalName);
  const nameWithoutExt = ext ? basename.slice(0, -ext.length) : basename;
  const hash = generateShortHash(originalName);

  return `${TEMP_FILE_CONFIG.prefix}${nameWithoutExt}-${hash}-r${start}${ext}`;
}

/**
 * 从区间临时文件名解析起点（非区间文件返回 null）
 * Parse start offset from a range temp file name (null if not a range temp)
 */
export function getRangeStartFromTemp(tempPath: string): number | null {
  const match = RANGE_TEMP_RE.exec(path.basename(tempPath));
  return match ? parseInt(match[3], 10) : null;
}