import fs from 'node:fs';
import path from 'node:path';
import { mailboxHash } from './hash.js';

const DEFAULT_CATEGORIES = 'life,tech,uncategorized';
const MAILBOX_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function parseCategories(value) {
  const names = new Set();
  const parts = Array.isArray(value) ? value : String(value ?? '').split(',');
  for (const part of parts) {
    const name = String(part).trim().toLowerCase();
    if (name) names.add(name);
  }
  names.add('uncategorized');
  return [...names];
}

function nonNegativeNumber(value, fallback, min = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= min ? parsed : fallback;
}

function parseMode(value, fallback) {
  if (value == null || String(value).trim() === '') return fallback;
  const text = String(value).trim();
  let parsed;
  if (/^0o[0-7]+$/i.test(text)) {
    parsed = Number.parseInt(text.slice(2), 8);
  } else if (/^[0-7]+$/.test(text)) {
    parsed = Number.parseInt(text, 8);
  } else {
    parsed = Number(text);
  }
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= 0o777
    ? parsed
    : fallback;
}

function normalizeMailbox(entry, fallbackCategories) {
  if (!entry || typeof entry !== 'object') {
    throw new Error('mailbox configuration entries must be objects');
  }
  const id = String(entry.id ?? '').trim();
  if (!MAILBOX_ID_RE.test(id)) {
    throw new Error(
      `invalid mailbox id: ${JSON.stringify(id)} (expected ${MAILBOX_ID_RE})`,
    );
  }

  const email = String(entry.email ?? '').trim();
  if (!email) throw new Error(`mailbox ${id} is missing an email address`);
  const domain =
    String(entry.domain ?? '').trim() ||
    email.split('@')[1] ||
    'example.com';
  const name = String(entry.name ?? '').trim() || email.split('@')[0] || id;
  const categories = parseCategories(entry.categories ?? fallbackCategories);

  return {
    id,
    email,
    name,
    domain,
    categories,
    hash: mailboxHash(id),
  };
}

function readMailboxJson(env) {
  const inline = env.TREEHOLE_MAILBOXES;
  if (typeof inline === 'string' && inline.trim()) {
    return JSON.parse(inline);
  }
  const file = env.TREEHOLE_MAILBOXES_FILE;
  if (typeof file === 'string' && file.trim()) {
    return JSON.parse(fs.readFileSync(path.resolve(file.trim()), 'utf8'));
  }
  return null;
}

function normalizeUrlPrefix(value) {
  let prefix = String(value ?? '').trim();
  if (!prefix) prefix = '/files';
  if (prefix.length > 1) prefix = prefix.replace(/\/+$/, '');
  if (!prefix.startsWith('/') && !/^https?:\/\//i.test(prefix)) {
    throw new Error(
      'TREEHOLE_ANNEX_URL_PREFIX must be an absolute http(s) URL or start with /',
    );
  }
  return prefix;
}

/**
 * @param {NodeJS.ProcessEnv} env
 */
