#!/usr/bin/env node

/**
 * JustGet CLI
 * 命令行入口（对外接口）
 */

import { program } from 'commander';
import * as path from 'node:path';
import { isatty } from 'node:tty';
import { pathToFileURL } from 'node:url';
import { download } from './index.js';
import { ProgressRenderer } from './render.js';

export { formatSpeed, formatTime } from './format.js';

program
  .name('justget')
  .description('Multi-source racing chunked downloader / 多源竞速分块下载器')
  .version('0.1.0');

// 进度只在 TTY 显示（pipe/CI/测试不刷屏）；zellij/tmux/ssh 等应正常识别，
// 若环境识别不到可用 JUSTGET_FORCE_PROGRESS=1 强制开启。
// progress bar only on TTY; force via JUSTGET_FORCE_PROGRESS=1 if detection fails.
const isTTY = isatty(1) && process.env.TERM !== 'dumb';
const forceProgress = process.env.JUSTGET_FORCE_PROGRESS === '1';

program
  .argument('<url>', 'URL to download / 下载地址')
  .option('-o, --output <path>', 'Output file path / 输出文件路径')
  .option('-m, --mirror <url>', 'Mirror URL, repeatable / 镜像地址（可多次指定）', (val: string, acc: string[] = []) => [...acc, val])
  .option('--warmup <ms>', 'Primary warmup time / 主站预热时间 (ms)', '5000')
  .option('--min-speed <bytes/s>', 'Speed threshold below which mirrors start / 低于此速度启动镜像 (bytes/s)', '512000')
  .option('--fast-primary-threshold <bytes/s>', 'Above this speed, skip mirrors / 主站超过此速度则不启动镜像 (bytes/s)', '2048000')
  .option('--min-size <bytes>', 'File size threshold for mirrors / 启动镜像的最小文件大小 (bytes)', '52428800')
  .option('--min-replace-time <ms>', 'Minimum time before replacing a slow source / 慢源替换最短等待时间 (ms)', '30000')
  .option('--replace-check-interval <ms>', 'Source replacement check interval / 源替换检查间隔 (ms)', '10000')
  .option('--chunks <n>', 'Number of chunks / 分块数量 (auto|n)', 'auto')
  .option('--chunk-size <bytes>', 'Min slice size / 最小切分粒度 (auto|bytes)', 'auto')
  .option('--retries <n>', 'Retry count per source / 每源重试次数', '3')
  .option('--retry-delay <ms>', 'Retry delay / 重试间隔 (ms)', '2000')
  .option('--timeout <ms>', 'Download timeout / 下载超时 (ms)', '300000')
  .option('--connect-timeout <ms>', 'Connection timeout / 连接超时 (ms)', '10000')
  .option('--checksum <hash>', 'Expected checksum for validation / 预期校验和')
  .option('--checksum-algo <algo>', 'Checksum algorithm / 校验算法 (md5|sha1|sha256|sha512)', 'sha256')
  .option('--no-progress', 'Disable progress display / 关闭进度显示')
  .option('-q, --quiet', 'Quiet mode / 静音模式：不显示进度与源汇总')
  .action(async (url: string, options: Record<string, any>) => {
    // 多行进度渲染器：TTY 且未 --no-progress 时显示（编号源 + === 进度条）
    // multi-line progress: TTY only, disabled via --no-progress
    const quiet = options.quiet === true;
    const progress = new ProgressRenderer({
      enabled: !quiet && (forceProgress || (options.progress !== false && isTTY)),
      quiet,
      label: options.output ? path.basename(options.output) : defaultOutputName(url),
    });
    try {
      const mirrors: string[] = Array.isArray(options.mirror) ? options.mirror : [options.mirror].filter(Boolean);

      const result = await download({
        url,
        output: options.output ?? defaultOutputName(url),
        mirrors,
        options: {
          primaryWarmupTime: parseInt(options.warmup),
          speedThreshold: parseInt(options.minSpeed),
          fastPrimaryThreshold: parseInt(options.fastPrimaryThreshold),
          sizeThreshold: parseInt(options.minSize),
          minReplaceTime: parseInt(options.minReplaceTime),
          replaceCheckInterval: parseInt(options.replaceCheckInterval),
          chunks: options.chunks === 'auto' ? 'auto' : parseInt(options.chunks),
          minSliceSize: options.chunkSize === 'auto' ? undefined : parseInt(options.chunkSize),
          retries: parseInt(options.retries),
          retryDelay: parseInt(options.retryDelay),
          timeout: parseInt(options.timeout),
          connectTimeout: parseInt(options.connectTimeout),
          checksum: options.checksum,
          checksumAlgorithm: options.checksumAlgo,
          onProgress: (p) => progress.render(p),
        },
      });

      // 等 stdout flush 后再退出（pipe 模式下写入是异步的）/ flush stdout before exit
      progress.complete(result, () => process.exit(0));
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      progress.fail(msg, () => process.exit(1));
    }
  });

// 直接运行（node dist/cli.js / bin）时才解析参数；测试（vitest 设 VITEST）与
// import 时不触发。parse only when run directly (VITEST unset), not on import.
if (process.env.VITEST !== 'true' && import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  program.parse();
}

/**
 * 未指定 -o 时根据 URL 推断默认输出文件名
 * Default output filename derived from the URL when -o is omitted
 */
function defaultOutputName(url: string): string {
  try {
    const basename = path.basename(new URL(url).pathname);
    return basename || 'download.bin';
  } catch {
    return 'download.bin';
  }
}
