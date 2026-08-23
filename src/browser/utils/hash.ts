/**
 * 基于 Web Crypto API 的哈希工具
 * Hash utilities using Web Crypto API (替代 Node.js crypto.createHash)
 */

export async function digest(
  data: Uint8Array,
  algorithm: 'md5' | 'sha1' | 'sha256' | 'sha512' = 'sha256'
): Promise<string> {
  if (algorithm === 'md5') {
    throw new Error('MD5 不被 Web Crypto API 支持，请用 SHA-256 替代');
  }
  const webAlgo = algorithm === 'sha1' ? 'SHA-1'
    : algorithm === 'sha256' ? 'SHA-256'
    : 'SHA-512';
  const hashBuffer = await crypto.subtle.digest(webAlgo, data as BufferSource);
  const hashArray = new Uint8Array(hashBuffer);
  return Array.from(hashArray).map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** 简单字符串哈希（FNV-1a 32-bit），用于缓存 key */
export function generateShortHash(input: string, length: number = 8): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0').slice(0, length);
}