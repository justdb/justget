---
name: justget-browser
description: Download large assets in the browser with justget/browser - zero-dependency in-memory downloads, mirror racing with a learning cache, Web Crypto checksum. Use in front-end apps, browser extensions or workers that fetch big model/data files where one CDN may be slow or blocked.
---

# justget-browser

Browser build of justget, imported as `justget/browser`. Zero dependencies, in-memory
storage, whole-file racing (no Range chunking - a single request per source is
browser-cache friendly), and a learning cache that remembers which mirror worked.

## Basic download

```ts
import { download } from 'justget/browser';

const result = await download({ url: 'https://example.com/models/face.bin' });

// result.data is a Blob by default
const objectUrl = URL.createObjectURL(result.data as Blob);
```

The result is `DownloadResult`: `data` (Blob or Uint8Array), `bytes`, `duration`,
`averageSpeed`, `sources`, `mimeType`.

## Mirrors and the learning cache

```ts
const result = await download({
  url: 'https://github.com/owner/repo/releases/download/v1.0/model.bin',
  mirrors: [
    'https://gh-proxy.com/https://github.com/owner/repo/releases/download/v1.0/model.bin',
    'https://mirror.example.com/model.bin',
  ],
});
```

Mirrors are released one at a time when the primary is slow. The first source to finish
wins and the others are aborted. A successful mirror is remembered in `localStorage`
(key `justget:cache:<hash>`, 7-day TTL) and promoted to primary on the next download of
the same resource. Storage failures are silent (private mode, disabled storage).

## Progress

```ts
await download({
  url,
  options: {
    onProgress: (p) => {
      console.log(`${p.percentage.toFixed(1)}% | ${(p.speed / 1024).toFixed(0)} KB/s`);
    },
  },
});
```

## Uint8Array for WASM / face-api

```ts
const result = await download({ url, options: { responseType: 'uint8array' } });
const bytes = result.data as Uint8Array;
```

## Checksum

```ts
await download({
  url,
  options: {
    checksum: 'b413e420...',
    checksumAlgorithm: 'sha256',
  },
});
```

- `sha256` works everywhere: Web Crypto in secure contexts, a pure-JS fallback in
  insecure contexts (plain http, non-localhost).
- `sha1` / `sha512` need Web Crypto (secure context).
- `md5` is not supported by the Web Crypto API - use `sha256`.
- On mismatch the winning source is dropped and the remaining sources are re-raced; the
  promise rejects only when no source passes.

## Notes

- Fully in-memory: very large files are bounded by the tab's memory.
- No Range chunking: one request per source, whole file; the browser HTTP cache applies.
- `DEFAULT_CONFIG`, `mergeConfig`, `ChecksumMismatchError`, `prioritizeMirrors` and cache
  helpers are exported for advanced use.
