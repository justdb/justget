/**
 * Source cache: remembers which source succeeded last time and prefers it (localStorage)
 *
 * How it works: hash the resource URL and store the mirror that succeeded in
 * localStorage; on the next download of the same resource, promote that mirror
 * to primary and skip the slow source.
 *
 * Storage: localStorage
 *   key:   justget:cache:<resourceHash>
 *   value: { bestUrl, timestamp, successCount }
 *   entries auto-expire after 7 days
 */

const STORAGE_PREFIX = 'justget:cache:';
const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface CachedSource {
  bestUrl: string;
  timestamp: number;
  successCount: number;
}

/** Build a cache key */
export function cacheKey(resourceUrl: string): string {
  try {
    const u = new URL(resourceUrl);
    return STORAGE_PREFIX + simpleHash(u.hostname + u.pathname);
  } catch {
    return STORAGE_PREFIX + simpleHash(resourceUrl);
  }
}

/** Write: record which source downloaded successfully */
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
  } catch { /* silent when localStorage is unavailable */ }
}

/** Read: the source that succeeded last time */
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
 * If a previously successful mirror exists, swap it with the primary so the
 * next download uses it directly without waiting for warmup.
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

/** Record a successful download source */
export function recordSuccess(resourceUrl: string, successfulUrl: string): void {
  saveBestSource(resourceUrl, successfulUrl);
}

// ---- internal ----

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