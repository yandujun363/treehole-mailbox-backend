import { sha256Hex } from './hash.js';

/**
 * Normalize text for hashing: unify line endings and remove trailing
 * whitespace. Keeps the actual content otherwise untouched.
 */
export function normalizeText(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+$/gm, '')
    .trim();
}

/**
 * Convert a parsed attachment content value to bytes.
 * @param {unknown} content
 * @returns {Buffer}
 */
export function toBytes(content) {
  if (content == null) return Buffer.alloc(0);
  if (typeof content === 'string') return Buffer.from(content, 'utf8');
  if (content instanceof ArrayBuffer) return Buffer.from(content);
  if (ArrayBuffer.isView(content)) {
    return Buffer.from(content.buffer, content.byteOffset, content.byteLength);
  }
  return Buffer.from(String(content), 'utf8');
}

export function attachmentHash(attachment) {
  return sha256Hex(toBytes(attachment?.content));
}

function fromAddress(parsed) {
  const from = parsed?.from;
  if (!from) return '';
  if (Array.isArray(from.group)) {
    const first = from.group.find((item) => item && item.address);
    return first ? String(first.address).trim().toLowerCase() : '';
  }
  return from.address ? String(from.address).trim().toLowerCase() : '';
}

/**
 * Canonical content hash used for hard de-duplication.
 *
 * Included: sender address, subject, decoded text body, decoded HTML body and
 * the sorted hashes of attachment contents.
 *
 * Excluded on purpose: Received/DKIM/ARC headers, MIME boundaries, Date and
 * Message-ID. Those change between re-deliveries or may be absent and forged.
 *
 * @param {object} parsed postal-mime parse result
 */
export function computeContentHash(parsed) {
  const text = normalizeText(parsed?.text ?? '');
  const html = normalizeText(parsed?.html ?? '');
  const attachments = (parsed?.attachments ?? [])
    .map((attachment) => attachmentHash(attachment))
    .sort();

  const parts = [
    'treehole-content-v1',
    `from:${fromAddress(parsed)}`,
    `subject:${normalizeText(parsed?.subject ?? '')}`,
    `text:${sha256Hex(text)}`,
    `html:${sha256Hex(html)}`,
    `attachments:${attachments.join(',')}`,
  ];
  return sha256Hex(parts.join('\n'));
}
