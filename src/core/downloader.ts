/**
 * Core downloader: multi-source racing with lease-based dynamic range splitting
 *
 * Strategy (see docs/plans/2026-09-16-lease-download-strategy.md):
 *  - The primary issues one Range request for the whole file (a single lease [0, total))
 *  - When a mirror joins, the second half of the slowest-ETA lease's remaining range
 *    is carved out for it
 *  - When a lease completes: 1) overtake a slow right neighbor that has written
 *    little; 2) otherwise take a free lease and resume from its cursor (zero waste);
 *    3) otherwise idle (never exit) until every lease is done
 *  - Slow-source replacement: abort -> lease goes to the free pool (partial file
 *    kept) -> the fastest source seamlessly takes over and resumes
 *  - Servers without Range support: whole-file racing (single-stream), first wins
 *
 *  probe -> initial lease -> warmup -> decide mirrors -> split/takeover
 *  -> replace -> merge -> verify -> commit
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
import { t } from '../i18n.js';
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

/** A lease: the byte range [start, end] (inclusive), written sequentially by one owner */
interface Lease {
  id: number;
  start: number;
  end: number;
  tempPath: string;
  status: 'leased' | 'free' | 'done';
  owner?: string;
  /** When the previous owner released it (new owner waits for its writer to settle) */
  releasedAt?: number;
}

/** a racing worker source */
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
  /** In-flight range: downloaded = absolute bytes in file (rendering); base = takeover baseline (speed) */
  current?: { start: number; end: number; downloaded: number; base: number };
  /** end of the lease I just completed (drives right-neighbor overtake) */
  lastLeaseEnd?: number;
}

/** shared download context */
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
  /** single-stream winner temp file */
  singleWinnerPath?: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Lease boundary shrank after a split: the owner stops the request and re-issues it */
class LeaseResizedError extends Error {}

/** Grace period before taking over a released lease, so the previous writer settles */
const HANDOFF_QUIET_MS = 400;

function minSliceOf(cfg: DownloadConfig): number {
  return cfg.minSliceSize ?? DEFAULT_MIN_SLICE;
}

/**
 * Average throughput including in-flight lease bytes; independent of the 1s
 * sampler so short downloads and fresh starts still get a usable signal.
 */
function avgSpeed(w: Worker): number {
  const total = w.bytesWritten + (w.current ? w.current.downloaded - w.current.base : 0);
  return total / Math.max(1, Date.now() - w.startedAt);
}

/** Current cursor of a lease: the file size is the safe resume point */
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
 * Multi-source racing lease-based download
 * Multi-source racing lease-based download
 */
