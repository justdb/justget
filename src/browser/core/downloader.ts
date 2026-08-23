/**
 * 核心下载器（浏览器版）：整文件竞速 + 镜像学习缓存，内存存储
 * Browser downloader: full-file racing + learning cache, in-memory
 *
 * 设计要点：
 * 1. 不分块 Range，整文件下载 → 浏览器缓存友好
 * 2. 主源先启动，预热后速度慢则逐步释放镜像（一次一个）
 * 3. 先完成者胜出，其余 abort
 * 4. 全程内存存储（Uint8Array[]），无临时文件
 * 5. 支持 checksum 校验（Web Crypto API）
 * 6. 学习型缓存（localStorage）：记住哪个镜像成功过，下次提为主站
 */

import { mergeConfig, validateConfig, isImmediateFailure, REPLACEMENT_CONFIG } from '../../config.js';
import { SpeedMonitor } from '../../speed/speed-monitor.js';
import { openStream, consumeBody } from './http.js';
import { concatBuffers } from '../utils/buffer.js';
import { digest } from '../utils/hash.js';
import { prioritizeMirrors, recordSuccess } from '../utils/cache.js';
import type {
  DownloadOptions,
  DownloadConfig,
  DownloadResult,
  SourceProgress,
  SourceResult,
  SourceStatus,
} from '../../types.js';

/** 竞速工作源 */
interface Worker {
  id: string;
  url: string;
  isPrimary: boolean;
  monitor: SpeedMonitor;
  controller: AbortController;
  aborted: boolean;
  slowChecks: number;
  bytesWritten: number;
  startedAt: number;
  status: SourceStatus;
  error?: Error;
  chunks: Uint8Array[];
}

