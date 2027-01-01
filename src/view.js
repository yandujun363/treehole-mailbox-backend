import { extensionForAttachment } from './annex.js';
import { toBytes } from './canonical.js';
import { parseEmailInWorker } from './parser.js';

/**
 * The persisted view is everything the read API needs besides the raw .eml:
 * decoded text/HTML, headers and attachment metadata (with annex paths).
 */
export function readStoredView(row) {
  if (!row?.view_json) return null;
  try {
    const view = JSON.parse(row.view_json);
    if (!view || typeof view !== 'object') return null;
    return {
      text: typeof view.text === 'string' ? view.text : '',
      html: typeof view.html === 'string' ? view.html : '',
      headers: Array.isArray(view.headers) ? view.headers : [],
      headerLines: Array.isArray(view.headerLines) ? view.headerLines : [],
      attachments: Array.isArray(view.attachments) ? view.attachments : [],
    };
  } catch {
    return null;
  }
}

/**
 * Turn a parsed message into a view plus annex file entries, and write the
 * annex files. Content bytes are stripped from the returned entries.
 */
export async function materializeView(row, parsed, { storage }) {
  const attachments = [];
  const annexEntries = [];
  const seenPaths = new Set();

  for (const attachment of parsed.attachments || []) {
    const extension = extensionForAttachment(attachment);
    const path = storage.annexPathFor(
      row.mailbox_id,
      row.category,
      row.received_at,
      attachment.id,
      extension,
    );
    attachments.push({
      id: attachment.id,
      filename: attachment.filename || 'attachment',
      mimetype: attachment.mimetype || 'application/octet-stream',
      size: attachment.size ?? 0,
      content_id: attachment.content_id ?? null,
      disposition: attachment.disposition ?? null,
      related: Boolean(attachment.related),
      path,
    });
    if (!seenPaths.has(path)) {
      seenPaths.add(path);
      annexEntries.push({
        path,
        contentHash: attachment.id,
        size: attachment.size ?? 0,
        mimetype: attachment.mimetype || 'application/octet-stream',
        content: attachment.content,
      });
    }
  }

  for (const entry of annexEntries) {
    await storage.writeRelative(entry.path, toBytes(entry.content));
  }

  return {
    view: {
      text: parsed.text || '',
      html: parsed.html || '',
      headers: parsed.headers || [],
      headerLines: parsed.headerLines || [],
      attachments,
    },
    annexEntries: annexEntries.map(({ content, ...entry }) => entry),
  };
}

/**
 * Return a persisted view. Older rows (pre-annex) are parsed once and
 * backfilled with annex files and a stored view.
 */
export async function ensureStoredView(row, { config, store, storage }) {
  const stored = readStoredView(row);
  if (stored) return stored;

  const raw = await storage.readRelative(row.storage_path);
  const parsed = await parseEmailInWorker('view', raw, {
    timeoutMs: config.parseTimeoutMs,
  });
  const { view, annexEntries } = await materializeView(row, parsed, {
    storage,
  });
  store.saveView(row.id, row.mailbox_id, JSON.stringify(view), annexEntries);
  return view;
}
