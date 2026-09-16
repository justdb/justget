/**
 * In-memory buffer utilities (replacement for Node.js fs)
 * In-memory buffer utilities
 */

/** Concatenate several Uint8Arrays into one contiguous Uint8Array */
export function concatBuffers(chunks: Uint8Array[]): Uint8Array {
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0];
  const totalLength = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const result = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) result.set(chunk, offset), offset += chunk.byteLength;
  return result;
}

/** hex string -> Uint8Array */
export function hexToUint8Array(hex: string): Uint8Array {
  const normalized = hex.replace(/^0x/i, '');
  const result = new Uint8Array(normalized.length / 2);
  for (let i = 0; i < normalized.length; i += 2)
    result[i / 2] = parseInt(normalized.substring(i, i + 2), 16);
  return result;
}

/** Uint8Array -> hex string */
export function uint8ArrayToHex(data: Uint8Array): string {
  return Array.from(data).map((b) => b.toString(16).padStart(2, '0')).join('');
}