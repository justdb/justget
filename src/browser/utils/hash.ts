/**
 * 基于 Web Crypto API 的哈希工具
 * Hash utilities using Web Crypto API (替代 Node.js crypto.createHash)
 *
 * 非安全上下文（http 非 localhost）下 crypto.subtle 不可用，
 * 内置纯 JS SHA-256 fallback（FIPS 180-4），保证 SHA-256 校验始终可用。
 */

/**
 * 计算数据的哈希值
 * - 安全上下文：Web Crypto API（SHA-1/256/512）
 * - 非安全上下文：纯 JS SHA-256 fallback（sha256 可用，其余抛错提示）
 */
export async function digest(
  data: Uint8Array,
  algorithm: 'md5' | 'sha1' | 'sha256' | 'sha512' = 'sha256'
): Promise<string> {
  if (algorithm === 'md5') {
    throw new Error('MD5 不被 Web Crypto API 支持，请用 SHA-256 替代');
  }

  // 检测 WebCrypto 可用性；不可用或调用失败 → 纯 JS fallback
  try {
    if (typeof crypto === 'undefined' || !crypto.subtle || !crypto.subtle.digest) {
      throw new Error('WebCrypto unavailable');
    }
    const webAlgo = algorithm === 'sha1' ? 'SHA-1'
      : algorithm === 'sha256' ? 'SHA-256'
      : 'SHA-512';
    const hashBuffer = await crypto.subtle.digest(webAlgo, data as BufferSource);
    const hashArray = new Uint8Array(hashBuffer);
    return hexFromBytes(hashArray);
  } catch {
    if (algorithm === 'sha256') return sha256Digest(data);
    throw new Error(
      '非安全上下文：WebCrypto 不可用，纯 JS fallback 仅支持 sha256；请改用 sha256'
    );
  }
}

/** Uint8Array → hex 字符串 */
export function hexFromBytes(bytes: Uint8Array): string {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * 纯 JS SHA-256（FIPS 180-4）
 * 用于非安全上下文（http 非 localhost / 无 crypto.subtle）时的校验兜底
 */
export function sha256Digest(data: Uint8Array): string {
  // 64 轮常量（前 64 素数的立方根小数部分）
  const K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);

  const len = data.length;
  // 填充：0x80 + 零填充 + 64 位大端长度，使总长 ≡ 0 (mod 64)
  const totalLen = ((len + 8 >> 6) + 1) * 64;
  const msg = new Uint8Array(totalLen);
  msg.set(data);
  msg[len] = 0x80;

  // 64 位位长度（大端）；len < 2^53 时精确
  const bitLength = len * 8;
  const lenHi = Math.floor(bitLength / 0x100000000);
  const lenLo = bitLength % 0x100000000;
  const be64 = (n: number, offset: number): void => {
    msg[offset] = (n >>> 24) & 0xff;
    msg[offset + 1] = (n >>> 16) & 0xff;
    msg[offset + 2] = (n >>> 8) & 0xff;
    msg[offset + 3] = n & 0xff;
  };
  be64(lenHi, totalLen - 8);
  be64(lenLo, totalLen - 4);

  // 初始 H（前 8 素数的平方根小数部分）
  const H = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);

  const rotr = (x: number, n: number): number => (x >>> n) | (x << (32 - n));

  for (let off = 0; off < totalLen; off += 64) {
    // 消息调度
    for (let i = 0; i < 16; i++) {
      const o = off + i * 4;
      w[i] = (msg[o] << 24) | (msg[o + 1] << 16) | (msg[o + 2] << 8) | msg[o + 3];
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }

    let a = H[0], b = H[1], c = H[2], d = H[3],
        e = H[4], f = H[5], g = H[6], h = H[7];

    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[i] + w[i]) | 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) | 0;
      h = g; g = f; f = e; e = (d + temp1) | 0;
      d = c; c = b; b = a; a = (temp1 + temp2) | 0;
    }

    H[0] = (H[0] + a) | 0; H[1] = (H[1] + b) | 0;
    H[2] = (H[2] + c) | 0; H[3] = (H[3] + d) | 0;
    H[4] = (H[4] + e) | 0; H[5] = (H[5] + f) | 0;
    H[6] = (H[6] + g) | 0; H[7] = (H[7] + h) | 0;
  }

  // 大端序输出（SHA-256 规范，Uint32Array.buffer 在 x86 上小端）
  const out = new Uint8Array(32);
  for (let i = 0; i < 8; i++) {
    out[i * 4] = (H[i] >>> 24) & 0xff;
    out[i * 4 + 1] = (H[i] >>> 16) & 0xff;
    out[i * 4 + 2] = (H[i] >>> 8) & 0xff;
    out[i * 4 + 3] = H[i] & 0xff;
  }
  return hexFromBytes(out);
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