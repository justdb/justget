/**
 * multi-line TTY progress renderer
 *
 * two regions on screen:
 *   - Log region (append-only, permanent):
 *       source joins   -> `[num] joined: URL`
 *       source exits   -> `[num] completed/failed  bytes`
 *     Numbers (zero-padded, e.g. 000/002) are never reused; once a source
 *     exits, its number disappears from the progress region, so active rows
 *     naturally show gaps.
 *   - Progress region (fully redrawn every frame):
 *       total header + total bar + one row per active source. Sources come
 *       and go, so the row count jumps around; redrawing erases exactly the
 *       previous frame's row count, leaving no residue and never touching
 *       the log region above.
 */

import type { DownloadResult, ProgressInfo, SourceProgress, SourceStatus } from './types.js';
import { formatBytes, formatSpeed, formatTime } from './format.js';
import { t } from './i18n.js';

/** renderer options */
export interface ProgressRendererOptions {
  /** Main output stream (default process.stdout) */
  stream?: NodeJS.WriteStream;
  /** Error output stream (default process.stderr) */
  errStream?: NodeJS.WriteStream;
  /** Whether multi-line progress is enabled (default stream.isTTY) */
  enabled?: boolean;
  /** Min bar width (default 10) */
  minBarWidth?: number;
  /** Max bar width (default 60) */
  maxBarWidth?: number;
  /** quiet: skip source summary on complete */
  quiet?: boolean;
  /** Label prefixed to the total line (e.g. filename) */
  label?: string;
}

const STATUS_KEY: Record<SourceStatus, string> = {
  active: 'active',
  waiting: 'waiting',
  completed: 'completed',
  failed: 'failed',
};

/** Translated status label (evaluated per call so setLocale() takes effect) */
function statusLabel(status: SourceStatus): string {
  return t(STATUS_KEY[status]);
}

export class ProgressRenderer {
  private readonly stream: NodeJS.WriteStream;
  private readonly errStream: NodeJS.WriteStream;
  private readonly enabled: boolean;
  private readonly minBarWidth: number;
  private readonly maxBarWidth: number;
  private readonly label: string;
  private readonly quiet: boolean;

  /** sourceId -> three-digit number ('000') */
  private readonly byId = new Map<string, string>();
  /** Next number to assign */
  private next = 0;
  /** Row count of the previous frame (exact erase basis) */
  private prevLines = 0;
  /** Sources whose finish log was already printed */
  private readonly ended = new Set<string>();
  /** Whether any progress was rendered (drives final clear) */
  private started = false;

  constructor(options: ProgressRendererOptions = {}) {
    this.stream = options.stream ?? process.stdout;
    this.errStream = options.errStream ?? process.stderr;
    this.minBarWidth = options.minBarWidth ?? 10;
    this.maxBarWidth = options.maxBarWidth ?? 60;
    this.label = options.label ?? '';
    this.quiet = options.quiet ?? false;
    // quiet implies no rendering (unless enabled is passed explicitly)
    this.enabled = options.enabled ?? (!this.quiet && this.stream.isTTY === true);
  }

  /** render one progress frame */
  render(progress: ProgressInfo): void {
    if (!this.enabled) return;

    // assign numbers on first sight
    const fresh: SourceProgress[] = [];
    for (const s of progress.sources) {
      if (!this.byId.has(s.id)) {
        this.byId.set(s.id, this.number(this.next++));
        fresh.push(s);
      }
    }

    // 2) log events: joins + finishes (each printed once)
    const events: string[] = [];
    for (const s of fresh) {
      events.push(`[${this.byId.get(s.id)}] ${t('joined')}: ${s.url}`);
    }
    for (const s of progress.sources) {
      if ((s.status === 'completed' || s.status === 'failed') && !this.ended.has(s.id)) {
        this.ended.add(s.id);
        events.push(`[${this.byId.get(s.id)}] ${statusLabel(s.status)}  ${formatBytes(s.downloadedBytes)}`);
      }
    }

    // progress region
    const active = progress.sources.filter((s) => s.status === 'active' || s.status === 'waiting');
    const total = progress.totalBytes;
    const frame: string[] = [
      this.totalHead(progress),
      this.totalBar(progress),
      ...active.map((s) => this.sourceLine(s, total)),
    ];

    this.clearRegion();
    for (const line of events) this.write(`\r${line}\n`);
    frame.forEach((line, i) => this.write(i === frame.length - 1 ? `\r${line}` : `\r${line}\n`));
    this.prevLines = frame.length;
    this.started = true;
  }