export async function download(options: DownloadOptions): Promise<DownloadResult> {
  const startedAt = Date.now();
  const { url, output } = options;
  if (!url) throw new Error(t('url is required'));
  if (!output) throw new Error(t('output is required'));

  // Dedupe mirrors: drop duplicates of the primary and of each other (trim, keep order)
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

  // clean stale temp files
  cleanupOldTempFiles(outPath);

  // probe primary
  const primaryProbe = await probe(url, {
    connectTimeout: cfg.connectTimeout,
    timeout: cfg.timeout,
  });
  const contentLength = primaryProbe.contentLength;
  const supportsRange = primaryProbe.supportsRange;

  // resume: output already complete, or a resumable merged temp file exists
  if (contentLength !== undefined) {
    try {
      if (fs.statSync(outPath).size === contentLength) {
        return summarize(outPath, contentLength, [], startedAt, []);
      }
    } catch {
      // not there yet
    }
    const merged = findResumableMerged(outPath, contentLength);
    if (merged && (await tryResumeMerged(merged, outPath, cfg))) {
      return summarize(outPath, contentLength, [], startedAt, []);
    }
  }

  // 2) initial lease: the primary requests the whole file (no Range -> single-stream)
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
    // downloaded bytes: actual temp file sizes (smooth; counts partial writes across takeovers)
    const downloadedBytes =
      ctx.leases.length > 0
        ? ctx.leases.reduce((sum, l) => {
            let size = 0;
            try {
              size = fs.statSync(l.tempPath).size;
            } catch {
              // ignore
            }
            return sum + Math.min(size, l.end - l.start + 1);
          }, 0)
        : ctx.workers.reduce((sum, w) => sum + w.bytesWritten, 0);
    const total = ctx.contentLength ?? downloadedBytes;
    // instant speed; fall back to the average while the sampler lags (avoids 0 B/s)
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

  // 3) mirror-start decision (unchanged speed-threshold logic)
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
    // immediate primary failure → start mirrors regardless of size
    if (ctx.primaryFailedImmediately) {
      startMirrors();
      return;
    }
    if (shouldStartMirrors()) startMirrors();
  };

  const startWorker = (w: Worker): void => {
    ctx.workers.push(w);
    // Sample live lease increments minus the takeover baseline (only bytes this
    // source added), otherwise bytesWritten is constant until a lease completes
    // and the sampled speed stays at zero.
    w.monitor.startSampling(() => w.bytesWritten + (w.current ? w.current.downloaded - w.current.base : 0));
    void runWorker(w, ctx, emitProgress).catch((err) => {
      w.error = err as Error;
      w.status = 'failed';
      ctx.lastError = ctx.lastError ?? (err as Error);
      // any HTTP 4xx/5xx or network-level failure -> start mirrors early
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

  // start primary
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

  // decide after warmup
  const warmupTimer = setTimeout(() => maybeStartMirrors(), cfg.primaryWarmupTime ?? 5000);

  // 6) slow-source replacement: abort the slow source, its lease goes to the
  //    free pool and the fastest source seamlessly resumes from its cursor.
  //    Only lease holders are compared; idle sources are exempt (speed 0 does
  //    not mean slow). With a single holder plus idle waiters, hand over when
  //    the holder is below the absolute speedThreshold.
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
        lease.releasedAt = Date.now(); // let the slow writer settle before takeover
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
      // single holder + idle waiters: below the absolute threshold -> hand over
      const holder = holders[0];
      if (avgSpeed(holder) < (cfg.speedThreshold ?? 512 * 1024)) {
        holder.slowChecks += 1;
        if (holder.slowChecks >= REPLACEMENT_CONFIG.maxSlowChecks) condemn(holder);
      } else {
        holder.slowChecks = 0;
      }
    }
  }, cfg.replaceCheckInterval ?? 10_000);

  // progress tick
  const progressTimer = setInterval(emitProgress, 1000);

  try {
    // wait for completion
    await waitForCompletion(ctx, cfg);
    if (!ctx.done) {
      throw ctx.lastError ?? new Error(t('Download failed: no source could complete'));
    }

    // mark workers completed
    for (const w of ctx.workers) {
      if (w.status === 'active') w.status = 'completed';
    }

    // integrity check + merge
    const mergedPath = path.join(dir, getMergedTempFileName(outPath));
    if (ctx.leases.length > 0) {
      const sorted = [...ctx.leases].sort((a, b) => a.start - b.start);
      let pos = 0;
      for (const l of sorted) {
        if (l.status !== 'done') {
          throw new Error(`${t('Lease not done')}: ${l.id}`);
        }
        if (l.start !== pos) {
          throw new Error(`${t('Lease gap')}: expected start ${pos}, got ${l.start}`);
        }
        pos = l.end + 1;
      }
      if (ctx.contentLength !== undefined && pos !== ctx.contentLength) {
        throw new Error(`${t('Lease coverage mismatch')}: ${pos}/${ctx.contentLength}`);
      }
      await mergeChunks(
        sorted.map((l) => ({ start: l.start, end: l.end, tempPath: l.tempPath })),
        mergedPath
      );
    } else {
      // single-stream: winner temp file is the result
      const winner = ctx.singleWinnerPath;
      if (!winner || !fs.existsSync(winner)) {
        throw new Error(t('No download produced output'));
      }
      fs.renameSync(winner, mergedPath);
    }

    // verify checksum
    if (cfg.checksum) {
      const validation = await validateFile(mergedPath, cfg.checksum, cfg.checksumAlgorithm ?? 'sha256');
      if (!validation.valid) {
        throw new Error(
          `${t('Checksum mismatch')}: expected ${cfg.checksum}, got ${validation.actual ?? 'n/a'}`
        );
      }
    }

    // atomic commit
    commitMerged(mergedPath, outPath);
    committed = true;

    // cleanup
    removeAllTempFiles(outPath);

    const finalSize = contentLength ?? fs.statSync(outPath).size;
    return summarize(outPath, finalSize, ctx.workers, startedAt, ctx.leases);
  } finally {
    clearTimeout(warmupTimer);
    clearInterval(replaceCheck);
    clearInterval(progressTimer);
    for (const w of ctx.workers) {
      w.controller.abort();
      w.monitor.stopSampling(); // stop speed-sampling timers (leak fix)
    }
    // Not committed (download/merge/checksum failure): remove range and
    // single-stream temp files, keep merged for resume. Success already ran
    // removeAllTempFiles.
    if (!committed) removeNonMergedTempFiles(outPath);
  }
}

/** try to resume from an existing merged temp file */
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

/** wait until all leases done or all workers failed */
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
        throw ctx.lastError ?? new Error(t('No active workers and leases pending'));
      }
    } else {
      // single-stream: wait for a worker to finish (downloadSingle sets ctx.done)
      const active = ctx.workers.some((w) => w.status === 'active' && !w.aborted);
      if (!active && ctx.workers.length > 0) {
        throw ctx.lastError ?? new Error(t('All sources failed'));
      }
    }
    await sleep(100);
  }
  throw new Error(`${t('Download timeout')} (${(cfg.timeout ?? 300_000) * 3}ms)`);
}

