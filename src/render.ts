/**
 * TTY 多行进度渲染器 / multi-line TTY progress renderer
 *
 * 屏幕分两个区 / two regions on screen:
 *   - 日志区（只增不减，永久保留）：
 *       源首次出现 → `[编号] joined / 加入: URL`
 *       源结束     → `[编号] completed/失败  字节数`
 *     编号（三位补零，如 000、002）分配后永不复用，源结束后其编号从
 *     进度区消失，因此活跃行会自然跳号。
 *   - 进度区（每帧整体重绘）：
 *       总进度头 + 总进度条 + 每个活跃源一行。源动态增删导致行数
 *       "反跳"，重绘时以"上一帧行数"精确向上擦除，不残留、不误删日志区。
 */

import type { DownloadResult, ProgressInfo, SourceProgress, SourceStatus } from './types.js';
import { formatBytes, formatSpeed, formatTime } from './format.js';

/** 渲染器配置 / renderer options */
export interface ProgressRendererOptions {
  /** 主输出流（默认 process.stdout） */
  stream?: NodeJS.WriteStream;
  /** 错误输出流（默认 process.stderr） */
  errStream?: NodeJS.WriteStream;
  /** 是否启用多行进度（默认 stream.isTTY） */
  enabled?: boolean;
  /** 进度条最小宽度（默认 10） */
  minBarWidth?: number;
  /** 进度条最大宽度（默认 60） */
  maxBarWidth?: number;
  /** 静音模式：complete 不打印源汇总 / quiet: skip source summary on complete */
  quiet?: boolean;
  /** 总进度行前缀标签（如文件名） */
  label?: string;
}

const STATUS_LABEL: Record<SourceStatus, string> = {
  active: 'active / 进行中',
  waiting: 'waiting / 等待中',
  completed: 'completed / 完成',
  failed: 'failed / 失败',
};

export class ProgressRenderer {
  private readonly stream: NodeJS.WriteStream;
  private readonly errStream: NodeJS.WriteStream;
  private readonly enabled: boolean;
  private readonly minBarWidth: number;
  private readonly maxBarWidth: number;
  private readonly label: string;
  private readonly quiet: boolean;

  /** sourceId -> 三位编号（'000'） */
  private readonly byId = new Map<string, string>();
  /** 下一个可用编号 */
  private next = 0;
  /** 上一帧进度区行数（精确擦除依据） */
  private prevLines = 0;
  /** 已打印结束日志的源 */
  private readonly ended = new Set<string>();
  /** 是否渲染过进度（决定收尾是否需要清区） */
  private started = false;

  constructor(options: ProgressRendererOptions = {}) {
    this.stream = options.stream ?? process.stdout;
    this.errStream = options.errStream ?? process.stderr;
    this.minBarWidth = options.minBarWidth ?? 10;
    this.maxBarWidth = options.maxBarWidth ?? 60;
    this.label = options.label ?? '';
    this.quiet = options.quiet ?? false;
    // quiet 隐含不渲染进度（除非显式传 enabled）
    this.enabled = options.enabled ?? (!this.quiet && this.stream.isTTY === true);
  }

  /** 每帧渲染 / render one progress frame */
  render(progress: ProgressInfo): void {
    if (!this.enabled) return;

    // 1) 编号分配：首次见到的源分配自增编号 / assign numbers on first sight
    const fresh: SourceProgress[] = [];
    for (const s of progress.sources) {
      if (!this.byId.has(s.id)) {
        this.byId.set(s.id, this.number(this.next++));
        fresh.push(s);
      }
    }

    // 2) 日志事件：新源加入 + 源结束（各打印一次）/ join & finish logs
    const events: string[] = [];
    for (const s of fresh) {
      events.push(`[${this.byId.get(s.id)}] joined / 加入: ${s.url}`);
    }
    for (const s of progress.sources) {
      if ((s.status === 'completed' || s.status === 'failed') && !this.ended.has(s.id)) {
        this.ended.add(s.id);
        events.push(`[${this.byId.get(s.id)}] ${STATUS_LABEL[s.status]}  ${formatBytes(s.downloadedBytes)}`);
      }
    }

    // 3) 进度区：总进度头 + 总进度条 + 每个活跃源一行 / progress region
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

  /** 下载完成：清进度区并打印结果 + 源汇总 / finish: clear region, print summary */
  complete(result?: DownloadResult, onDone?: () => void): void {
    const lines: string[] = [];
    if (this.started) {
      this.clearRegion();
      lines.push('✓ Download complete / 下载完成!');
    } else {
      lines.push('');
      lines.push('✓ Download complete / 下载完成!');
    }
    if (!this.quiet && result && result.sources.length > 0) {
      for (const s of result.sources) {
        const num = this.byId.get(s.id) ?? this.number(this.next++);
        lines.push(`  [${num}] ${s.url}  ${formatBytes(s.bytes)}  ${formatSpeed(s.averageSpeed)}/s  ${STATUS_LABEL[s.status]}`);
      }
    }
    this.prevLines = 0;
    this.write(lines.map((l) => `${l}\n`).join(''), onDone);
  }

  /** 下载失败：清进度区并打印错误 / fail: clear region, print error */
  fail(message: string, onDone?: () => void): void {
    if (this.started) this.clearRegion();
    this.prevLines = 0;
    this.writeTo(this.errStream, `\n✗ Download failed / 下载失败: ${message}\n`, onDone);
  }

  // ---- 进度区行构建 / frame line builders ----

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
   * 按文件相对位置渲染源条：整个条代表整个文件，
   * = 已完成区间（该源完成的 chunk）、. 正在下载区间、- 其他部分。
   * 主源从头拿块、镜像从尾拿块，各源条叠加填满即完成。
   */
  private positionBar(s: SourceProgress, total: number, width: number): string {
    if (!(total > 0) || (!s.completedRanges && !s.activeRange)) {
      // 无区间数据（未知大小/旧数据）：退回从 0 填充
      return this.bar(total > 0 ? Math.min(1, s.downloadedBytes / total) : 0, width);
    }
    const chars: string[] = new Array(width).fill('-');
    const fill = (from: number, to: number, ch: string) => {
      if (!(to > from)) return;
      const a = Math.max(0, Math.min(width - 1, Math.floor((from / total) * width)));
      const b = Math.max(a + 1, Math.min(width, Math.ceil((to / total) * width)));
      for (let i = a; i < b; i++) chars[i] = ch;
    };
    // 进行中区间：已写字节画 =，余下画 .（低优先级，会被已完成的 = 覆盖）
    const act = s.activeRange;
    if (act && act.end > 0) {
      fill(act.start, act.start + act.downloaded, '=');
      fill(act.start + act.downloaded, act.end + 1, '.');
    }
    for (const r of s.completedRanges ?? []) fill(r.start, r.end + 1, '=');
    return chars.join('');
  }

  // ---- 底层绘制 / low-level drawing ----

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
   * 擦除上一帧进度区。光标协议：帧结束时光标停在最后一行行尾（最后一行不带
   * 换行），因此上下移动均为 prevLines-1；屏幕底部也不会因末行换行而滚动，
   * 帧位置稳定不漂移（修复过行数差一导致每帧上吞一行的 bug）。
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
