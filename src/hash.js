import crypto from 'node:crypto';

/**
 * SHA-256 hex digest of a string, Buffer or typed array.
 * @param {string | Buffer | ArrayBuffer | ArrayBufferView} input
 * @returns {string}
 */
export function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}
