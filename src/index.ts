/**
 * Public entry point of JustGet
 * Public entry point of JustGet
 */

// planned
export { download, Downloader } from './core/downloader.js';

// Config
export { DEFAULT_CONFIG, mergeConfig, validateConfig, isImmediateFailure } from './config.js';

// Chunk strategy helpers (legacy public utils)
export {
  calculateChunkStrategy,
  calculateChunkSize,
  calculateChunkCount,
  createChunkRanges,
} from './chunks/strategy.js';

// Speed
export { EWMA, calculateInstantSpeed, calculateAverageSpeed, getSpeedStats } from './speed/ewma.js';
export { SpeedMonitor } from './speed/speed-monitor.js';

// Utilities
export {
  generateShortHash,
  getTempFileName,
  getRangeTempFileName,
  getRangeStartFromTemp,
  getMergedTempFileName,
  getTempDir,
  isTempFile,
  getOriginalFromTemp,
  getHashFromTemp,
} from './utils/hash.js';
export { calculateChecksum, validateFile, getFileSize, fileExists } from './utils/validator.js';

// Display (progress rendering & formatting)
export { ProgressRenderer } from './render.js';
export type { ProgressRendererOptions } from './render.js';
export { formatBytes, formatSpeed, formatTime } from './format.js';

// Types
export type {
  DownloadOptions,
  DownloadConfig,
  ProgressInfo,
  SourceProgress,
  DownloadResult,
  SourceResult,
  SourceStatus,
  ReplaceDecision,
  RangeCheckResult,
  ValidationResult,
  DownloadChunk,
  ChunkStrategy,
  Source,
  SpeedStats,
  SpeedSample,
} from './types.js';
