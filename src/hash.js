import crypto from 'node:crypto';

/**
 * SHA-256 hex digest of a string, Buffer or typed array.
 * @param {string | Buffer | ArrayBuffer | ArrayBufferView} input
 * @returns {string}
 */
export function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

/**
 * Stable on-disk directory name for a mailbox. The mailbox email address is
 * the canonical identity; hashing it keeps directory names filesystem-safe
 * and avoids leaking mailbox addresses in paths.
 * @param {string} mailboxEmail
 * @returns {string}
 */
export function mailboxHash(mailboxEmail) {
  return sha256Hex(String(mailboxEmail));
}