export function loadConfig(env = process.env) {
  const dataDir = path.resolve(env.TREEHOLE_DATA_DIR || './data');
  const dbPath = env.TREEHOLE_DB_PATH
    ? path.resolve(env.TREEHOLE_DB_PATH)
    : path.join(dataDir, 'index.db');

  const fallbackCategories = parseCategories(
    env.TREEHOLE_CATEGORIES ?? DEFAULT_CATEGORIES,
  );

  const configured = readMailboxJson(env);
  let mailboxes;
  if (configured == null) {
    // Backwards-compatible single-mailbox configuration.
    mailboxes = [
      normalizeMailbox(
        {
          id: env.TREEHOLE_MAILBOX_ID || 'treehole',
          email: env.TREEHOLE_MAILBOX_EMAIL || 'treehole@example.com',
          name: env.TREEHOLE_MAILBOX_NAME || '树洞收件箱',
          domain: env.TREEHOLE_DOMAIN || undefined,
          categories: fallbackCategories,
        },
        fallbackCategories,
      ),
    ];
  } else {
    const list = Array.isArray(configured) ? configured : configured?.mailboxes;
    if (!Array.isArray(list) || list.length === 0) {
      throw new Error(
        'TREEHOLE_MAILBOXES must be a non-empty array (or { "mailboxes": [...] })',
      );
    }
    mailboxes = list.map((entry) =>
      normalizeMailbox(entry, fallbackCategories),
    );
  }

  const seen = new Set();
  for (const mailbox of mailboxes) {
    if (seen.has(mailbox.id)) {
      throw new Error(`duplicate mailbox id: ${mailbox.id}`);
    }
    seen.add(mailbox.id);
  }
  const mailboxById = new Map(mailboxes.map((mailbox) => [mailbox.id, mailbox]));

  const envMailboxId = String(env.TREEHOLE_MAILBOX_ID ?? '').trim();
  const defaultMailboxId =
    envMailboxId && mailboxById.has(envMailboxId)
      ? envMailboxId
      : mailboxes.length === 1
        ? mailboxes[0].id
        : null;
  const primary =
    (defaultMailboxId && mailboxById.get(defaultMailboxId)) || mailboxes[0];

  const annexUrlPrefix = normalizeUrlPrefix(env.TREEHOLE_ANNEX_URL_PREFIX);

  return {
    host: env.HOST || '127.0.0.1',
    port: Number(env.PORT || 8787),
    dataDir,
    dbPath,
    mailboxes,
    mailboxById,
    defaultMailboxId,
    // Convenience aliases for the default (or first) mailbox. Prefer
    // `mailboxById` in new code.
    mailboxId: primary.id,
    mailboxName: primary.name,
    mailboxEmail: primary.email,
    domain: primary.domain,
    categories: primary.categories,
    annexUrlPrefix,
    filesServePrefix: annexUrlPrefix.startsWith('/')
      ? annexUrlPrefix
      : null,
    // Directory/file modes used for storage created by this process. The
    // defaults keep data group-readable (e.g. for an nginx user in the same
    // group) without making it world-readable.
    storageDirMode: parseMode(env.TREEHOLE_STORAGE_DIR_MODE, 0o750),
    storageFileMode: parseMode(env.TREEHOLE_STORAGE_FILE_MODE, 0o640),
    // Hard transport limit: larger POST bodies are rejected with 413.
    maxRawBytes: nonNegativeNumber(
      env.TREEHOLE_MAX_RAW_BYTES,
      25 * 1024 * 1024,
      1,
    ),
    // Parsed-message limits. Exceeding any of these strips all attachments
    // and keeps only the text/HTML body.
    maxMailBytes: nonNegativeNumber(
      env.TREEHOLE_MAX_MAIL_BYTES,
      10 * 1024 * 1024,
      0,
    ),
    maxAttachments: nonNegativeNumber(
      env.TREEHOLE_MAX_ATTACHMENTS,
      10,
      0,
    ),
    maxAttachmentBytes: nonNegativeNumber(
      env.TREEHOLE_MAX_ATTACHMENT_BYTES,
      5 * 1024 * 1024,
      0,
    ),
    parseTimeoutMs: nonNegativeNumber(
      env.TREEHOLE_PARSE_TIMEOUT_MS,
      10_000,
      1,
    ),
    ingestToken: (env.TREEHOLE_INGEST_TOKEN || '').trim(),
    readToken: (env.TREEHOLE_READ_TOKEN || '').trim(),
    corsOrigin: env.TREEHOLE_CORS_ORIGIN || '*',
  };
}

export function ensureDataDirs(config) {
  fs.mkdirSync(config.dataDir, { recursive: true });
  for (const mailbox of config.mailboxes) {
    for (const dir of ['mail', 'annex', 'tmp']) {
      fs.mkdirSync(path.join(config.dataDir, mailbox.hash, dir), {
        recursive: true,
      });
    }
  }
}
