/**
 * 核心下载器：多源竞速 + 租约式动态区间下载
 * Core downloader: multi-source racing with lease-based dynamic range splitting
 *
 * 策略 / Strategy（详见 docs/plans/2026-09-16-lease-download-strategy.md）:
 *  - 主源一次 Range 请求整个文件（单个租约 [0, total)）
 *  - 副本加入时，从"预计完成最晚"的租约剩余区间的后半切一段给新副本
 *  - 租约写完：① 右邻明显慢且已写不多 → 中止右邻，接管续写（碾过）
 *              ② 自由区间池非空 → 续租（从已写 cursor 续写，零浪费）
 *              ③ 否则休眠等待（不退出），全部租约 done 后才退出
 *  - 慢源替换：中止 → 租约进自由池（保留部分文件）→ 快源完成后无缝接管续写
 *  - 服务器不支持 Range：整文件竞速（单流模式），先完成者胜出
 *
 * 流程 / Flow:
 *  探测(probe) → 初始租约(initial lease) → 主源预热(warmup) → 决策(decide mirrors)
 *  → 切分/接管(split/takeover) → 慢源替换(replace) → 合并(merge) → 校验(verify) → 提交(commit)
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { createWriteStream } from 'node:fs';
import {
  mergeConfig,
  validateConfig,
  isImmediateFailure,
  REPLACEMENT_CONFIG,
} from '../config.js';
import { SpeedMonitor } from '../speed/speed-monitor.js';
import { probe, openRangeStream, consumeBody, HttpError } from './http.js';
import {
  cleanupOldTempFiles,
  buildLeaseTempPath,
  findResumableMerged,
  mergeChunks,
  commitMerged,
  removeAllTempFiles,
  removeNonMergedTempFiles,
} from './temp.js';
import { validateFile } from '../utils/validator.js';
import { getMergedTempFileName } from '../utils/hash.js';
import type {
  DownloadOptions,
  DownloadConfig,
  DownloadResult,
  ProgressInfo,
  SourceProgress,
  SourceResult,
  SourceStatus,
} from '../types.js';

const DEFAULT_MIN_SLICE = 4 * 1024 * 1024;
const DEFAULT_OVERTAKE_RATIO = 0.5;

/** 区间租约：由一个源独占、从 start 顺序写到 end（均含端）/ a lease: [start, end] owned by one worker */
interface Lease {
  id: number;
  start: number;
  end: number;
  tempPath: string;
  status: 'leased' | 'free' | 'done';
  owner?: string;
  /** 被前手释放的时间（新持有者下载前需等前手写流停稳） */
  releasedAt?: number;
}

/** 工作源 / a racing worker source */
interface Worker {
  id: string;
  url: string;
  isPrimary: boolean;
  supportsRange: boolean;
  monitor: SpeedMonitor;
  controller: AbortController;
  aborted: boolean;
  slowChecks: number;
  bytesWritten: number;
  startedAt: number;
  status: SourceStatus;
  error?: Error;
  /** 正在下载的区间：downloaded 为文件绝对已写量（渲染用），base 为本源接管基线（测速用） */
  current?: { start: number; end: number; downloaded: number; base: number };
  /** 最近完成的租约 end（用于右邻碾过判定）/ end of the lease I just completed */
  lastLeaseEnd?: number;
}

