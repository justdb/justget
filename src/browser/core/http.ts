/**
 * HTTP layer: thin wrapper over the browser fetch API
 * Browser-native fetch wrapper
 *
 * Whole-file downloads (no Range chunking), browser-cache friendly.
 * Racing cancellation via AbortController.
 */

import type { RangeCheckResult } from '../../types.js';

/** Common options for download/probe */
export interface HttpOptions {
  connectTimeout?: number;
  timeout?: number;
  signal?: AbortSignal;
}

/** An opened response stream */
export interface OpenedStream {
  status: number;
  contentLength?: number;
  body: ReadableStream<Uint8Array>;
  /** Cancel/abort the download (includes cleanup) */
  cancel: () => void;
  /** Release resources (bodyTimer/listeners) — must be called even after a
   * natural completion, or the watchdog timer keeps the page alive */
  cleanup: () => void;
}

/** Probe a source: file size (HEAD only). Unused by the main download flow
 * (kept for callers doing manual probing); supportsRange is always false here
 * because the browser edition does not chunk. */
export async function probe(
  url: string,
  options: HttpOptions = {}
): Promise<RangeCheckResult> {
  const timeout = options.connectTimeout ?? 10_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetch(url, { method: 'HEAD', redirect: 'follow', signal: controller.signal });
    if (res.status >= 400) return { supportsRange: false };
    const contentLength = parseContentLength(res.headers.get('content-length'));
    return { supportsRange: false, contentLength };
  } catch {
    return { supportsRange: false };
  } finally {
    clearTimeout(timer);
  }
}

/** Open a whole-file download stream */
export async function openStream(
  url: string,
  options: HttpOptions = {}
): Promise<OpenedStream> {
  const connectTimeout = options.connectTimeout ?? 10_000;
  const overallTimeout = options.timeout ?? 300_000;

  const connectController = new AbortController();
  const connectTimer = setTimeout(() => connectController.abort(), connectTimeout);
  try {
    const res = await fetch(url, { redirect: 'follow', signal: connectController.signal });
    if (res.status >= 400) {
      res.body?.getReader().cancel();
      throw new HttpError(res.status, url);
    }
    const bodyController = new AbortController();
    const bodyTimer = setTimeout(() => bodyController.abort(), overallTimeout);
    const combined = combineSignals(bodyController.signal, options.signal);
    const onAbort = () => res.body?.getReader().cancel();
    combined.addEventListener('abort', onAbort, { once: true });
    const cleanup = (): void => {
      clearTimeout(bodyTimer);
      combined.removeEventListener('abort', onAbort);
    };
    return {
      status: res.status,
      contentLength: parseContentLength(res.headers.get('content-length')),
      body: res.body!,
      cancel: () => { cleanup(); res.body?.getReader().cancel(); },
      cleanup,
    };
  } finally {
    clearTimeout(connectTimer);
  }
}

/** Read the body chunk by chunk */
export async function consumeBody(
  body: ReadableStream<Uint8Array>,
  onChunk: (chunk: Uint8Array) => void | Promise<void>,
  signal?: AbortSignal
): Promise<void> {
  const reader = body.getReader();
  try {
    for (;;) {
      if (signal?.aborted) throw new Error('Aborted');
      const { done, value } = await reader.read();
      if (done) break;
      await onChunk(value);
    }
  } finally {
    reader.releaseLock();
  }
}

export class HttpError extends Error {
  constructor(public readonly status: number, url: string) {
    super(`HTTP ${status}: ${url}`);
    this.name = 'HttpError';
  }
}

function parseContentLength(value: string | null): number | undefined {
  if (!value) return undefined;
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

function combineSignals(...signals: Array<AbortSignal | undefined>): AbortSignal {
  const controller = new AbortController();
  for (const signal of signals) {
    if (!signal) continue;
    if (signal.aborted) { controller.abort(signal.reason); return controller.signal; }
    signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
  }
  return controller.signal;
}