  /** finish: clear region, print summary */
  complete(result?: DownloadResult, onDone?: () => void): void {
    const lines: string[] = [];
    if (this.started) {
      this.clearRegion();
      lines.push(`✓ ${t('Download complete')}!`);
    } else {
      lines.push('');
      lines.push(`✓ ${t('Download complete')}!`);
    }
    if (!this.quiet && result && result.sources.length > 0) {
      for (const s of result.sources) {
        const num = this.byId.get(s.id) ?? this.number(this.next++);
        lines.push(`  [${num}] ${s.url}  ${formatBytes(s.bytes)}  ${formatSpeed(s.averageSpeed)}/s  ${statusLabel(s.status)}`);
      }
    }
    this.prevLines = 0;
    this.write(lines.map((l) => `${l}\n`).join(''), onDone);
  }

  /** fail: clear region, print error */
  fail(message: string, onDone?: () => void): void {
    if (this.started) this.clearRegion();
    this.prevLines = 0;
    this.writeTo(this.errStream, `\n✗ ${t('Download failed')}: ${message}\n`, onDone);
  }

  // frame line builders ----

  private totalHead(p: ProgressInfo): string {
    const pct = p.percentage.toFixed(1);
    const eta = p.eta > 0 ? `ETA ${formatTime(p.eta)}` : 'ETA --';
    return `${this.label}  ${pct}%  ${formatBytes(p.downloadedBytes)} / ${formatBytes(p.totalBytes)}  ${formatSpeed(p.speed)}/s  ${eta}`;
  }

  private totalBar(p: ProgressInfo): string {
    const pct = p.percentage.toFixed(1);
    const bar = this.bar(p.percentage / 100, this.barWidth(this.columns() - 12));
    return `  ${bar}  ${pct}%`;
  }

  private sourceLine(s: SourceProgress, total: number): string {
    const num = this.byId.get(s.id) ?? this.number(this.next++);
    const head = `  ${num}  `;
    const tail = `  ${formatBytes(s.downloadedBytes)}  ${formatSpeed(s.speed)}/s`;
    const width = this.barWidth(this.columns() - head.length - tail.length - 3);
    return `${head}[${this.positionBar(s, total, width)}]${tail}`;
  }

  /**
   * Render a source bar by file position: the whole bar represents the
   * whole file; '=' completed ranges (chunks this source finished),
   * '.' in-flight range, '-' everything else. The primary fills from the
   * front, mirrors from the back; together the bars tile the file.
   */
  private positionBar(s: SourceProgress, total: number, width: number): string {
    if (!(total > 0) || (!s.completedRanges && !s.activeRange)) {
      // no range data (unknown size / legacy): fall back to a plain fill
      return this.bar(total > 0 ? Math.min(1, s.downloadedBytes / total) : 0, width);
    }
    const chars: string[] = new Array(width).fill('-');
    const fill = (from: number, to: number, ch: string) => {
      if (!(to > from)) return;
      const a = Math.max(0, Math.min(width - 1, Math.floor((from / total) * width)));
      const b = Math.max(a + 1, Math.min(width, Math.ceil((to / total) * width)));
      for (let i = a; i < b; i++) chars[i] = ch;
    };
    // in-flight range: written bytes as '=', the rest as '.' (completed '=' overrides)
    const act = s.activeRange;
    if (act && act.end > 0) {
      fill(act.start, act.start + act.downloaded, '=');
      fill(act.start + act.downloaded, act.end + 1, '.');
    }
    for (const r of s.completedRanges ?? []) fill(r.start, r.end + 1, '=');
    return chars.join('');
  }

  // low-level drawing ----

  private bar(fraction: number, width: number): string {
    const w = Math.max(1, width);
    const filled = Math.min(w, Math.round(fraction * w));
    if (filled >= w) return `[${'='.repeat(w)}]`;
    return `[${'='.repeat(filled)}>${' '.repeat(w - filled - 1)}]`;
  }

  private columns(): number {
    return this.stream.columns ?? 80;
  }

  private barWidth(available: number): number {
    return Math.max(this.minBarWidth, Math.min(this.maxBarWidth, available));
  }

  private number(n: number): string {
    return String(n).padStart(3, '0');
  }

  /**
   * Erase the previous frame. Cursor protocol: the frame ends with the
   * cursor at the end of the last line (no trailing newline), so every
   * move is prevLines-1; the bottom of the screen never scrolls because of
   * a trailing newline and the frame never drifts (fixes the off-by-one
   * that used to eat one line of history per redraw).
   */
  private clearRegion(): void {
    if (this.prevLines <= 0) return;
    this.write('\r');
    const up = this.prevLines - 1;
    if (up > 0) this.write(`\x1b[${up}A`);
    for (let i = 0; i < this.prevLines; i++) {
      if (i > 0) this.write('\x1b[1B');
      this.write('\x1b[2K');
    }
    if (up > 0) this.write(`\x1b[${up}A`);
  }

  private write(chunk: string, cb?: () => void): void {
    this.writeTo(this.stream, chunk, cb);
  }

  private writeTo(target: NodeJS.WriteStream, chunk: string, cb?: () => void): void {
    if (cb) {
      target.write(chunk, undefined, cb);
    } else {
      target.write(chunk);
    }
  }
}
