#!/usr/bin/env node
/**
 * justget 进度演示 / 测试台
 * progress demo & manual test bench
 *
 * 本地为每个源起一个独立的限速 Range 服务器（不同端口/不同 URL，可调大小/速率）。
 * 默认自动跑一次 CLI 下载；也可只起服务器、自己复制打印出的命令组合测试。
 *
 * 用法 / Usage:
 *   node scripts/demo.mjs                     # 200MB @ 2MB/s，2 镜像，自动跑一次
 *   node scripts/demo.mjs --size 500          # 500MB
 *   node scripts/demo.mjs --rate 1024         # 每源 1MB/s
 *   node scripts/demo.mjs --mirrors 3         # 3 个镜像
 *   node scripts/demo.mjs --slow              # 最后一个镜像 1/10 限速，演示慢源替换/编号跳号
 *   node scripts/demo.mjs --serve             # 只启动服务器，不自动跑（打印命令，自己测）
 *   node scripts/demo.mjs --keep-server       # 下载完成后服务器保持运行（可继续手动测）
 *   node scripts/demo.mjs --keep              # 保留输出文件与服务器数据文件
 *   node scripts/demo.mjs --quiet             # CLI 静音（-q）；服务器/命令信息始终输出
 *
 * 需要先构建 / build first: npm run build
 */

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// ---- 参数解析 / simple flag parsing ----
const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};
const SIZE_MB = parseInt(flag('--size', '200'), 10);
const RATE_KBPS = parseInt(flag('--rate', '2048'), 10);
const MIRRORS = parseInt(flag('--mirrors', '2'), 10);
const withSlow = args.includes('--slow');
const keep = args.includes('--keep');
const keepServer = args.includes('--keep-server');
const serveOnly = args.includes('--serve') || args.includes('--no-run');
const quiet = args.includes('--quiet');

if (!(SIZE_MB > 0) || !(RATE_KBPS > 0) || !(MIRRORS >= 0) || Number.isNaN(SIZE_MB + RATE_KBPS + MIRRORS)) {
  console.error('[demo] invalid args: --size/--rate must be > 0, --mirrors must be >= 0');
  process.exit(1);
}

// ---- 限速 Range 服务器（每源一个实例）/ one throttled range server per source ----
const FILE = path.join(os.tmpdir(), 'jg-demo.bin');
const OUT = path.join(os.tmpdir(), 'jg-demo.out.bin');
const CHUNK = 32 * 1024;
// 每 32KB 一个数据块，按目标速率换算延迟
const delayOf = (rateKbps) => Math.max(1, Math.round((CHUNK / (rateKbps * 1024)) * 1000));

fs.writeFileSync(FILE, Buffer.alloc(SIZE_MB * 1024 * 1024, 7));
const size = fs.statSync(FILE).size;

/** 起一个限速源服务器 / start one throttled source server */
function makeServer(rateKbps) {
  const delayMs = delayOf(rateKbps);
  const server = http.createServer((req, res) => {
    // HEAD 响应不带 body：立即 end（否则 headers 会延迟到 end 才冲刷）
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'Content-Length': size, 'Accept-Ranges': 'bytes' });
      res.end();
      return;
    }
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    let start = 0;
    let end = size - 1;
    if (m) {
      start = +m[1];
      if (m[2]) end = +m[2];
    }
    const len = end - start + 1;
    res.writeHead(206, {
      'Content-Type': 'application/octet-stream',
      'Accept-Ranges': 'bytes',
      'Content-Range': `bytes ${start}-${end}/${size}`,
      'Content-Length': len,
    });
    const fd = fs.openSync(FILE, 'r');
    let pos = start;
    const send = () => {
      if (pos > end) {
        fs.closeSync(fd);
        res.end();
        return;
      }
      const to = Math.min(pos + CHUNK, end + 1);
      const buf = Buffer.alloc(to - pos);
      fs.readSync(fd, buf, 0, buf.length, pos);
      pos = to;
      setTimeout(() => {
        if (!res.destroyed) res.write(buf);
        send();
      }, delayMs);
    };
    send();
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        url: `http://127.0.0.1:${port}/demo.bin`,
        rateKbps,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