/** 下载共享上下文 / shared download context */
interface Ctx {
  output: string;
  contentLength?: number;
  leases: Lease[];
  nextLeaseId: number;
  maxLeases: number;
  workers: Worker[];
  cfg: DownloadConfig;
  done: boolean;
  lastError?: Error;
  mirrorsStarted: boolean;
  primaryFailedImmediately: boolean;
  /** 单流模式（无 Range）胜者临时文件 / single-stream winner temp file */
  singleWinnerPath?: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 租约边界被切分收缩：原源需停止当前请求、以新边界重新发起 */
class LeaseResizedError extends Error {}

/** 接手他人释放的租约前，等待前手写流停稳的兜底时间 */
const HANDOFF_QUIET_MS = 400;

function minSliceOf(cfg: DownloadConfig): number {
  return cfg.minSliceSize ?? DEFAULT_MIN_SLICE;
}

/**
 * 平均吞吐（含进行中租约的实时字节）：不依赖测速采样定时器，
 * 短下载/刚启动时也能立即给出判定依据
 * average throughput incl. in-flight bytes (independent of the 1s sampler)
 */
function avgSpeed(w: Worker): number {
  const total = w.bytesWritten + (w.current ? w.current.downloaded - w.current.base : 0);
  return total / Math.max(1, Date.now() - w.startedAt);
}

/** 租约当前写入位置（文件大小即安全续点）/ current cursor of a lease (file size = safe resume point) */
function leaseCursor(lease: Lease): number {
  const size = (() => {
    try {
      return fs.statSync(lease.tempPath).size;
    } catch {
      return 0;
    }
  })();
  return lease.start + Math.min(size, lease.end - lease.start + 1);
}

/**
 * 多源竞速租约下载
 * Multi-source racing lease-based download
 */
export async function download(options: DownloadOptions): Promise<DownloadResult> {
  const startedAt = Date.now();
  const { url, output } = options;
  if (!url) throw new Error('url is required / url 必填');
  if (!output) throw new Error('output is required / output 必填');

  // URL 去重：主源与镜像、镜像之间重复的忽略（trim 后精确匹配，保序）
  // dedupe: drop mirrors identical to the primary or to each other
  const primary = url.trim();
  const mirrors = [...new Set((options.mirrors ?? []).map((m) => m.trim()))].filter(
    (m) => m.length > 0 && m !== primary
  );

  const cfg = mergeConfig(options.options);
  validateConfig(cfg);

  const result = await runDownload(primary, output, mirrors, cfg);
  const final: DownloadResult = { ...result, duration: Date.now() - startedAt };
  if (cfg.onComplete) cfg.onComplete(final);
  return final;
}

async function runDownload(
  url: string,
  output: string,
  mirrors: string[],
  cfg: DownloadConfig
): Promise<DownloadResult> {
  const startedAt = Date.now();
  const outPath = path.resolve(output);
  const dir = path.dirname(outPath);
  fs.mkdirSync(dir, { recursive: true });

  // 清理过期临时文件 / clean stale temp files
  cleanupOldTempFiles(outPath);

  // 1) 探测主站 / probe primary
  const primaryProbe = await probe(url, {
    connectTimeout: cfg.connectTimeout,
    timeout: cfg.timeout,
  });
  const contentLength = primaryProbe.contentLength;
  const supportsRange = primaryProbe.supportsRange;

  // 断点续传 / resume: 输出已完整 或 merged 临时文件可复用
  if (contentLength !== undefined) {
    try {
      if (fs.statSync(outPath).size === contentLength) {
        return summarize(outPath, contentLength, [], startedAt, []);
      }
    } catch {
      // 不存在则忽略
    }
    const merged = findResumableMerged(outPath, contentLength);
    if (merged && (await tryResumeMerged(merged, outPath, cfg))) {
      return summarize(outPath, contentLength, [], startedAt, []);
    }
  }

  // 2) 初始租约 / initial lease: 主源请求整个文件（不支持 Range 则走单流）
  const leases: Lease[] = [];
  if (supportsRange && contentLength !== undefined && contentLength > 0) {
    leases.push({
      id: 0,
      start: 0,
      end: contentLength - 1,
      tempPath: buildLeaseTempPath(outPath, 0),
      status: 'leased',
      owner: 'primary',
    });
  }

  const ctx: Ctx = {
    output: outPath,
    contentLength,
    leases,
    nextLeaseId: leases.length,
    maxLeases: typeof cfg.chunks === 'number' ? Math.max(1, cfg.chunks) : Number.POSITIVE_INFINITY,
    workers: [],
    cfg,
    done: false,
    mirrorsStarted: false,
    primaryFailedImmediately: false,
  };
  // 是否已原子提交到最终输出（决定失败时是否清理临时文件）
  // whether the output was atomically committed (drives failure cleanup)
  let committed = false;

  const emitProgress = (): void => {
    if (!cfg.onProgress) return;
    const sources: SourceProgress[] = ctx.workers.map((w) => {
      const completed = ctx.leases.filter((l) => l.status === 'done' && l.owner === w.id);
      return {
        id: w.id,
        url: w.url,
        downloadedBytes: w.bytesWritten,
        speed: w.monitor.getCurrentSpeed(),
        status: w.status,
        completedRanges:
          completed.length > 0 ? completed.map((l) => ({ start: l.start, end: l.end })) : undefined,
        activeRange: w.current
          ? { start: w.current.start, end: w.current.end, downloaded: w.current.downloaded }
          : undefined,
      };
    });
    // 已下载口径：逐租约取临时文件实际大小（平滑、含接管续写的部分写入）
    // downloaded bytes: actual temp file sizes (smooth, counts partial writes across takeovers)
    const downloadedBytes =
      ctx.leases.length > 0
        ? ctx.leases.reduce((sum, l) => {
            let size = 0;
            try {
              size = fs.statSync(l.tempPath).size;
            } catch {
              // 忽略
            }
            return sum + Math.min(size, l.end - l.start + 1);
          }, 0)
        : ctx.workers.reduce((sum, w) => sum + w.bytesWritten, 0);
    const total = ctx.contentLength ?? downloadedBytes;
    // 瞬时速度；下载完成/间隙时采样可能为 0，回退为平均速度，避免显示 0 B/s
    // instant speed; falls back to average when sampling hasn't caught up
    const instant = ctx.workers.reduce((sum, w) => sum + w.monitor.getCurrentSpeed(), 0);
    const elapsedMs = Math.max(1, Date.now() - startedAt);
    const speed = instant > 0 ? instant : downloadedBytes > 0 ? (downloadedBytes / elapsedMs) * 1000 : 0;
    const progress: ProgressInfo = {
      downloadedBytes,
      totalBytes: total,
      percentage: total > 0 ? (downloadedBytes / total) * 100 : 0,
      speed,
      eta: speed > 0 ? ((total - downloadedBytes) / speed) * 1000 : 0,
      sources,
    };
    cfg.onProgress(progress);
  };

  // 3) 镜像启动决策 / mirror-start decision（沿用速度阈值逻辑）
  const shouldStartMirrors = (): boolean => {
    const primarySpeed = primaryWorker.monitor.getCurrentSpeed();
    const size = ctx.contentLength ?? 0;
    if (primarySpeed >= (cfg.fastPrimaryThreshold ?? 512 * 1024 * 4)) return false;
    if (size < (cfg.sizeThreshold ?? 50 * 1024 * 1024)) return false;
    if (primarySpeed < (cfg.speedThreshold ?? 512 * 1024)) return true;
    const doneBytes = ctx.leases.reduce(
      (s, l) => s + (l.status === 'done' ? l.end - l.start + 1 : 0),
      0
    );
    if (size > 0 && doneBytes / size < 0.3 && primarySpeed < (cfg.speedThreshold ?? 512 * 1024) * 1.5)
      return true;
    return false;
  };

  const startMirrors = (): void => {
    if (ctx.mirrorsStarted) return;
    ctx.mirrorsStarted = true;
    mirrors.forEach((mirrorUrl, i) => {
      const w: Worker = {
        id: `mirror-${i}`,
        url: mirrorUrl,
        isPrimary: false,
        supportsRange,
        monitor: new SpeedMonitor(),
        controller: new AbortController(),
        aborted: false,
        slowChecks: 0,
        bytesWritten: 0,
        startedAt: Date.now(),
        status: 'active',
      };
      startWorker(w);
    });
  };

  const maybeStartMirrors = (): void => {
    if (ctx.done || ctx.mirrorsStarted || mirrors.length === 0) return;
    // 主源立即失败 → 无条件启动镜像 / immediate primary failure → start mirrors regardless of size
    if (ctx.primaryFailedImmediately) {
      startMirrors();
      return;
    }
    if (shouldStartMirrors()) startMirrors();
  };

  const startWorker = (w: Worker): void => {
    ctx.workers.push(w);
    // 采样含进行中租约的实时增量（减去接管基线，只算本源新增），
    // 否则租约完成前 bytesWritten 恒定、测速恒为 0
    w.monitor.startSampling(() => w.bytesWritten + (w.current ? w.current.downloaded - w.current.base : 0));
    void runWorker(w, ctx, emitProgress).catch((err) => {
      w.error = err as Error;
      w.status = 'failed';
      ctx.lastError = ctx.lastError ?? (err as Error);
      // 任何 HTTP 4xx/5xx 或网络级失败 → 立即失败，提前启动镜像
      if (
        w.isPrimary &&
        (err instanceof HttpError ||
          isImmediateFailure(err as Error & { status?: number }, (err as { status?: number }).status))
      ) {
        ctx.primaryFailedImmediately = true;
        maybeStartMirrors();
      }
    });
  };

  // 4) 启动主源 / start primary
  const primaryWorker: Worker = {
    id: 'primary',
    url,
    isPrimary: true,
    supportsRange,
    monitor: new SpeedMonitor(),
    controller: new AbortController(),
    aborted: false,
    slowChecks: 0,
    bytesWritten: 0,
    startedAt: Date.now(),
    status: 'active',
  };
  startWorker(primaryWorker);

  // 5) 预热后决策 / decide after warmup
  const warmupTimer = setTimeout(() => maybeStartMirrors(), cfg.primaryWarmupTime ?? 5000);

  // 6) 慢源替换检查 / slow-source replacement：中止慢源，租约释放进自由池
  //    （快源完成后无缝接管续写；接管从对方已写 cursor 续，零浪费）
  //    只在「持有租约」的源之间互比；空闲等待源不参与（速度 0 不代表慢）。
  //    唯一持有者 + 空闲等待者时，用绝对阈值（speedThreshold）判定移交。
  const replaceCheck = setInterval(() => {
    if (ctx.done) return;
    const active = ctx.workers.filter((w) => w.status === 'active' && !w.aborted);
    const hasLease = (w: Worker): boolean =>
      ctx.leases.some((l) => l.status === 'leased' && l.owner === w.id);
    const holders = active.filter(hasLease);
    const idle = active.filter((w) => !hasLease(w));
    if (holders.length === 0) return;
    const minReplaceTime = cfg.minReplaceTime ?? 30_000;
    if (Date.now() - startedAt < minReplaceTime) return;

    const condemn = (w: Worker): void => {
      w.aborted = true;
      w.status = 'failed';
      w.controller.abort();
      const lease = ctx.leases.find((l) => l.owner === w.id && l.status === 'leased');
      if (lease) {
        lease.status = 'free';
        lease.owner = undefined;
        lease.releasedAt = Date.now(); // 等慢源写流停稳，接管者再续写
      }
      emitProgress();
    };

    if (holders.length >= 2) {
      const fastest = holders.reduce((a, b) => (avgSpeed(a) > avgSpeed(b) ? a : b));
      const fastestSpeed = avgSpeed(fastest);
      if (fastestSpeed <= 0) return;
      for (const w of holders) {
        if (w === fastest) continue;
        const ratio = avgSpeed(w) / fastestSpeed;
        if (ratio < REPLACEMENT_CONFIG.slowThresholdRatio) {
          w.slowChecks += 1;
          if (w.slowChecks >= REPLACEMENT_CONFIG.maxSlowChecks) condemn(w);
        } else {
          w.slowChecks = 0;
        }
      }
    } else if (idle.length > 0) {
      // 唯一持有者 + 空闲等待者：持有者速度低于绝对阈值 → 移交给空闲者
      const holder = holders[0];
      if (avgSpeed(holder) < (cfg.speedThreshold ?? 512 * 1024)) {
        holder.slowChecks += 1;
        if (holder.slowChecks >= REPLACEMENT_CONFIG.maxSlowChecks) condemn(holder);
      } else {
        holder.slowChecks = 0;
      }
    }
  }, cfg.replaceCheckInterval ?? 10_000);

  // 7) 进度回调 / progress tick
  const progressTimer = setInterval(emitProgress, 1000);

  try {
    // 8) 等待完成 / wait for completion
    await waitForCompletion(ctx, cfg);
    if (!ctx.done) {
      throw ctx.lastError ?? new Error('Download failed: no source could complete / 所有源均失败');
    }

    // 分块模式下 worker 正常退出时不改状态，这里统一标记 / mark workers completed
    for (const w of ctx.workers) {
      if (w.status === 'active') w.status = 'completed';
    }

    // 9) 完整性校验 + 合并 / integrity check + merge
    const mergedPath = path.join(dir, getMergedTempFileName(outPath));
    if (ctx.leases.length > 0) {
      const sorted = [...ctx.leases].sort((a, b) => a.start - b.start);
      let pos = 0;
      for (const l of sorted) {
        if (l.status !== 'done') {
          throw new Error(`Lease ${l.id} not done / 区间未完成`);
        }
        if (l.start !== pos) {
          throw new Error(`Lease gap: expected start ${pos}, got ${l.start} / 区间不连续`);
        }
        pos = l.end + 1;
      }
      if (ctx.contentLength !== undefined && pos !== ctx.contentLength) {
        throw new Error(`Lease coverage mismatch: ${pos}/${ctx.contentLength} / 区间覆盖不完整`);
      }
      await mergeChunks(
        sorted.map((l) => ({ start: l.start, end: l.end, tempPath: l.tempPath })),
        mergedPath
      );
    } else {
      // 单流模式：胜者临时文件即结果 / single-stream: winner temp file is the result
      const winner = ctx.singleWinnerPath;
      if (!winner || !fs.existsSync(winner)) {
        throw new Error('No download produced output / 未产生输出文件');
      }
      fs.renameSync(winner, mergedPath);
    }

    // 10) 校验 / verify checksum
    if (cfg.checksum) {
      const validation = await validateFile(mergedPath, cfg.checksum, cfg.checksumAlgorithm ?? 'sha256');
      if (!validation.valid) {
        throw new Error(
          `Checksum mismatch / 校验和不匹配: expected ${cfg.checksum}, got ${validation.actual ?? 'n/a'}`
        );
      }
    }

    // 11) 原子提交 / atomic commit
    commitMerged(mergedPath, outPath);
    committed = true;

    // 12) 清理 / cleanup
    removeAllTempFiles(outPath);

    const finalSize = contentLength ?? fs.statSync(outPath).size;
    return summarize(outPath, finalSize, ctx.workers, startedAt, ctx.leases);
  } finally {
    clearTimeout(warmupTimer);
    clearInterval(replaceCheck);
    clearInterval(progressTimer);
    for (const w of ctx.workers) {
      w.controller.abort();
      w.monitor.stopSampling(); // 停止测速定时器，防止泄漏 / stop speed-sampling timers (leak fix)
    }
    // 未成功提交（下载失败 / 合并失败 / 校验失败）→ 清理分块/单流临时文件，
    // 仅保留 merged（供断点续传）。成功路径已 removeAllTempFiles。
    if (!committed) removeNonMergedTempFiles(outPath);
  }
}

/** 尝试复用已存在的 merged 临时文件 / try to resume from an existing merged temp file */
async function tryResumeMerged(mergedPath: string, outPath: string, cfg: DownloadConfig): Promise<boolean> {
  try {
    if (cfg.checksum) {
      const validation = await validateFile(mergedPath, cfg.checksum, cfg.checksumAlgorithm ?? 'sha256');
      if (!validation.valid) return false;
    }
    commitMerged(mergedPath, outPath);
    return true;
  } catch {
    return false;
  }
}

/** 等待所有租约完成或全部 worker 失败 / wait until all leases done or all workers failed */
async function waitForCompletion(ctx: Ctx, cfg: DownloadConfig): Promise<void> {
  const deadline = Date.now() + (cfg.timeout ?? 300_000) * 3;
  while (Date.now() < deadline) {
    if (ctx.done) return;
    if (ctx.leases.length > 0) {
      if (ctx.leases.every((l) => l.status === 'done')) {
        ctx.done = true;
        return;
      }
      const active = ctx.workers.some((w) => w.status === 'active' && !w.aborted);
      if (!active) {
        throw ctx.lastError ?? new Error('No active workers and leases pending / 无可用源且仍有区间未完成');
      }
    } else {
      // 单流模式：等某个 worker 完成（downloadSingle 会置 ctx.done）
      const active = ctx.workers.some((w) => w.status === 'active' && !w.aborted);
      if (!active && ctx.workers.length > 0) {
        throw ctx.lastError ?? new Error('All sources failed / 所有源均失败');
      }
    }
    await sleep(100);
  }
  throw new Error(`Download timeout / 下载超时 (${(cfg.timeout ?? 300_000) * 3}ms)`);
}

/** 单个 worker 循环：持有/接管/切分租约并顺序下载 / worker loop: hold, take over, or split leases */
async function runWorker(w: Worker, ctx: Ctx, emit: () => void): Promise<void> {
  const cfg = ctx.cfg;

  // 单流模式（无 Range）：整文件竞速，先完成者胜出
  if (ctx.leases.length === 0) {
    await downloadSingle(w, ctx, emit);
    return;
  }

  for (;;) {
    if (w.aborted || ctx.done) return;

    // 1) 已持有的租约
    let lease = ctx.leases.find((l) => l.status === 'leased' && l.owner === w.id);
    // 2) 自由池（最左空洞优先）
    if (!lease) lease = takeFreeLease(ctx, w);
    // 3) 右邻碾过：对方明显慢且已写不多 → 中止对方，接管续写
    if (!lease) lease = tryOvertakeRightNeighbor(ctx, w);
    // 4) 切分最慢租约的后半（受 maxLeases 上限约束）
    if (!lease && ctx.leases.length < ctx.maxLeases) lease = splitSlowestLease(ctx, w);

    if (!lease) {
      // 无活可干：不退出，等切分/释放；全部 done 才收工
      if (ctx.leases.every((l) => l.status === 'done')) {
        w.status = 'completed';
        emit();
        return;
      }
      await sleep(150);
      continue;
    }

    // 下载（带重试）
    let ok = false;
    let resized = false;
    let writtenNow = 0;
    for (let attempt = 0; attempt <= (cfg.retries ?? 0) && !w.aborted; attempt++) {
      if (attempt > 0) await sleep(cfg.retryDelay ?? 0);
      try {
        const r = await downloadLeaseToFile(w, lease, ctx);
        writtenNow = r.written;
        ok = r.done;
        resized = !r.done; // 租约边界被切分收缩，需以新边界重新请求
        break;
      } catch (err) {
        const e = err as Error & { status?: number };
        if (w.aborted) break; // 被替换/中止 / replaced or aborted
        if (isImmediateFailure(e, e.status)) break; // 立即失败：不再重试
        if (attempt === (cfg.retries ?? 0)) w.error = e;
      }
    }

    if (ok) {
      lease.status = 'done';
      w.lastLeaseEnd = lease.end;
      w.bytesWritten += writtenNow;
      emit();
      continue;
    }

    // 仅「切分收缩中断」且租约仍是我的 → 下一轮以新边界续写（不算失败）
    if (resized && !w.aborted && lease.owner === w.id && lease.status === 'leased') {
      w.bytesWritten += writtenNow;
      continue;
    }

    // 失败：仅释放仍属于自己的租约（可能已被接管）
    if (lease.owner === w.id) {
      lease.status = 'free';
      lease.owner = undefined;
    }
    emit();
    if (w.aborted) return; // 被替换/中止 / replaced or aborted
    w.status = 'failed';
    w.aborted = true;
    w.controller.abort();
    emit();
    return;
  }
}

/** 领取自由租约：最左空洞优先（顺序完成）/ take a free lease: leftmost gap first */
function takeFreeLease(ctx: Ctx, w: Worker): Lease | undefined {
  const frees = ctx.leases.filter((l) => l.status === 'free').sort((a, b) => a.start - b.start);
  const lease = frees[0];
  if (!lease) return undefined;
  lease.status = 'leased';
  lease.owner = w.id;
  return lease;
}

/**
 * 右邻碾过：右邻源速度明显慢且当前租约已写不多时，中止对方并接管其租约
 * Overtake: abort a much slower right neighbor that has written little, take over its lease
 */
function tryOvertakeRightNeighbor(ctx: Ctx, w: Worker): Lease | undefined {
  if (w.lastLeaseEnd === undefined) return undefined;
  const neighbor = ctx.leases.find(
    (l) => l.status === 'leased' && l.start === w.lastLeaseEnd! + 1 && l.owner && l.owner !== w.id
  );
  if (!neighbor) return undefined;
  const other = ctx.workers.find((x) => x.id === neighbor.owner);
  if (!other || other.aborted) return undefined;

  const mySpeed = avgSpeed(w);
  const otherSpeed = avgSpeed(other);
  const ratio = ctx.cfg.overtakeSpeedRatio ?? DEFAULT_OVERTAKE_RATIO;
  const otherWritten = other.current?.downloaded ?? 0;
  if (mySpeed <= 0) return undefined;
  if (otherSpeed >= mySpeed * ratio) return undefined;
  if (otherWritten >= minSliceOf(ctx.cfg)) return undefined;

  // 中止对方；租约保持 leased、owner 改为我，从对方已写 cursor 续写（零浪费）
  other.aborted = true;
  other.status = 'failed';
  other.controller.abort();
  neighbor.owner = w.id;
  neighbor.releasedAt = Date.now(); // 等对方写流停稳再续写
  return neighbor;
}

/**
 * 切分"预计完成最晚"租约的剩余后半给新 worker
 * Split the second half of the slowest-ETA lease for a new worker
 */
function splitSlowestLease(ctx: Ctx, w: Worker): Lease | undefined {
  const minSlice = minSliceOf(ctx.cfg);
  let best: Lease | undefined;
  let bestEta = -1;
  for (const l of ctx.leases) {
    if (l.status !== 'leased' || !l.owner) continue;
    const cursor = leaseCursor(l);
    const remaining = l.end + 1 - cursor;
    if (remaining < minSlice * 2) continue; // 切出的两半都必须 >= minSlice
    const owner = ctx.workers.find((x) => x.id === l.owner);
    const speed = Math.max(1, owner ? owner.monitor.getCurrentSpeed() : 1);
    const eta = remaining / speed;
    if (eta > bestEta) {
      bestEta = eta;
      best = l;
    }
  }
  if (!best) return undefined;

  const cursor = leaseCursor(best);
  const remaining = best.end + 1 - cursor;
  const mid = cursor + Math.floor(remaining / 2);
  const lease: Lease = {
    id: ctx.nextLeaseId++,
    start: mid,
    end: best.end,
    tempPath: buildLeaseTempPath(ctx.output, mid),
    status: 'leased',
    owner: w.id,
  };
  best.end = mid - 1; // 原租约收缩；已写前缀保留在原临时文件
  ctx.leases.push(lease);
  return lease;
}

/**
 * 下载租约：从已有文件大小（安全续点）续写到 end
 * Download a lease: resume from existing temp file size through end
 *
 * 返回 {done, written}：done=false 表示租约边界被切分收缩，需以新边界重新请求
 */
async function downloadLeaseToFile(
  w: Worker,
  lease: Lease,
  ctx: Ctx
): Promise<{ done: boolean; written: number }> {
  // 接手他人释放的租约：等前手写流停稳，避免交叉写入
  if (lease.releasedAt !== undefined) {
    const quiet = HANDOFF_QUIET_MS - (Date.now() - lease.releasedAt);
    if (quiet > 0) await sleep(quiet);
    lease.releasedAt = undefined;
  }

  const leaseSize = lease.end - lease.start + 1;
  const endAtStart = lease.end;
  let have = 0;
  try {
    have = fs.statSync(lease.tempPath).size;
  } catch {
    // 不存在
  }
  if (have > leaseSize) have = 0; // 异常残留：重写
  if (have >= leaseSize) return { done: true, written: 0 }; // 已完整（例如接管时对方刚写完）

  const reqStart = lease.start + have;
  const append = have > 0;
  w.current = { start: lease.start, end: lease.end, downloaded: have, base: have };

  try {
    const stream = await openRangeStream(w.url, reqStart, lease.end, {
      connectTimeout: ctx.cfg.connectTimeout,
      timeout: ctx.cfg.timeout,
      signal: w.controller.signal,
    });

    const ws = createWriteStream(lease.tempPath, { flags: append ? 'a' : 'w' });
    let written = have;
    let skipped = 0;
    const skipBytes = stream.supportsRange ? 0 : reqStart;

    try {
      await consumeBody(
        stream.body,
        async (value) => {
          if (w.aborted) throw new Error('Aborted');
          // 租约边界被切分收缩：停止当前请求，worker 将以新边界重新发起
          if (lease.end !== endAtStart) throw new LeaseResizedError();
          let buffer: Buffer;
          if (skipBytes > skipped) {
            // 服务器忽略 Range 返回全文：跳过前置字节 / server ignored Range: skip leading bytes
            const remain = skipBytes - skipped;
            if (value.byteLength <= remain) {
              skipped += value.byteLength;
              return;
            }
            buffer = Buffer.from(value.subarray(remain));
            skipped = skipBytes;
          } else {
            buffer = Buffer.from(value);
          }
          if (buffer.length > 0) {
            if (!ws.write(buffer)) {
              await new Promise<void>((resolve) => ws.once('drain', resolve));
            }
            written += buffer.length;
            if (w.current) w.current.downloaded = written; // 实时位置进度 / live position progress
          }
        },
        w.controller.signal
      );
      ws.end();
      await new Promise<void>((resolve, reject) => {
        ws.once('finish', resolve);
        ws.once('error', reject);
      });
    } catch (err) {
      if (err instanceof LeaseResizedError) {
        // 主动收缩：保留已写部分，冲刷后返回，worker 以新边界重新请求
        stream.cancel();
        ws.end();
        await new Promise<void>((resolve) => {
          ws.once('finish', () => resolve());
          ws.once('error', () => resolve());
        });
        return { done: false, written: written - have };
      }
      ws.destroy();
      stream.cancel();
      throw err;
    }

    // 校验租约长度 / verify lease size
    if (written < leaseSize) {
      throw new Error(`Lease ${lease.id} incomplete: ${written}/${leaseSize} bytes / 区间不完整`);
    }
    return { done: true, written: written - have };
  } finally {
    w.current = undefined;
  }
}

/** 无 Range 模式：整文件下载竞速，先完成者胜出 / no-Range mode: full-file racing */
async function downloadSingle(w: Worker, ctx: Ctx, emit: () => void): Promise<void> {
  const tempPath = path.join(path.dirname(ctx.output), getMergedTempFileName(ctx.output) + '.single-' + w.id);
  // end<=0 表示总长未知，渲染时退回从 0 填充 / end<=0 = unknown length, renderer falls back
  w.current = { start: 0, end: ctx.contentLength ?? 0, downloaded: 0, base: 0 };
  try {
    const stream = await openRangeStream(w.url, undefined, undefined, {
      connectTimeout: ctx.cfg.connectTimeout,
      timeout: ctx.cfg.timeout,
      signal: w.controller.signal,
    });
    const ws = createWriteStream(tempPath, { flags: 'w' });
    let written = 0;
    try {
      await consumeBody(
        stream.body,
        async (value) => {
          if (w.aborted) throw new Error('Aborted');
          const buffer = Buffer.from(value);
          if (!ws.write(buffer)) {
            await new Promise<void>((resolve) => ws.once('drain', resolve));
          }
          written += buffer.length;
          if (w.current) w.current.downloaded = written;
        },
        w.controller.signal
      );
      ws.end();
      await new Promise<void>((resolve, reject) => {
        ws.once('finish', resolve);
        ws.once('error', reject);
      });
      w.bytesWritten = written;
      w.status = 'completed';
      if (!ctx.done) {
        // 竞速：最先完成者胜出，其余中止 / first completed worker wins, abort others
        ctx.done = true;
        ctx.singleWinnerPath = tempPath;
        for (const other of ctx.workers) {
          if (other !== w && !other.aborted) {
            other.aborted = true;
            other.status = 'failed';
            other.controller.abort();
          }
        }
      }
      emit();
    } catch (err) {
      ws.destroy();
      stream.cancel();
      throw err;
    }
  } finally {
    w.current = undefined;
  }
}

/** 下载器类（download() 的面向对象封装）/ OO wrapper over download() */
export class Downloader {
  private options: DownloadOptions;

  constructor(options: DownloadOptions) {
    this.options = options;
  }

  /** 开始下载 / start download */
  start(): Promise<DownloadResult> {
    return download(this.options);
  }
}

/** 汇总结果 / summarize result */
function summarize(
  outPath: string,
  bytes: number,
  workers: Worker[],
  startedAt: number,
  leases: Lease[]
): DownloadResult {
  const sources: SourceResult[] = workers.map((w) => ({
    id: w.id,
    url: w.url,
    bytes: w.bytesWritten,
    duration: Date.now() - w.startedAt,
    averageSpeed: (w.bytesWritten / Math.max(1, Date.now() - w.startedAt)) * 1000,
    status: w.status,
  }));
  const totalBytes =
    leases.reduce((s, l) => s + (l.status === 'done' ? l.end - l.start + 1 : 0), 0) || bytes;
  const duration = Date.now() - startedAt;
  return {
    path: outPath,
    bytes: totalBytes,
    duration,
    averageSpeed: duration > 0 ? (totalBytes / duration) * 1000 : 0,
    sources,
  };
}
