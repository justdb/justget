/**
 * HTTP layer: source probing and range streaming
 * HTTP layer: source probing and range chunk streaming
 */

import fetch from 'node-fetch';
import type { Response } from 'node-fetch';
import type { Readable } from 'node:stream';
import type { RangeCheckResult } from '../types.js';

/** Common options */
export interface HttpOptions {
  /** connect timeout */
  connectTimeout?: number;
  /** overall timeout */
  timeout?: number;
  /** extra headers */
  headers?: Record<string, string>;
  /** external abort signal */
  signal?: AbortSignal;
}

/** Opened response stream */
export interface OpenedStream {
  status: number;
  /** Body length (the range length on 206) */
  contentLength?: number;
  /** Full file length (from the Content-Range total) */
  totalLength?: number;
  /** whether server honored Range */
  supportsRange: boolean;
  /** Response body (Node stream) */
  body: Readable;
  /** cancel immediately */
  cancel: () => void;
}

/** HTTP error carrying the status code (drives immediate-failure logic) */
export class HttpError extends Error {
  constructor(public readonly status: number, url: string) {
    super(`HTTP ${status}: ${url}`);
    this.name = 'HttpError';
  }
}

/** combine signals */
function combineSignals(...signals: Array<AbortSignal | undefined>): AbortSignal {
  const controller = new AbortController();
  for (const signal of signals) {
    if (!signal) continue;
    if (signal.aborted) {
      controller.abort(signal.reason);
      return controller.signal;
    }
    signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
  }
  return controller.signal;
}

/** parse content length */
function parseContentLength(value: string | null): number | undefined {
  if (!value) return undefined;
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

/** parse total from content-range */
function parseContentRangeTotal(value: string | null): number | undefined {
  if (!value) return undefined;
  const match = /bytes\s+\d+-\d+\/(\d+)/i.exec(value);
  if (!match) return undefined;
  const n = Number.parseInt(match[1], 10);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Probe a source: file size and Range support.
 * Prefers GET Range: bytes=0-0 (a 1-byte body makes servers end/flush
 * immediately; HEAD can stall for seconds on servers that suppress body
 * writes and only flush headers at end). Falls back to HEAD.
 */
export async function probe(
  url: string,
  options: HttpOptions = {}
): Promise<RangeCheckResult> {
  const timeout = options.connectTimeout ?? 10_000;

  // 1) GET Range: bytes=0-0
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const res = await fetch(url, {
        redirect: 'follow',
        signal: combineSignals(controller.signal, options.signal),
        headers: { Range: 'bytes=0-0', ...options.headers },
      });
      if (res.status >= 400) {
        // 4xx/5xx does not condemn the source (may be a broken range) -> fall through to HEAD
        (res.body as Readable | null)?.destroy();
      } else if (res.status === 206) {
        const total = parseContentRangeTotal(res.headers.get('content-range'));
        (res.body as Readable | null)?.destroy();
        return { supportsRange: true, contentLength: total, acceptRanges: 'bytes' };
      } else {
        const contentLength = parseContentLength(res.headers.get('content-length'));
        (res.body as Readable | null)?.destroy();
        return { supportsRange: false, contentLength, acceptRanges: undefined };
      }
    } finally {
      clearTimeout(timer);
    }
  } catch {
    // fall through
  }

  // 2) HEAD fallback
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const res = await fetch(url, {
        method: 'HEAD',
        redirect: 'follow',
        signal: combineSignals(controller.signal, options.signal),
        headers: options.headers,
      });
      // error status → let download phase handle it
      if (res.status >= 400) {
        (res.body as Readable | null)?.destroy();
        return { supportsRange: false };
      }
      const contentLength = parseContentLength(res.headers.get('content-length'));
      const acceptRanges = res.headers.get('accept-ranges') ?? undefined;
      // HEAD succeeded with a known length -> decide immediately
      if (contentLength !== undefined || res.status === 206 || res.status === 200) {
        // Destroy the body or the keep-alive socket hangs and the process never exits
        (res.body as Readable | null)?.destroy();
        return {
          supportsRange: acceptRanges === 'bytes' || res.status === 206,
          contentLength,
          acceptRanges,
        };
      }
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return { supportsRange: false };
  }

  return { supportsRange: false };
}

/**
 * Open a ranged download stream
 *
 * Servers that ignore Range return 200 with the full body; the caller skips start bytes.
 */
export async function openRangeStream(
  url: string,
  start?: number,
  end?: number,
  options: HttpOptions = {}
): Promise<OpenedStream> {
  const connectTimeout = options.connectTimeout ?? 10_000;
  const overallTimeout = options.timeout ?? 300_000;

  // connect phase: response headers must arrive within connectTimeout
  const connectController = new AbortController();
  const connectTimer = setTimeout(() => connectController.abort(), connectTimeout);
  const headers: Record<string, string> = { ...options.headers };
  if (start !== undefined && end !== undefined) headers.Range = `bytes=${start}-${end}`;
  let res: Response;
  try {
    res = await fetch(url, {
      redirect: 'follow',
      signal: combineSignals(connectController.signal, options.signal),
      headers,
    });
  } finally {
    clearTimeout(connectTimer);
  }

  // error status → throw with status code
  if (res.status >= 400) {
    (res.body as Readable | null)?.destroy();
    throw new HttpError(res.status, url);
  }

  // stream phase: overall timeout
  const bodyController = new AbortController();
  const bodyTimer = setTimeout(() => bodyController.abort(), overallTimeout);
  // unref: the timeout is a backstop; a ref'd timer would keep the process
  // alive for overallTimeout ms after the download completes
  bodyTimer.unref?.();
  const combined = combineSignals(bodyController.signal, options.signal);
  const onAbort = () => {
    (res.body as Readable | null)?.destroy();
  };
  combined.addEventListener('abort', onAbort, { once: true });

  const contentRange = res.headers.get('content-range');
  const totalLength = parseContentRangeTotal(contentRange);

  return {
    status: res.status,
    contentLength: parseContentLength(res.headers.get('content-length')),
    totalLength,
    supportsRange: res.status === 206,
    body: res.body as unknown as Readable,
    cancel: () => {
      clearTimeout(bodyTimer);
      (res.body as Readable | null)?.destroy();
    },
  };
}

/** Read the body chunk by chunk (for writing files and counting) */
export async function consumeBody(
  body: Readable,
  onChunk: (chunk: Buffer) => void | Promise<void>,
  signal?: AbortSignal
): Promise<void> {
  for await (const chunk of body) {
    if (signal?.aborted) throw new Error('Aborted');
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    await onChunk(buffer);
  }
}
