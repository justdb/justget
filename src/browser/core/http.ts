/**
 * HTTP 层：浏览器原生 fetch 封装
 * Browser-native fetch wrapper
 *
 * 整文件下载，不分块 Range，浏览器缓存友好。
 * 用 AbortController 做竞速取消。
 */

import type { RangeCheckResult } from '../../types.js';

/** 下载/探测通用选项 */
export interface HttpOptions {
  connectTimeout?: number;
  timeout?: number;
  signal?: AbortSignal;
}

/** 打开的响应流 */
export interface OpenedStream {
  status: number;
  contentLength?: number;
  body: ReadableStream<Uint8Array>;
  /** 取消/中止下载（含 cleanup） */
  cancel: () => void;
  /** 清理资源（bodyTimer/监听器）——自然完成后也必须调用，
   * 否则 300s 看门狗定时器会悬挂进程/页面 */
  cleanup: () => void;
}

/** 探测一个源：文件大小（仅 HEAD）。
 * 当前下载主流程未使用（保留供调用方手动物理探测），
 * 因此处返回的 supportsRange 恒为 false（浏览器版不分块）。 */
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

/** 打开一个整文件下载流 */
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

/** 流式读取响应体，逐块回调 */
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