/** worker loop: hold, take over, or split leases */
async function runWorker(w: Worker, ctx: Ctx, emit: () => void): Promise<void> {
  const cfg = ctx.cfg;

  // single-stream (no Range): whole-file racing, first to finish wins
  if (ctx.leases.length === 0) {
    await downloadSingle(w, ctx, emit);
    return;
  }

  for (;;) {
    if (w.aborted || ctx.done) return;

    // 1) lease I already hold
    let lease = ctx.leases.find((l) => l.status === 'leased' && l.owner === w.id);
    // 2) free pool (leftmost gap first)
    if (!lease) lease = takeFreeLease(ctx, w);
    // 3) overtake: right neighbor much slower and barely written -> abort, take over
    if (!lease) lease = tryOvertakeRightNeighbor(ctx, w);
    // 4) split the slowest lease's second half (bounded by maxLeases)
    if (!lease && ctx.leases.length < ctx.maxLeases) lease = splitSlowestLease(ctx, w);

    if (!lease) {
      // nothing to do: stay alive waiting for splits/releases; exit only when all done
      if (ctx.leases.every((l) => l.status === 'done')) {
        w.status = 'completed';
        emit();
        return;
      }
      await sleep(150);
      continue;
    }

    // download (with retries)
    let ok = false;
    let resized = false;
    let writtenNow = 0;
    for (let attempt = 0; attempt <= (cfg.retries ?? 0) && !w.aborted; attempt++) {
      if (attempt > 0) await sleep(cfg.retryDelay ?? 0);
      try {
        const r = await downloadLeaseToFile(w, lease, ctx);
        writtenNow = r.written;
        ok = r.done;
        resized = !r.done; // lease shrank after a split; re-request the new boundary
        break;
      } catch (err) {
        const e = err as Error & { status?: number };
        if (w.aborted) break; // replaced or aborted
        if (isImmediateFailure(e, e.status)) break; // immediate failure: no retry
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

    // resize interruption and the lease is still mine -> resume the new boundary
    if (resized && !w.aborted && lease.owner === w.id && lease.status === 'leased') {
      w.bytesWritten += writtenNow;
      continue;
    }

    // failure: release only leases still owned by me (may have been taken over)
    if (lease.owner === w.id) {
      lease.status = 'free';
      lease.owner = undefined;
    }
    emit();
    if (w.aborted) return; // replaced or aborted
    w.status = 'failed';
    w.aborted = true;
    w.controller.abort();
    emit();
    return;
  }
}

/** Take a free lease: leftmost gap first (sequential completion) */
function takeFreeLease(ctx: Ctx, w: Worker): Lease | undefined {
  const frees = ctx.leases.filter((l) => l.status === 'free').sort((a, b) => a.start - b.start);
  const lease = frees[0];
  if (!lease) return undefined;
  lease.status = 'leased';
  lease.owner = w.id;
  return lease;
}

/**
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

  // abort the neighbor; the lease stays leased with me as owner and resumes from its cursor
  other.aborted = true;
  other.status = 'failed';
  other.controller.abort();
  neighbor.owner = w.id;
  neighbor.releasedAt = Date.now(); // let the previous writer settle before resuming
  return neighbor;
}

/**
 * Split the second half of the slowest-ETA lease's remaining range for a new worker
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
    if (remaining < minSlice * 2) continue; // both halves must be >= minSlice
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
  best.end = mid - 1; // shrink the lease; the written prefix stays in its temp file
  ctx.leases.push(lease);
  return lease;
}

/**
 * Download a lease: resume from the existing temp file size through end
 *
 * Returns {done, written}: done=false means the boundary shrank; re-request it
 */
async function downloadLeaseToFile(
  w: Worker,
  lease: Lease,
  ctx: Ctx
): Promise<{ done: boolean; written: number }> {
  // taking over a released lease: wait for the previous writer to settle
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
    // not there yet
  }
  if (have > leaseSize) have = 0; // corrupt leftover: rewrite
  if (have >= leaseSize) return { done: true, written: 0 }; // already complete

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
          // boundary shrank after a split: stop; the worker re-requests the new range
          if (lease.end !== endAtStart) throw new LeaseResizedError();
          let buffer: Buffer;
          if (skipBytes > skipped) {
            // server ignored Range: skip leading bytes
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
            if (w.current) w.current.downloaded = written; // live position progress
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
        // deliberate shrink: flush what we have and let the worker re-request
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

    // verify lease size
    if (written < leaseSize) {
      throw new Error(`${t('Lease incomplete')}: ${written}/${leaseSize} bytes`);
    }
    return { done: true, written: written - have };
  } finally {
    w.current = undefined;
  }
}

/** no-Range mode: full-file racing */
async function downloadSingle(w: Worker, ctx: Ctx, emit: () => void): Promise<void> {
  const tempPath = path.join(path.dirname(ctx.output), getMergedTempFileName(ctx.output) + '.single-' + w.id);
  // end<=0 = unknown length, renderer falls back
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
        // first completed worker wins, abort others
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

/** OO wrapper over download() */
export class Downloader {
  private options: DownloadOptions;

  constructor(options: DownloadOptions) {
    this.options = options;
  }

  /** start download */
  start(): Promise<DownloadResult> {
    return download(this.options);
  }
}

/** summarize result */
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
