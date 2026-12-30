import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_CATEGORIES = 'life,tech,uncategorized';

function parseCategories(value) {
  const names = new Set();
  for (const part of String(value ?? '').split(',')) {
    const name = part.trim().toLowerCase();
    if (name) names.add(name);
  }
  names.add('uncategorized');
  return [...names];
}

function nonNegativeNumber(value, fallback, min = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= min ? parsed : fallback;
}

/**
 * @param {NodeJS.ProcessEnv} env
 */
export function loadConfig(env = process.env) {
  const dataDir = path.resolve(env.TREEHOLE_DATA_DIR || './data');
  const dbPath = env.TREEHOLE_DB_PATH
    ? path.resolve(env.TREEHOLE_DB_PATH)
    : path.join(dataDir, 'index.db');
  const mailboxId = (env.TREEHOLE_MAILBOX_ID || 'treehole').trim();
  const mailboxEmail = (env.TREEHOLE_MAILBOX_EMAIL || 'treehole@example.com').trim();
  const domain = (env.TREEHOLE_DOMAIN || mailboxEmail.split('@')[1] || 'example.com').trim();

  return {
    host: env.HOST || '127.0.0.1',
    port: Number(env.PORT || 8787),
    dataDir,
    dbPath,
    mailboxId,
    mailboxName: env.TREEHOLE_MAILBOX_NAME || '树洞收件箱',
    mailboxEmail,
    domain,
    categories: parseCategories(env.TREEHOLE_CATEGORIES ?? DEFAULT_CATEGORIES),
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
    viewCacheEntries: nonNegativeNumber(
      env.TREEHOLE_VIEW_CACHE_ENTRIES,
      32,
      0,
    ),
    viewCacheBytes: nonNegativeNumber(
      env.TREEHOLE_VIEW_CACHE_BYTES,
      64 * 1024 * 1024,
      0,
    ),
    ingestToken: (env.TREEHOLE_INGEST_TOKEN || '').trim(),
    readToken: (env.TREEHOLE_READ_TOKEN || '').trim(),
    corsOrigin: env.TREEHOLE_CORS_ORIGIN || '*',
  };
}

export function ensureDataDirs(config) {
  fs.mkdirSync(config.dataDir, { recursive: true });
  fs.mkdirSync(path.join(config.dataDir, 'mail'), { recursive: true });
  fs.mkdirSync(path.join(config.dataDir, 'tmp'), { recursive: true });
}
