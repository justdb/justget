/**
 * justget browser entry point
 * Browser entry point — import via `justget/browser`
 *
 * Usage:
 *   import { download } from 'justget/browser';
 *   const result = await download({ url: '...', mirrors: [...] });
 */

export { download, Downloader, ChecksumMismatchError } from './core/downloader.js';
export { DEFAULT_CONFIG, mergeConfig, validateConfig, isImmediateFailure } from '../config.js';
export { EWMA, calculateInstantSpeed, calculateAverageSpeed, getSpeedStats } from '../speed/ewma.js';
export { SpeedMonitor } from '../speed/speed-monitor.js';
export { concatBuffers, hexToUint8Array, uint8ArrayToHex } from './utils/buffer.js';
export { digest, generateShortHash } from './utils/hash.js';
export { saveBestSource, loadBestSource, prioritizeMirrors, recordSuccess, cacheKey } from './utils/cache.js';
export type { CachedSource } from './utils/cache.js';

export type {
  DownloadOptions, DownloadConfig, ProgressInfo, SourceProgress,
  DownloadResult, SourceResult, SourceStatus,
  ChunkStrategy, RangeCheckResult, ValidationResult,
  SpeedStats, SpeedSample, DownloadChunk, Source, ReplaceDecision,
} from '../types.js';