// ---- 启动服务器 / start servers ----
const primary = await makeServer(RATE_KBPS);
const mirrorServers = [];
for (let i = 0; i < MIRRORS; i++) {
  // --slow 时最后一个镜像 1/10 限速（会被替换/接管，编号跳号演示）
  const rate = withSlow && i === MIRRORS - 1 ? Math.max(1, Math.round(RATE_KBPS / 10)) : RATE_KBPS;
  mirrorServers.push(await makeServer(rate));
}
const allServers = [primary, ...mirrorServers];

// ---- CLI 命令组装（总是输出，供复制/组合）/ build the CLI command (always printed) ----
const here = path.dirname(fileURLToPath(import.meta.url));
const distCli = path.join(here, '..', 'dist', 'cli.js');
const cliFlags = ['-o', OUT, '--warmup', '800', '--min-size', '0'];
if (withSlow) {
  // 加快慢源替换判定，让「编号跳号」尽快出现 / speed up slow-source replacement
  cliFlags.push('--min-replace-time', '2000', '--replace-check-interval', '2000');
}
if (quiet) {
  cliFlags.push('-q');
}
const cliCmd = `node ${distCli} ${primary.url} ${mirrorServers.map((s) => `-m ${s.url}`).join(' ')} ${cliFlags.join(' ')}`;

// ---- 信息输出（总是打印，不受 --quiet 影响）/ always print server info & command ----
const sources = allServers.length;
// slow 镜像会被替换/接管，理论值按满速源数估算
const effective = withSlow ? Math.max(1, sources - 1) : sources;
const theory = Math.ceil((SIZE_MB * 1024) / (RATE_KBPS * effective));
const theorySingle = Math.ceil((SIZE_MB * 1024) / RATE_KBPS);

console.log(`[demo] ${SIZE_MB}MB @ ${RATE_KBPS} KB/s per source × ${sources} (each on its own port)` + (withSlow ? ' (last mirror slow ×1/10)' : ''));
console.log(`[demo] theory ≈ ${theory}s @ ${effective} parallel sources (${theorySingle}s single)`);
for (const [i, s] of allServers.entries()) {
  const role = i === 0 ? 'primary' : `mirror-${i - 1}`;
  console.log(`[demo]   ${role.padEnd(9)} ${s.url}  (${s.rateKbps} KB/s)`);
}
console.log(`[demo] out: ${OUT}`);
console.log(`[demo] run:\n  ${cliCmd}\n`);

if (!fs.existsSync(distCli)) {
  console.error('[demo] dist/cli.js not found — run `npm run build` first / 先构建');
  process.exit(1);
}

const shutdown = async (exitCode) => {
  for (const s of allServers) await s.close();
  if (!keep) {
    for (const f of [FILE, OUT]) {
      try {
        fs.unlinkSync(f);
      } catch {
        // 忽略 / ignore
      }
    }
  }
  process.exit(exitCode);
};

// Ctrl-C：关服务器再退出 / close servers on SIGINT
process.on('SIGINT', () => {
  void shutdown(130);
});

if (serveOnly) {
  console.log(`[demo] serve-only: servers running. 复制上面命令自行测试，Ctrl-C 退出。`);
  // 挂住进程保持服务器 / keep the process alive
  setInterval(() => {}, 1 << 30);
} else {
  const child = spawn(process.execPath, [distCli, primary.url, ...mirrorServers.flatMap((s) => ['-m', s.url]), ...cliFlags], {
    stdio: 'inherit',
  });
  child.on('exit', async (code) => {
    if (keepServer) {
      console.log(`[demo] done (exit=${code}). servers kept running — 继续手动测，Ctrl-C 退出。`);
      setInterval(() => {}, 1 << 30); // 挂住进程保持服务器 / keep servers alive
    } else {
      await shutdown(code ?? 1);
    }
  });
  child.on('error', async (err) => {
    console.error('[demo] failed to spawn CLI:', err);
    await shutdown(1);
  });
  // Ctrl-C：转发给子进程，等它退出后再收尾 / forward SIGINT, clean up on child exit
  process.on('exit', () => {
    try {
      child.kill('SIGINT');
    } catch {
      // 忽略 / ignore
    }
  });
}
