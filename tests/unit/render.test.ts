/**
 * ProgressRenderer 单元测试
 * unit tests for the multi-line TTY progress renderer
 */

import { describe, it, expect } from 'vitest';
import { ProgressRenderer } from '../../src/render.js';
import { setLocale } from '../../src/i18n.js';

// 断言基于英文文案，与运行环境 LANG 无关 / assertions assume English copy
setLocale('en');
import type { ProgressInfo, SourceProgress, SourceStatus } from '../../src/types.js';

interface FakeStream {
  isTTY: boolean;
  columns?: number;
  write: (chunk: string, ...rest: unknown[]) => boolean;
}

/** 内存流，捕获所有写入 / in-memory stream capturing all writes */
function makeStream(columns = 80): { stream: FakeStream; text: () => string; clear: () => void } {
  const chunks: string[] = [];
  const stream: FakeStream = {
    isTTY: true,
    columns,
    write: (chunk: string, ...rest: unknown[]) => {
      chunks.push(chunk);
      const cb = typeof rest[rest.length - 1] === 'function' ? (rest[rest.length - 1] as () => void) : undefined;
      cb?.();
      return true;
    },
  };
  return {
    stream,
    text: () => chunks.join(''),
    clear: () => {
      chunks.length = 0;
    },
  };
}

function src(
  id: string,
  url: string,
  status: SourceStatus,
  downloadedBytes: number,
  speed: number
): SourceProgress {
  return { id, url, downloadedBytes, speed, status };
}

function progress(sources: SourceProgress[], totalBytes = 1000): ProgressInfo {
  const dl = sources.reduce((a, s) => a + s.downloadedBytes, 0);
  return {
    downloadedBytes: dl,
    totalBytes,
    percentage: totalBytes > 0 ? (dl / totalBytes) * 100 : 0,
    speed: 1000,
    eta: 1000,
    sources,
  };
}