/** 下载上下文 */
interface Ctx {
  contentLength?: number;
  workers: Worker[];
  cfg: DownloadConfig;
  done: boolean;
  lastError?: Error;
  mirrorsStartedCount: number;
  primaryFailedImmediately: boolean;
  winner: { chunks: Uint8Array[]; mimeType: string; url: string } | null;
  overallStartedAt: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** checksum 不匹配：可降级错误（剔除胜者源后重跑竞速） */
export class ChecksumMismatchError extends Error {
  constructor(
    public readonly expected: string,
    public readonly actual: string,
    public readonly badUrl: string,
  ) {
    super(`Checksum mismatch: expected ${expected}, got ${actual}`);
    this.name = 'ChecksumMismatchError';
  }
}

/**
 * 多源整文件竞速下载（浏览器版）
 * 主源 → 速度慢则逐步释放镜像 → 先完成者胜出
 */
export async function download(options: DownloadOptions): Promise<DownloadResult> {
  const startedAt = Date.now();
  const { url, mirrors = [] } = options;
  if (!url) throw new Error('url is required');

  const cfg = mergeConfig(options.options);
  validateConfig(cfg);

  // checksum 校验失败 → 剔除胜者源、重跑竞速，直至校验通过或源穷尽
  // （仅在本次调用内降级；不持久化“坏源”——镜像清单是调用方意图，库不默默丢源）
  let candidates = [url, ...mirrors];
  let lastMismatch: ChecksumMismatchError | undefined;
  let result: DownloadResult;
  for (;;) {
    if (candidates.length === 0) {
      throw lastMismatch ?? new Error('Download failed: no source could complete');
    }
    try {
      result = await runDownload(candidates[0]!, candidates.slice(1), cfg, options.url);
      break;
    } catch (err) {
      if (err instanceof ChecksumMismatchError) {
        candidates = candidates.filter((u) => u !== err.badUrl);
        lastMismatch = err;
        continue;
      }
      throw err;
    }
  }
  const final: DownloadResult = { ...result!, duration: Date.now() - startedAt };
  if (cfg.onComplete) cfg.onComplete(final);
  return final;
}

async function runDownload(
  url: string,
  mirrors: string[],
  cfg: DownloadConfig,
  resourceUrl: string,
): Promise<DownloadResult> {
  const startedAt = Date.now();

  // 0) 学习型缓存：上次成功过的镜像直接提为主站
  const reordered = prioritizeMirrors(url, mirrors, resourceUrl);
  url = reordered.primaryUrl;
  mirrors = reordered.mirrors;

  // 1) HEAD 探测（拿文件大小 + Content-Type）
  let contentLength: number | undefined;
  let mimeType = 'application/octet-stream';
  try {
    const headRes = await fetch(url, { method: 'HEAD', redirect: 'follow' });
    if (headRes.ok) {
      const cl = headRes.headers.get('content-length');
      if (cl) contentLength = Number(cl);
      const ct = headRes.headers.get('content-type');
      if (ct) mimeType = ct.split(';')[0].trim();
    }
  } catch { /* 不影响 GET */ }

  const ctx: Ctx = {
    contentLength,
    workers: [],
    cfg,
    done: false,
    mirrorsStartedCount: 0,
    primaryFailedImmediately: false,
    winner: null,
    overallStartedAt: startedAt,
  };

  const emitProgress = (): void => {
    if (!cfg.onProgress) return;
    const sources: SourceProgress[] = ctx.workers.map((w) => ({
      id: w.id, url: w.url,
      downloadedBytes: w.bytesWritten,
      speed: w.monitor.getCurrentSpeed(),
      status: w.status,
    }));
    const downloadedBytes = ctx.winner
      ? ctx.winner.chunks.reduce((s, c) => s + c.byteLength, 0)
      : ctx.workers.reduce((sum, w) => sum + w.bytesWritten, 0);
    const total = contentLength ?? downloadedBytes;
    const instant = ctx.workers.reduce((sum, w) => sum + w.monitor.getCurrentSpeed(), 0);
    const elapsedMs = Math.max(1, Date.now() - startedAt);
    const speed = instant > 0 ? instant : downloadedBytes > 0 ? (downloadedBytes / elapsedMs) * 1000 : 0;
    cfg.onProgress({
      downloadedBytes, totalBytes: total,
      percentage: total > 0 ? (downloadedBytes / total) * 100 : 0,
      speed, eta: speed > 0 ? ((total - downloadedBytes) / speed) * 1000 : 0,
      sources,
    });
  };

  // 2) 镜像启动决策：逐步释放，一次一个
  const needMoreMirrors = (): boolean => {
    if (mirrors.length === 0) return false;
    if (ctx.mirrorsStartedCount >= mirrors.length) return false;
    const active = ctx.workers.filter((w) => w.status === 'active' && !w.aborted);
    if (active.length === 0) return true;
    const fastest = active.reduce((a, b) =>
      a.monitor.getCurrentSpeed() > b.monitor.getCurrentSpeed() ? a : b
    );
    const fastestSpeed = fastest.monitor.getCurrentSpeed();
    if (fastestSpeed >= (cfg.fastPrimaryThreshold ?? 2_048_000)) return false;
    const size = contentLength ?? 0;
    if (size < (cfg.sizeThreshold ?? 50 * 1024 * 1024)) return false;
    if (fastestSpeed < (cfg.speedThreshold ?? 512_000)) return true;
    return false;
  };

  const startNextMirror = (): void => {
    const nextIndex = ctx.mirrorsStartedCount++;
    if (nextIndex >= mirrors.length) return;
    const w: Worker = {
      id: `mirror-${nextIndex}`,
      url: mirrors[nextIndex],
      isPrimary: false,
      monitor: new SpeedMonitor(),
      controller: new AbortController(),
      aborted: false, slowChecks: 0, bytesWritten: 0,
      startedAt: Date.now(), status: 'active', chunks: [],
    };
    startWorker(w);
  };

  const maybeStartMirrors = (): void => {
    if (ctx.done || mirrors.length === 0) return;
    if (ctx.primaryFailedImmediately) {
      while (ctx.mirrorsStartedCount < mirrors.length && !ctx.done) startNextMirror();
      return;
    }
    if (needMoreMirrors()) startNextMirror();
  };

  const startWorker = (w: Worker): void => {
    ctx.workers.push(w);
    w.monitor.startSampling(() => w.bytesWritten);
    void runWorker(w, ctx, emitProgress).catch((err) => {
      w.error = err as Error;
      w.status = 'failed';
      ctx.lastError = ctx.lastError ?? (err as Error);
      if (w.isPrimary && isImmediateFailure(err as Error, (err as any).status)) {
        ctx.primaryFailedImmediately = true;
        maybeStartMirrors();
      }
    });
  };

  // 3) 启动主源
  const primaryWorker: Worker = {
    id: 'primary', url, isPrimary: true,
    monitor: new SpeedMonitor(), controller: new AbortController(),
    aborted: false, slowChecks: 0, bytesWritten: 0,
    startedAt: Date.now(), status: 'active', chunks: [],
  };
  startWorker(primaryWorker);

  // 4) 预热后决策
  const warmupTimer = setTimeout(() => maybeStartMirrors(), cfg.primaryWarmupTime ?? 5000);

  // 5) 定期检查：慢源替换 + 逐步释放镜像
  const replaceCheck = setInterval(() => {
    if (ctx.done) return;
    maybeStartMirrors();
    const active = ctx.workers.filter((w) => w.status === 'active' && !w.aborted);
    if (active.length < 2) return;
    if (Date.now() - startedAt < (cfg.minReplaceTime ?? 30_000)) return;
    const fastest = active.reduce((a, b) =>
      a.monitor.getCurrentSpeed() > b.monitor.getCurrentSpeed() ? a : b
    );
    const fastestSpeed = fastest.monitor.getCurrentSpeed();
    if (fastestSpeed <= 0) return;
    for (const w of active) {
      if (w === fastest) continue;
      const ratio = w.monitor.getCurrentSpeed() / fastestSpeed;
      if (ratio < REPLACEMENT_CONFIG.slowThresholdRatio) {
        if (++w.slowChecks >= REPLACEMENT_CONFIG.maxSlowChecks) {
          w.aborted = true; w.status = 'failed'; w.controller.abort(); emitProgress();
        }
      } else w.slowChecks = 0;
    }
  }, cfg.replaceCheckInterval ?? 10_000);

  // 6) 进度回调
  const progressTimer = setInterval(emitProgress, 200);

  try {
    await waitForCompletion(ctx, cfg);
    if (!ctx.done || !ctx.winner) {
      throw ctx.lastError ?? new Error('Download failed: no source could complete');
    }
    for (const w of ctx.workers) { if (w.status === 'active') w.status = 'completed'; }

    const data = concatBuffers(ctx.winner.chunks);

    // 校验 checksum：不匹配抛 ChecksumMismatchError（由 download() 剔除该源后重跑竞速）
    if (cfg.checksum) {
      const algorithm = cfg.checksumAlgorithm ?? 'sha256';
      const actual = await digest(data, algorithm);
      if (actual !== cfg.checksum.toLowerCase()) {
        throw new ChecksumMismatchError(cfg.checksum.toLowerCase(), actual, ctx.winner.url);
      }
    }

    // 记录成功源到缓存（下次优先使用）
    if (ctx.winner.url !== resourceUrl) {
      recordSuccess(resourceUrl, ctx.winner.url);
    }

    const finalData = cfg.responseType === 'uint8array'
      ? data
      : new Blob([data as BlobPart], { type: mimeType });

    const finalSize = contentLength ?? data.byteLength;
    return summarize(finalData, finalSize, mimeType, ctx.workers, startedAt);
  } finally {
    clearTimeout(warmupTimer);
    clearInterval(replaceCheck);
    clearInterval(progressTimer);
    for (const w of ctx.workers) { w.controller.abort(); w.monitor.stopSampling(); }
  }
}

/** 整体看门狗：默认 timeout×3（竞速 + 慢源替换本身消耗时间，单源
 * timeout 不适合做总限；×3 是竞速场景的经验余量） */
async function waitForCompletion(ctx: Ctx, cfg: DownloadConfig): Promise<void> {
  const overall = (cfg.timeout ?? 300_000) * 3;
  const deadline = Date.now() + overall;
  while (Date.now() < deadline) {
    if (ctx.done) return;
    if (!ctx.workers.some((w) => w.status === 'active' && !w.aborted) && ctx.workers.length > 0) {
      throw ctx.lastError ?? new Error('All sources failed');
    }
    await sleep(100);
  }
  throw new Error(`Download timeout (${overall}ms = timeout×3)`);
}

async function runWorker(w: Worker, ctx: Ctx, emit: () => void): Promise<void> {
  const stream = await openStream(w.url, {
    connectTimeout: ctx.cfg.connectTimeout,
    timeout: ctx.cfg.timeout,
    signal: w.controller.signal,
  });
  try {
    await consumeBody(
      stream.body,
      (chunk) => {
        if (w.aborted) throw new Error('Aborted');
        w.chunks.push(chunk);
        w.bytesWritten += chunk.byteLength;
      },
      w.controller.signal
    );
  } finally {
    stream.cleanup(); // 自然完成也要清 bodyTimer，否则 300s 看门狗悬挂进程
  }
  if (!ctx.done) {
    ctx.done = true;
    ctx.winner = { chunks: w.chunks, mimeType: '', url: w.url };
    w.status = 'completed';
    for (const other of ctx.workers) {
      if (other !== w && !other.aborted) {
        other.aborted = true; other.status = 'failed'; other.controller.abort();
      }
    }
    emit();
  }
}

function summarize(
  data: Blob | Uint8Array, bytes: number, mimeType: string,
  workers: Worker[], startedAt: number
): DownloadResult {
  const sources: SourceResult[] = workers.map((w) => ({
    id: w.id, url: w.url, bytes: w.bytesWritten,
    duration: Date.now() - w.startedAt,
    averageSpeed: (w.bytesWritten / Math.max(1, Date.now() - w.startedAt)) * 1000,
    status: w.status,
  }));
  const duration = Date.now() - startedAt;
  return {
    data, bytes, duration,
    averageSpeed: duration > 0 ? (bytes / duration) * 1000 : 0,
    sources, mimeType,
  };
}

export class Downloader {
  private options: DownloadOptions;
  constructor(options: DownloadOptions) { this.options = options; }
  start(): Promise<DownloadResult> { return download(this.options); }
}