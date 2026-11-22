#!/usr/bin/env node

/**
 * JustGet CLI
 * CLI entry point (public interface)
 */

import { program } from 'commander';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { isatty } from 'node:tty';
import { pathToFileURL } from 'node:url';
import { download } from './index.js';
import { ProgressRenderer } from './render.js';
import { t } from './i18n.js';

export { formatSpeed, formatTime } from './format.js';

// Version comes from package.json (it was hard-coded as 0.1.0 while the package shipped 0.2.x, so
// `justget --version` lied about what was installed). dist/cli.js sits one level below the package root.
const pkg = createRequire(import.meta.url)('../package.json') as { version: string };

program
  .name('justget')
  .description(t('Multi-source racing chunked downloader'))
  .version(pkg.version);

// Progress only on a TTY (no spam under pipes/CI/tests); zellij/tmux/ssh PTYs are
// detected fine. Force with JUSTGET_FORCE_PROGRESS=1 if detection fails.
// progress bar only on TTY; force via JUSTGET_FORCE_PROGRESS=1 if detection fails.
const isTTY = isatty(1) && process.env.TERM !== 'dumb';
const forceProgress = process.env.JUSTGET_FORCE_PROGRESS === '1';

program
  .argument('<url>', t('URL to download'))
  .option('-o, --output <path>', t('Output file path'))
  .option('-m, --mirror <url>', t('Mirror URL, repeatable'), (val: string, acc: string[] = []) => [...acc, val])
  .option('--warmup <ms>', t('Primary warmup time (ms)'), '5000')
  .option('--min-speed <bytes/s>', t('Speed threshold below which mirrors start (bytes/s)'), '512000')
  .option('--fast-primary-threshold <bytes/s>', t('Above this speed, skip mirrors (bytes/s)'), '2048000')
  .option('--min-size <bytes>', t('File size threshold for mirrors (bytes)'), '1048576')
  .option('--min-replace-time <ms>', t('Minimum time before replacing a slow source (ms)'), '30000')
  .option('--replace-check-interval <ms>', t('Source replacement check interval (ms)'), '10000')
  .option('--chunks <n>', t('Max lease (range) count'), 'auto')
  .option('--chunk-size <bytes>', t('Min slice size in bytes'), 'auto')
  .option('--retries <n>', t('Retry count per source'), '3')
  .option('--retry-delay <ms>', t('Retry delay (ms)'), '2000')
  .option('--timeout <ms>', t('Download timeout (ms)'), '300000')
  .option('--connect-timeout <ms>', t('Connection timeout (ms)'), '10000')
  .option('--checksum <hash>', t('Expected checksum for validation'))
  .option('--checksum-algo <algo>', t('Checksum algorithm (md5|sha1|sha256|sha512)'), 'sha256')
  .option('--no-progress', t('Disable progress display'))
  .option('-q, --quiet', t('Quiet mode: no progress or source summary'))
  .action(async (url: string, options: Record<string, any>) => {
    // Multi-line renderer: numbered sources + === bars, TTY only unless --no-progress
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

      // flush stdout before exit (writes are async under pipes)
      progress.complete(result, () => process.exit(0));
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      progress.fail(msg, () => process.exit(1));
    }
  });

// Parse args only when run directly (node dist/cli.js) or through the package bin symlink
// (node_modules/.bin/justget). Comparing import.meta.url with process.argv[1] alone fails for symlinks,
// which made an installed `justget` print nothing and exit 0; realpathSync resolves both to the same file.
function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (process.env.VITEST !== 'true' && isEntryPoint()) {
  program.parse();
}

/**
 * Default output filename derived from the URL when -o is omitted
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