describe('ProgressRenderer', () => {
  it('assigns stable numbers and logs join/finish events', () => {
    const { stream, text, clear } = makeStream();
    const r = new ProgressRenderer({ stream, label: 'x.bin' });

    r.render(
      progress([
        src('primary', 'http://a/file', 'active', 400, 2000),
        src('mirror-0', 'http://b/file', 'active', 300, 1000),
        src('mirror-1', 'http://c/file', 'active', 100, 500),
      ])
    );
    const t1 = text();
    expect(t1).toContain('[000] joined: http://a/file');
    expect(t1).toContain('[001] joined: http://b/file');
    expect(t1).toContain('[002] joined: http://c/file');

    // 下一帧 mirror-0 失败退场 → 活跃行跳号（000 / 002）
    clear();
    r.render(
      progress([
        src('primary', 'http://a/file', 'active', 500, 2000),
        src('mirror-0', 'http://b/file', 'failed', 300, 0),
        src('mirror-1', 'http://c/file', 'active', 200, 500),
      ])
    );
    const t2 = text();
    expect(t2).toContain('[001] failed  300 B');
    // 进度区只剩活跃源：000 和 002，001 已消失
    expect(t2).toContain('  000  ');
    expect(t2).toContain('  002  ');
    expect(t2).not.toContain('  001  ');
  });

  it('erases the previous frame before redrawing (multi-line)', () => {
    const { stream, text, clear } = makeStream();
    const r = new ProgressRenderer({ stream, label: 'x.bin' });

    r.render(progress([src('primary', 'http://a', 'active', 100, 1000)]));
    // 第一帧：总头 + 总条 + 1 源 = 3 行进度区，无 ANSI（prevLines=0）
    const t1 = text();
    expect(t1).not.toContain('\x1b[');
    expect(t1).toContain('x.bin  10.0%');

    // 第二帧：先上移 N-1 行逐行擦除，再重绘（3 行区 → 上移 2）
    clear();
    r.render(progress([src('primary', 'http://a', 'active', 200, 1000)]));
    const t2 = text();
    expect(t2).toContain('\x1b[2A');
    expect(t2).toContain('\x1b[2K');

    // 源退出后行数变少：擦除行数跟随上一帧，不会残留
    clear();
    r.render(progress([src('primary', 'http://a', 'completed', 1000, 0)]));
    const t3 = text();
    expect(t3).toContain('\x1b[2A');
    // 新进度区只剩 2 行（总头 + 总条），下一帧按 2 行区上移 1 行擦除
    clear();
    r.render(progress([]));
    const t4 = text();
    expect(t4).toContain('\x1b[1A');
  });

  it('keeps the frame stable across many redraws (no upward drift)', () => {
    // 虚拟终端：真实模拟光标移动/擦除/滚动，验证多帧刷新不吞噬历史输出
    class MiniTerminal {
      lines: string[] = [''];
      row = 0;
      col = 0;
      write(s: string): void {
        let i = 0;
        while (i < s.length) {
          const m = /^\x1b\[(\d*)([ABK])/.exec(s.slice(i));
          if (m) {
            const n = m[1] ? parseInt(m[1], 10) : 1;
            if (m[2] === 'A') this.row = Math.max(0, this.row - n);
            else if (m[2] === 'B') this.row += n;
            else this.lines[this.row] = '';
            i += m[0].length;
            continue;
          }
          const ch = s[i];
          if (ch === '\n') {
            this.row += 1;
            if (this.row >= this.lines.length) this.lines.push('');
            this.col = 0;
          } else if (ch === '\r') {
            this.col = 0;
          } else {
            const line = this.lines[this.row];
            this.lines[this.row] = line.slice(0, this.col) + ch + line.slice(this.col + 1);
            this.col += 1;
          }
          i += 1;
        }
      }
      text(): string {
        return this.lines.join('\n');
      }
    }

    const { stream } = makeStream();
    const chunks: string[] = [];
    stream.write = (s: string, ...rest: unknown[]) => {
      chunks.push(s);
      const cb = typeof rest[rest.length - 1] === 'function' ? (rest[rest.length - 1] as () => void) : undefined;
      cb?.();
      return true;
    };
    const term = new MiniTerminal();
    const r = new ProgressRenderer({ stream: stream as unknown as NodeJS.WriteStream, label: 'x.bin' });

    // 10 帧：0.1 → 1.0，中途 mirror 加入
    for (let step = 1; step <= 10; step++) {
      const sources = [src('primary', 'http://a', 'active', step * 100, 1000)];
      if (step >= 3) sources.push(src('mirror-0', 'http://b', 'active', 50, 500));
      r.render(progress(sources, 1000));
      term.write(chunks.join(''));
      chunks.length = 0;
    }

    // 帧稳定阶段：日志区完整保留、帧不堆积（总进度头只有一份）
    const midScreen = term.text();
    expect(midScreen.match(/joined:/g)).toHaveLength(2);
    expect(midScreen.match(/x\.bin +\d/g)).toHaveLength(1);

    r.complete();
    term.write(chunks.join(''));

    // 收尾后：完成行只出现一次，进度区已擦除，日志区仍完整
    const screen = term.text();
    expect(screen.match(/Download complete/g)).toHaveLength(1);
    expect(screen.match(/joined:/g)).toHaveLength(2);
    expect(screen.includes('x.bin')).toBe(false);
  });

  it('renders per-source bars at their file positions', () => {
    const { stream, text } = makeStream(80);
    // 锁定条宽 20：total=1000 → 每格 50 字节，位置可精确预期
    const r = new ProgressRenderer({ stream, label: 'x.bin', maxBarWidth: 20 });

    // total=1000，宽 20 → 每格 50 字节
    // 000 主源：完成 0-499（前半），从头部填
    // 001 镜像：完成 800-999，正在下 600-799（已写 100），从尾部填
    r.render(
      progress([
        {
          id: 'primary',
          url: 'http://a',
          status: 'active',
          downloadedBytes: 500,
          speed: 1000,
          completedRanges: [{ start: 0, end: 499 }],
        },
        {
          id: 'mirror-0',
          url: 'http://b',
          status: 'active',
          downloadedBytes: 300,
          speed: 1000,
          completedRanges: [{ start: 800, end: 999 }],
          activeRange: { start: 600, end: 799, downloaded: 100 },
        },
      ])
    );
    const t = text();
    // 000：0-499 → 前 10 格 =，后 10 格 -
    expect(t).toContain('[==========----------]');
    // 001：600-699 =（格 12-13）、700-799 .（格 14-15）、800-999 =（格 16-19）
    expect(t).toContain('[------------==..====]');
    // 叠加语义：000 的 + 001 的 = 并集覆盖 0-999，全部 = 时即完成
  });

  it('falls back to plain fill when no range data', () => {
    const { stream, text } = makeStream(80);
    const r = new ProgressRenderer({ stream, label: 'x.bin' });

    // 无 completedRanges/activeRange → 旧渲染：从 0 填充
    r.render(progress([src('primary', 'http://a', 'active', 500, 1000)]));
    const t = text();
    expect(t).toMatch(/\[=+>[ ]+\]/);
  });

  it('renders bars with = fill and > cursor', () => {
    const { stream, text } = makeStream(40);
    const r = new ProgressRenderer({ stream, label: 'x' });

    r.render(progress([src('primary', 'http://a', 'active', 500, 1000)]));
    const t = text();
    // 总进度 50%：`=` 填充 + `>` 位置 + 空格未完成
    expect(t).toMatch(/\[=+>[ ]+\]/);
    expect(t).toContain(']  50.0%');
  });

  it('does nothing when disabled, but still prints completion', () => {
    const { stream, text, clear } = makeStream();
    const r = new ProgressRenderer({ stream, enabled: false, label: 'x' });

    r.render(progress([src('primary', 'http://a', 'active', 100, 1000)]));
    expect(text()).toBe('');

    r.complete();
    expect(text()).toContain('✓ Download complete!');
  });

  it('prints source summary on complete', () => {
    const { stream, text, clear } = makeStream();
    const r = new ProgressRenderer({ stream, label: 'x' });

    r.render(progress([src('primary', 'http://a', 'active', 100, 1000)]));
    clear();
    r.complete({
      path: '/tmp/x',
      bytes: 1000,
      duration: 1000,
      averageSpeed: 1000,
      sources: [
        { id: 'primary', url: 'http://a', bytes: 1000, duration: 1000, averageSpeed: 1000, status: 'completed' },
      ],
    });
    const t = text();
    // 清区（上移 2 行）后打印完成行 + 源汇总
    expect(t).toContain('\x1b[2A');
    expect(t).toContain('✓ Download complete!');
    expect(t).toContain('[000] http://a  1000 B  1000.00 B/s  completed');
  });

  it('prints failure via errStream', () => {
    const { stream, text: stdout } = makeStream();
    const { stream: err, text: stderr } = makeStream();
    const r = new ProgressRenderer({ stream, errStream: err as unknown as NodeJS.WriteStream, label: 'x' });

    r.render(progress([src('primary', 'http://a', 'active', 100, 1000)]));
    r.fail('boom');
    expect(stdout()).toContain('\x1b[2A');
    expect(stderr()).toContain('✗ Download failed: boom');
  });

  it('omits the source summary in quiet mode', () => {
    const { stream, text } = makeStream();
    const r = new ProgressRenderer({ stream, quiet: true, label: 'x' });

    r.render(progress([src('primary', 'http://a', 'active', 100, 1000)]));
    expect(text()).toBe(''); // quiet 下也不渲染进度

    r.complete({
      path: '/tmp/x',
      bytes: 1000,
      duration: 1000,
      averageSpeed: 1000,
      sources: [
        { id: 'primary', url: 'http://a', bytes: 1000, duration: 1000, averageSpeed: 1000, status: 'completed' },
      ],
    });
    const t = text();
    expect(t).toContain('✓ Download complete!');
    expect(t).not.toContain('[000] http://a'); // 无源汇总
  });
});
