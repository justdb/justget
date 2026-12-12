---
name: justget-library
description: Use justget as a Node.js library to download files with multi-source racing, mirror fallback, progress callbacks and checksum validation. Use when writing scripts, CLIs, services or tests that fetch large artifacts and want resumable, verified downloads instead of a bare fetch.
---

# justget-library

`justget` is an ESM package for Node.js >= 18. The library entry `download()` handles
probing, racing the primary URL against mirrors, chunk merging, resume and checksum
validation.

## Install

```bash
npm install justget
```

## Basic download

```ts
import { download } from 'justget';

await download({
  url: 'https://nodejs.org/dist/v20.10.0/node-v20.10.0-linux-x64.tar.xz',
  output: './node.tar.xz',
});
```

`output` is required in the Node version. The promise resolves with a `DownloadResult`
(`path`, `bytes`, `duration`, `averageSpeed`, `sources`) and rejects on failure.

## Mirrors and progress

```ts
await download({
  url: 'https://github.com/owner/repo/releases/download/v1.0/model.bin',
  output: './model.bin',
  mirrors: [
    'https://gh-proxy.com/https://github.com/owner/repo/releases/download/v1.0/model.bin',
    'https://mirror.example.com/model.bin',
  ],
  options: {
    onProgress: (p) => {
      console.log(`${p.percentage.toFixed(1)}% | ${(p.speed / 1024).toFixed(0)} KB/s | eta ${p.eta}ms`);
    },
  },
});
```

Mirrors are optional. The primary is observed during a warmup window (default 5 s); mirrors
start only when it is slow, the file is large enough, or the primary fails immediately.

## Checksum

```ts
await download({
  url,
  output,
  options: {
    checksum: 'a1b2c3...',
    checksumAlgorithm: 'sha256', // md5 | sha1 | sha256 | sha512
  },
});
```

A mismatch rejects the promise; the downloaded file is not renamed into place.

## Useful options (`options` field)

| Option | Default | Meaning |
|---|---|---|
| `primaryWarmupTime` | `5000` | ms to observe the primary before starting mirrors |
| `speedThreshold` | `512000` | B/s below which mirrors start |
| `fastPrimaryThreshold` | `2048000` | B/s above which mirrors are skipped |
| `sizeThreshold` | `1048576` | files below this size do not start mirrors |
| `minReplaceTime` | `30000` | ms before a slow source may be replaced |
| `chunks` | `'auto'` | max lease count |
| `minSliceSize` | `4194304` | min slice size / takeover threshold |
| `retries` | `3` | retries per source |
| `timeout` | `300000` | overall download timeout (ms) |
| `connectTimeout` | `10000` | connect timeout (ms) |
| `onComplete` / `onError` | - | completion / error callbacks |

`DEFAULT_CONFIG` and `mergeConfig(user)` are exported if you need the resolved config.
Types (`DownloadOptions`, `DownloadConfig`, `ProgressInfo`, `DownloadResult`, ...) are
exported too.

## Behavior notes

- ESM only: use `import`, and the file extension `.js` in relative imports if you
  re-export it.
- Resume is automatic: rerunning the same call reuses a complete output file, or a merged
  temp file that is >= 90% complete.
- Slow sources are aborted and their ranges taken over; the caller does not manage chunks.
- Without Range support on the server, sources download the whole file and the first to
  finish wins.
