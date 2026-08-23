/**
 * 下载源缓存：记住哪个源上次下载成功，下次优先使用（localStorage）
 *
 * 原理：对资源 URL 做哈希，在 localStorage 中记录成功下载的镜像地址。
 * 下次下载同一资源时，把成功过的镜像提为主站，跳过慢速源。
 *
 * 存储：localStorage
 *   key:   justget:cache:<resourceHash>
 *   value: { bestUrl, timestamp, successCount }
 *   7 天自动过期
 */

const STORAGE_PREFIX = 'justget:cache:';
const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface CachedSource {
  bestUrl: string;
  timestamp: number;
  successCount: number;
}

/** 生成缓存 key */
export function cacheKey(resourceUrl: string): string {
  try {
    const u = new URL(resourceUrl);
    return STORAGE_PREFIX + simpleHash(u.hostname + u.pathname);
  } catch {
    return STORAGE_PREFIX + simpleHash(resourceUrl);
  }
}

/** 存：记录哪个源下载成功了 */
export function saveBestSource(resourceUrl: string, successfulUrl: string): void {
  try {
    const key = cacheKey(resourceUrl);
    const existing = loadEntry(key);
    const entry: CachedSource = {
      bestUrl: successfulUrl,
      timestamp: Date.now(),
      successCount: (existing?.successCount ?? 0) + 1,
    };
    localStorage.setItem(key, JSON.stringify(entry));
  } catch { /* localStorage 不可用时静默 */ }
}

/** 读：获取上次成功下载的源 */
export function loadBestSource(resourceUrl: string): string | null {
  try {
    const key = cacheKey(resourceUrl);
    const entry = loadEntry(key);
    if (!entry) return null;
    if (Date.now() - entry.timestamp > DEFAULT_TTL_MS) {
      localStorage.removeItem(key);
      return null;
    }
    return entry.bestUrl;
  } catch { return null; }
}

/**
 * 检查是否有之前成功过的镜像，有则与主站交换位置
 * 下次下载时，成功过的镜像直接当主站用，不用等预热
 */
export function prioritizeMirrors(
  primaryUrl: string,
  mirrors: string[],
  resourceUrl: string,
): { primaryUrl: string; mirrors: string[] } {
  const bestUrl = loadBestSource(resourceUrl);
  if (!bestUrl) return { primaryUrl, mirrors };
  if (bestUrl === primaryUrl) return { primaryUrl, mirrors };
  const idx = mirrors.indexOf(bestUrl);
  if (idx !== -1) {
    const newMirrors = [...mirrors];
    newMirrors.splice(idx, 1, primaryUrl);
    return { primaryUrl: bestUrl, mirrors: newMirrors };
  }
  return { primaryUrl, mirrors };
}

/** 记录成功下载的源 */
export function recordSuccess(resourceUrl: string, successfulUrl: string): void {
  saveBestSource(resourceUrl, successfulUrl);
}

// ---- 内部 ----

function loadEntry(key: string): CachedSource | null {
  const raw = localStorage.getItem(key);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as CachedSource;
    if (!parsed.bestUrl || !parsed.timestamp) return null;
    return parsed;
  } catch { return null; }
}

function simpleHash(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export { DEFAULT_TTL_MS, STORAGE_PREFIX };