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
 * Stable on-disk directory name for a mailbox. The API/mailbox id is the
 * canonical identity; hashing it keeps directory names filesystem-safe and
 * avoids leaking mailbox addresses in paths.
 * @param {string} mailboxId
 * @returns {string}
 */
export function mailboxHash(mailboxId) {
  return sha256Hex(String(mailboxId));
}
