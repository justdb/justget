---
name: justget
description: Download large files fast on slow or unreliable networks with the justget CLI (multi-source racing, mirrors, resume, checksum). Use when a download from GitHub Releases, nodejs.org or a model hub is slow, times out or is blocked, or when a big artifact must be fetched reliably in a script or CI.
---

# justget

Multi-source racing chunked downloader. The primary URL and every mirror download
concurrently: the fastest source wins, slow sources get replaced, and a primary that
fails with 4xx/5xx or a connection error hands over to mirrors immediately.
Requires Node.js >= 18.

## Quick start

Run without installing, always pin an output path:

```bash
npx -y justget <url> -o <file>
```

Install globally if you use it repeatedly:

```bash
npm install -g justget
justget <url> -o <file>
```

## When to use it

- A download from GitHub Releases, nodejs.org or a model hub is slow or times out.
- The official source is blocked or rate-limited and a mirror of the same artifact exists.
- A large file must be fetched reliably in a script, CI job or agent session.
- You need a checksum-verified download.

For tiny files a plain `curl` is enough: justget only starts mirrors for files above
1 MB by default.

## Race with mirrors

`-m` is repeatable. Pass the same artifact from different sources:

```bash
npx -y justget https://github.com/owner/repo/releases/download/v1.0/file.zip -o file.zip \
  -m https://gh-proxy.com/https://github.com/owner/repo/releases/download/v1.0/file.zip \
  -m https://mirror.example.com/file.zip
```

Mirror URL patterns (examples only - verify the mirror still serves the artifact):

- GitHub proxy: `https://gh-proxy.com/<original github url>`
- Node distributions: `https://npmmirror.com/mirrors/node/...`
- Tsinghua mirror: `https://mirrors.tuna.tsinghua.edu.cn/nodejs-release/...`

If the primary is fast, mirrors are never started; if it is slow or fails, they take over.
No mirror list is required for a healthy source.

## Verify and resume

```bash
# checksum (algo: md5|sha1|sha256|sha512, default sha256)
npx -y justget <url> -o file.zip --checksum <expected-hash> --checksum-algo sha256
```

Rerun the exact same command to resume: a complete output file is reused as-is, and an
interrupted download resumes from the merged temp file when it is >= 90% complete.
Temp files are named `.justget-<basename>-<hash>-r<start>.<ext>` and are cleaned after
success.

## Agent-friendly flags

- `--quiet` / `-q` - no progress and no source summary; use it in agent/tool output.
- `--no-progress` - keep the source summary, drop the live progress bar.
- Progress is auto-disabled when stdout is not a TTY, so CI is already quiet.

## Tuning (rarely needed)

```bash
npx -y justget <url> -o <file> \
  --warmup 5000                    # ms to observe the primary before mirrors
  --min-speed 512000               # B/s below which mirrors start
  --fast-primary-threshold 2048000 # B/s above which mirrors are skipped
  --min-size 1048576              # only race mirrors for files above this size
  --chunks 8                      # max lease count (or auto)
  --chunk-size 4194304            # min slice size in bytes (or auto)
  --retries 3 --retry-delay 2000 --timeout 300000 --connect-timeout 10000
```

Force mirror racing for small files with `--min-size 0 --fast-primary-threshold 0`.
Run `justget --help` for the full list - it is the source of truth for the installed
version.

## Failure handling

- Exit code 0 = downloaded (and checksum verified when requested); 1 = failure.
- 4xx/5xx or connection errors on the primary switch to mirrors immediately.
- A checksum mismatch fails the run: re-check the expected hash, or drop a bad mirror.
- An existing output file with the full expected size is treated as already downloaded;
  delete it to force a fresh download.
