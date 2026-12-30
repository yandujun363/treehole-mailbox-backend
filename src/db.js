import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS categories (
  name TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  mailbox_id TEXT NOT NULL,
  category TEXT,
  requested_category TEXT,
  content_hash TEXT,
  raw_hash TEXT NOT NULL UNIQUE,
  message_id TEXT,
  from_addr TEXT,
  from_name TEXT,
  to_addr TEXT,
  subject TEXT,
  date_header TEXT,
  sent_at INTEGER,
  received_at INTEGER NOT NULL,
  storage_path TEXT,
  size_bytes INTEGER,
  snippet TEXT,
  has_attachments INTEGER NOT NULL DEFAULT 0,
  attachment_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  read INTEGER NOT NULL DEFAULT 0,
  starred INTEGER NOT NULL DEFAULT 0,
  archived_at INTEGER,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_content_category
  ON messages(content_hash, category) WHERE status = 'indexed';

CREATE INDEX IF NOT EXISTS idx_messages_mailbox_category_time
  ON messages(mailbox_id, category, received_at DESC);

CREATE INDEX IF NOT EXISTS idx_messages_mailbox_time
  ON messages(mailbox_id, received_at DESC);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

function escapeLike(value) {
  return String(value).replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function buildListFilter({ mailboxId, category, search, archivedOnly }) {
  const where = ["mailbox_id = ?", "status = 'indexed'"];
  const params = [mailboxId];

  where.push(archivedOnly ? 'archived_at IS NOT NULL' : 'archived_at IS NULL');
  if (category && category !== 'inbox' && category !== 'all') {
    where.push('category = ?');
    params.push(category);
  }
  if (search) {
    const like = `%${escapeLike(search)}%`;
    where.push(
      "(subject LIKE ? ESCAPE '\\' OR from_addr LIKE ? ESCAPE '\\' OR from_name LIKE ? ESCAPE '\\' OR snippet LIKE ? ESCAPE '\\')",
    );
    params.push(like, like, like, like);
  }
  return { where: where.join(' AND '), params };
}

function migrateArchiveColumn(db) {
  const columns = db
    .prepare('PRAGMA table_info(messages)')
    .all()
    .map((column) => column.name);
  if (!columns.includes('archived_at')) {
    db.exec('ALTER TABLE messages ADD COLUMN archived_at INTEGER');
    if (columns.includes('deleted_at')) {
      db.exec(
        'UPDATE messages SET archived_at = deleted_at WHERE deleted_at IS NOT NULL',
      );
    }
  }
}

export function openDatabase(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec(SCHEMA);
  migrateArchiveColumn(db);
  return db;
}

export class Store {
  constructor(db) {
    this.db = db;
  }

  seedCategories(names) {
    const stmt = this.db.prepare(
      'INSERT OR IGNORE INTO categories(name, created_at) VALUES (?, ?)',
    );
    const now = Date.now();
    for (const name of names) stmt.run(name, now);
  }

  listCategories() {
    return this.db
      .prepare(
        "SELECT name, created_at FROM categories ORDER BY CASE WHEN name = 'uncategorized' THEN 1 ELSE 0 END, name",
      )
      .all();
  }

  categoryExists(name) {
    return Boolean(
      this.db.prepare('SELECT 1 AS ok FROM categories WHERE name = ?').get(name),
    );
  }

  addCategory(name, now = Date.now()) {
    const result = this.db
      .prepare('INSERT OR IGNORE INTO categories(name, created_at) VALUES (?, ?)')
      .run(name, now);
    return result.changes > 0;
  }

  removeCategory(name) {
    const result = this.db
      .prepare('DELETE FROM categories WHERE name = ?')
      .run(name);
    return result.changes > 0;
  }

  countByCategory(category) {
    return Number(
      this.db
        .prepare(
          "SELECT COUNT(*) AS n FROM messages WHERE category = ? AND status = 'indexed' AND archived_at IS NULL",
        )
        .get(category).n,
    );
  }

  insertPending({ id, mailboxId, category, requestedCategory, rawHash, receivedAt }) {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO messages
          (id, mailbox_id, category, requested_category, raw_hash, received_at, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      )
      .run(
        id,
        mailboxId,
        category ?? null,
        requestedCategory ?? null,
        rawHash,
        receivedAt,
        now,
        now,
      );
  }

  findByRawHash(rawHash) {
    return (
      this.db.prepare('SELECT * FROM messages WHERE raw_hash = ?').get(rawHash) ??
      null
    );
  }

  findById(id) {
    return (
      this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id) ?? null
    );
  }

  listPending() {
    return this.db
      .prepare("SELECT * FROM messages WHERE status = 'pending' ORDER BY received_at ASC")
      .all();
  }

  findIndexedByContentHashAndCategory(contentHash, category) {
    return (
      this.db
        .prepare(
          "SELECT * FROM messages WHERE content_hash = ? AND category = ? AND status = 'indexed' LIMIT 1",
        )
        .get(contentHash, category) ?? null
    );
  }

  markIndexed(id, data) {
    this.db
      .prepare(
        `UPDATE messages SET
           content_hash = ?, message_id = ?, from_addr = ?, from_name = ?, to_addr = ?,
           subject = ?, date_header = ?, sent_at = ?, storage_path = ?, size_bytes = ?,
           snippet = ?, has_attachments = ?, attachment_count = ?, status = 'indexed',
           error = NULL, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        data.contentHash,
        data.messageId ?? null,
        data.fromAddr ?? null,
        data.fromName ?? null,
        data.toAddr ?? null,
        data.subject ?? null,
        data.dateHeader ?? null,
        data.sentAt ?? null,
        data.storagePath,
        data.sizeBytes ?? null,
        data.snippet ?? null,
        data.hasAttachments ? 1 : 0,
        data.attachmentCount ?? 0,
        Date.now(),
        id,
      );
  }

  markDuplicate(id, reason = 'duplicate content in the same category') {
    this.db
      .prepare(
        "UPDATE messages SET status = 'duplicate', error = ?, updated_at = ? WHERE id = ?",
      )
      .run(reason, Date.now(), id);
  }

  markFailed(id, reason) {
    this.db
      .prepare(
        "UPDATE messages SET status = 'failed', error = ?, updated_at = ? WHERE id = ?",
      )
      .run(String(reason ?? 'unknown error').slice(0, 500), Date.now(), id);
  }

  listMessages({ mailboxId, category, search, archivedOnly = false, limit = 25, offset = 0 }) {
    const { where, params } = buildListFilter({
      mailboxId,
      category,
      search,
      archivedOnly,
    });
    return this.db
      .prepare(
        `SELECT * FROM messages WHERE ${where} ORDER BY received_at DESC, id DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset);
  }

  countMessages({ mailboxId, category, search, archivedOnly = false }) {
    const { where, params } = buildListFilter({
      mailboxId,
      category,
      search,
      archivedOnly,
    });
    return Number(
      this.db
        .prepare(`SELECT COUNT(*) AS n FROM messages WHERE ${where}`)
        .get(...params).n,
    );
  }

  folderCounts(mailboxId) {
    return this.db
      .prepare(
        `SELECT category,
                COUNT(*) AS total,
                SUM(CASE WHEN read = 0 THEN 1 ELSE 0 END) AS unread
           FROM messages
          WHERE mailbox_id = ? AND status = 'indexed' AND archived_at IS NULL
          GROUP BY category`,
      )
      .all(mailboxId);
  }

  updateFlags(id, { read, starred }) {
    const sets = [];
    const params = [];
    if (typeof read === 'boolean') {
      sets.push('read = ?');
      params.push(read ? 1 : 0);
    }
    if (typeof starred === 'boolean') {
      sets.push('starred = ?');
      params.push(starred ? 1 : 0);
    }
    if (sets.length === 0) return false;
    sets.push('updated_at = ?');
    params.push(Date.now(), id);
    this.db
      .prepare(`UPDATE messages SET ${sets.join(', ')} WHERE id = ?`)
      .run(...params);
    return true;
  }

  archive(id) {
    const now = Date.now();
    return (
      this.db
        .prepare(
          'UPDATE messages SET archived_at = ?, updated_at = ? WHERE id = ? AND archived_at IS NULL',
        )
        .run(now, now, id).changes > 0
    );
  }

  unarchive(id) {
    return (
      this.db
        .prepare(
          'UPDATE messages SET archived_at = NULL, updated_at = ? WHERE id = ? AND archived_at IS NOT NULL',
        )
        .run(Date.now(), id).changes > 0
    );
  }

  deleteMessage(id) {
    return (
      this.db.prepare('DELETE FROM messages WHERE id = ?').run(id).changes > 0
    );
  }

  getMeta(key) {
    const row = this.db
      .prepare('SELECT value FROM meta WHERE key = ?')
      .get(key);
    return row ? row.value : null;
  }

  setMeta(key, value) {
    this.db
      .prepare(
        'INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      )
      .run(key, value);
  }
}
