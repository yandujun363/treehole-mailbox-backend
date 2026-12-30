import { randomUUID } from 'node:crypto';
import PostalMime from 'postal-mime';
import { attachmentHash, computeContentHash, normalizeText, toBytes } from './canonical.js';

function mailboxOf(address) {
  if (!address || typeof address !== 'object') return { name: '', address: '' };
  if (Array.isArray(address.group)) return mailboxOf(address.group[0]);
  return {
    name: address.name || '',
    address: address.address || '',
  };
}

function formatMailbox(mailbox) {
  if (!mailbox || !mailbox.address) return '';
  return mailbox.name ? `${mailbox.name} <${mailbox.address}>` : mailbox.address;
}

function addressList(list) {
  if (!Array.isArray(list)) return '';
  return list
    .map((entry) => {
      if (entry && Array.isArray(entry.group)) {
        return entry.group.map(mailboxOf).map(formatMailbox).filter(Boolean).join(', ');
      }
      return formatMailbox(mailboxOf(entry));
    })
    .filter(Boolean)
    .join(', ');
}

function stripHtml(html) {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

const MIME_BY_EXTENSION = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  ico: 'image/x-icon',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  pdf: 'application/pdf',
  txt: 'text/plain',
  csv: 'text/csv',
  html: 'text/html',
  htm: 'text/html',
  zip: 'application/zip',
};

function resolveMimeType(attachment) {
  const given = String(attachment.mimeType || '').trim().toLowerCase();
  if (given && given !== 'application/octet-stream') return given;
  const filename = attachment.filename || '';
  const match = /\.([a-z0-9]+)$/i.exec(filename);
  if (!match) return given || 'application/octet-stream';
  return MIME_BY_EXTENSION[match[1].toLowerCase()] || given || 'application/octet-stream';
}

export function buildSnippet(parsed, maxLength = 300) {
  const text = normalizeText(parsed?.text ?? '');
  const source = text || stripHtml(parsed?.html ?? '');
  return source.replace(/\s+/g, ' ').trim().slice(0, maxLength);
}

export function textToHtml(text) {
  const escaped = String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  return `<pre>${escaped}</pre>`;
}

export function rawHeadersText(headers) {
  return (headers || [])
    .map((header) => `${header.originalKey || header.key}: ${header.value}`)
    .join('\n');
}

const DROPPED_HEADERS = new Set([
  'mime-version',
  'dkim-signature',
  'arc-seal',
  'arc-message-signature',
  'arc-authentication-results',
  'authentication-results',
  'received-spf',
]);

function shouldDropHeader(key) {
  const name = String(key || '').toLowerCase();
  return name.startsWith('content-') || DROPPED_HEADERS.has(name);
}

function base64Lines(value) {
  const encoded = Buffer.from(String(value ?? ''), 'utf8').toString('base64');
  return encoded.match(/.{1,76}/g)?.join('\r\n') ?? '';
}

/**
 * Rebuild a normal RFC822 message with only the decoded text/HTML bodies.
 * Used when attachment limits are exceeded.
 */
function buildTextOnlyMessage(parsed) {
  const lines = [];
  for (const header of parsed.headers || []) {
    const key = header.originalKey || header.key;
    if (!key || shouldDropHeader(key)) continue;
    const value = String(header.value ?? '').replace(/\r?\n/g, ' ').trim();
    lines.push(`${key}: ${value}`);
  }

  const text = parsed.text || '';
  const html = parsed.html || '';
  const boundary = `treehole-trim-${randomUUID()}`;

  lines.push('MIME-Version: 1.0');
  if (text && html) {
    lines.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);
    lines.push('');
    lines.push(`--${boundary}`);
    lines.push('Content-Type: text/plain; charset=utf-8');
    lines.push('Content-Transfer-Encoding: base64');
    lines.push('');
    lines.push(base64Lines(text));
    lines.push(`--${boundary}`);
    lines.push('Content-Type: text/html; charset=utf-8');
    lines.push('Content-Transfer-Encoding: base64');
    lines.push('');
    lines.push(base64Lines(html));
    lines.push(`--${boundary}--`);
    lines.push('');
  } else {
    const useHtml = !text && Boolean(html);
    lines.push(
      `Content-Type: ${useHtml ? 'text/html' : 'text/plain'}; charset=utf-8`,
    );
    lines.push('Content-Transfer-Encoding: base64');
    lines.push('');
    lines.push(base64Lines(useHtml ? html : text));
  }

  return Buffer.from(lines.join('\r\n'), 'utf8');
}

/**
 * Parse a raw message for indexing. Does not keep the body in the database.
 */
export async function parseForIndex(raw, limits = {}) {
  const parsed = await new PostalMime().parse(raw);
  const from = mailboxOf(parsed.from);
  const sentAt = parsed.date ? Date.parse(parsed.date) : Number.NaN;
  const rawSize = toBytes(raw).length;
  const originalAttachmentCount = parsed.attachments.length;
  const attachmentSizes = parsed.attachments.map(
    (attachment) => toBytes(attachment.content).length,
  );

  const maxMailBytes = Number.isFinite(limits.maxMailBytes)
    ? limits.maxMailBytes
    : Infinity;
  const maxAttachments = Number.isFinite(limits.maxAttachments)
    ? limits.maxAttachments
    : Infinity;
  const maxAttachmentBytes = Number.isFinite(limits.maxAttachmentBytes)
    ? limits.maxAttachmentBytes
    : Infinity;

  const trimReasons = [];
  if (rawSize > maxMailBytes) trimReasons.push('mail-size');
  if (originalAttachmentCount > maxAttachments) {
    trimReasons.push('attachment-count');
  }
  if (attachmentSizes.some((size) => size > maxAttachmentBytes)) {
    trimReasons.push('attachment-size');
  }

  const trimmed = trimReasons.length > 0 && originalAttachmentCount > 0;
  const trimmedRaw = trimmed ? buildTextOnlyMessage(parsed) : null;

  return {
    contentHash: computeContentHash(parsed),
    messageId: parsed.messageId || null,
    fromAddr: from.address || '',
    fromName: from.name || '',
    toAddr: addressList(parsed.to),
    subject: parsed.subject || '',
    dateHeader: parsed.date || '',
    sentAt: Number.isFinite(sentAt) ? sentAt : null,
    snippet: buildSnippet(parsed),
    hasAttachments: trimmed ? false : originalAttachmentCount > 0,
    attachmentCount: trimmed ? 0 : originalAttachmentCount,
    trimmed,
    trimmedRaw,
    trimReasons,
    originalAttachmentCount,
    originalSize: rawSize,
    storedSize: trimmed ? trimmedRaw.length : rawSize,
  };
}

/**
 * Parse a raw message for the detail/attachment/header endpoints.
 */
export async function parseForView(raw) {
  const parsed = await new PostalMime().parse(raw);
  const attachments = parsed.attachments.map((attachment) => {
    const bytes = toBytes(attachment.content);
    return {
      id: attachmentHash(attachment),
      filename: attachment.filename || 'attachment',
      mimetype: resolveMimeType(attachment),
      size: bytes.length,
      content_id: attachment.contentId || null,
      disposition: attachment.disposition || null,
      related: Boolean(attachment.related),
    };
  });

  return {
    parsed,
    text: parsed.text || '',
    html: parsed.html || '',
    attachments,
  };
}
