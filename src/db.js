import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { mailboxHash } from './hash.js';

const MESSAGE_COLUMNS = [
  'id',
  'mailbox_id',
  'category',
  'requested_category',
  'content_hash',
  'raw_hash',
  'message_id',
  'from_addr',
  'from_name',
  'to_addr',
  'subject',
  'date_header',
  'sent_at',
  'received_at',
  'storage_path',
  'size_bytes',
  'snippet',
  'has_attachments',
  'attachment_count',
  'status',
  'read',
  'starred',
  'archived_at',
  'error',
  'view_json',
  'created_at',
  'updated_at',
];

function messagesTableSql(name = 'messages') {
  return `CREATE TABLE IF NOT EXISTS ${name} (
    id TEXT PRIMARY KEY,
    mailbox_id TEXT NOT NULL,
    category TEXT,
    requested_category TEXT,
    content_hash TEXT,
    raw_hash TEXT NOT NULL,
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
    view_json TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (mailbox_id, raw_hash)
  )`;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS categories (
  mailbox_id TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (mailbox_id, name)
);

${messagesTableSql('messages')};

CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_content_category
  ON messages(mailbox_id, content_hash, category) WHERE status = 'indexed';

CREATE INDEX IF NOT EXISTS idx_messages_mailbox_category_time
  ON messages(mailbox_id, category, received_at DESC);

CREATE INDEX IF NOT EXISTS idx_messages_mailbox_time
  ON messages(mailbox_id, received_at DESC);

CREATE TABLE IF NOT EXISTS annex (
  mailbox_id TEXT NOT NULL,
  path TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  mimetype TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (mailbox_id, path)
);

CREATE TABLE IF NOT EXISTS message_annex (
  message_id TEXT NOT NULL,
  mailbox_id TEXT NOT NULL,
  path TEXT NOT NULL,
  PRIMARY KEY (message_id, path)
);

CREATE INDEX IF NOT EXISTS idx_message_annex_mailbox_path
  ON message_annex(mailbox_id, path);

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

function tableExists(db, name) {
  return Boolean(
    db
      .prepare(
        "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?",
      )
      .get(name),
  );
}

function getColumns(db, table) {
  return db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .map((column) => column.name);
}

/**
 * Upgrade the original single-mailbox schema (version 1) to the
 * multi-mailbox schema (version 2).
 *
 * The old `messages.raw_hash` was globally UNIQUE, which has to be replaced by
 * a per-mailbox unique constraint. SQLite cannot drop an inline UNIQUE
 * constraint, so the table is rebuilt once.
 */
function migrateToMultiMailbox(db, defaultMailboxEmail) {
  if (!tableExists(db, 'messages')) return;
  const version = Number(
    db.prepare('PRAGMA user_version').get()?.user_version ?? 0,
  );
  if (version >= 2) return;

  const oldMessageColumns = getColumns(db, 'messages');
  const hasCategories = tableExists(db, 'categories');
  const oldCategoryColumns = hasCategories ? getColumns(db, 'categories') : [];

  db.exec('PRAGMA foreign_keys = OFF');
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(messagesTableSql('messages_new'));

    const selectExpressions = [];
    const params = [];
    for (const column of MESSAGE_COLUMNS) {
      if (column === 'mailbox_id' && !oldMessageColumns.includes(column)) {
        selectExpressions.push('?');
        params.push(defaultMailboxEmail || 'treehole@example.com');
      } else if (
        column === 'archived_at' &&
        !oldMessageColumns.includes('archived_at')
      ) {
        selectExpressions.push(
          oldMessageColumns.includes('deleted_at') ? '"deleted_at"' : 'NULL',
        );
      } else if (column === 'view_json' || !oldMessageColumns.includes(column)) {
        selectExpressions.push('NULL');
      } else {
        selectExpressions.push(`"${column}"`);
      }
    }

    db.prepare(
      `INSERT INTO messages_new (${MESSAGE_COLUMNS.join(', ')})
       SELECT ${selectExpressions.join(', ')} FROM messages`,
    ).run(...params);

    db.exec('DROP TABLE messages');
    db.exec('ALTER TABLE messages_new RENAME TO messages');

    if (hasCategories && !oldCategoryColumns.includes('mailbox_id')) {
      db.exec('ALTER TABLE categories RENAME TO categories_old');
      db.exec(`
        CREATE TABLE categories (
          mailbox_id TEXT NOT NULL,
          name TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (mailbox_id, name)
        )
      `);
      db.prepare(
        `INSERT INTO categories (mailbox_id, name, created_at)
         SELECT ?, name, created_at FROM categories_old`,
      ).run(defaultMailboxEmail || 'treehole@example.com');
      db.exec('DROP TABLE categories_old');
    }

    // Rewrite old `mail/...` paths to `<mailboxHash>/mail/...`.
    const mailboxIds = db
      .prepare('SELECT DISTINCT mailbox_id FROM messages WHERE mailbox_id IS NOT NULL')
      .all();
    const updatePath = db.prepare(
      `UPDATE messages
          SET storage_path = ? || '/' || storage_path
        WHERE mailbox_id = ? AND storage_path LIKE 'mail/%'`,
    );
    for (const row of mailboxIds) {
      updatePath.run(mailboxHash(row.mailbox_id), row.mailbox_id);
    }

    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function openDatabase(
  dbPath,
  { defaultMailboxEmail = 'treehole@example.com' } = {},
) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  migrateToMultiMailbox(db, defaultMailboxEmail);
  db.exec(SCHEMA);
  db.exec('PRAGMA user_version = 2');
  return db;
}

export class Store {
  constructor(db) {
    this.db = db;
  }

  seedCategories(mailboxId, names) {
    const stmt = this.db.prepare(
      'INSERT OR IGNORE INTO categories(mailbox_id, name, created_at) VALUES (?, ?, ?)',
    );
    const now = Date.now();
    for (const name of names) stmt.run(mailboxId, name, now);
  }

  listCategories(mailboxId) {
    return this.db
      .prepare(
        `SELECT name, created_at FROM categories
          WHERE mailbox_id = ?
          ORDER BY CASE WHEN name = 'uncategorized' THEN 1 ELSE 0 END, name`,
      )
      .all(mailboxId);
  }

  categoryExists(mailboxId, name) {
    return Boolean(
      this.db
        .prepare('SELECT 1 AS ok FROM categories WHERE mailbox_id = ? AND name = ?')
        .get(mailboxId, name),
    );
  }

  addCategory(mailboxId, name, now = Date.now()) {
    const result = this.db
      .prepare(
        'INSERT OR IGNORE INTO categories(mailbox_id, name, created_at) VALUES (?, ?, ?)',
      )
      .run(mailboxId, name, now);
    return result.changes > 0;
  }

  removeCategory(mailboxId, name) {
    const result = this.db
      .prepare('DELETE FROM categories WHERE mailbox_id = ? AND name = ?')
      .run(mailboxId, name);
    return result.changes > 0;
  }

  countByCategory(mailboxId, category) {
    return Number(
      this.db
        .prepare(
          `SELECT COUNT(*) AS n FROM messages
            WHERE mailbox_id = ? AND category = ?
              AND status = 'indexed' AND archived_at IS NULL`,
        )
        .get(mailboxId, category).n,
    );
  }

  insertPending({
    id,
    mailboxId,
    category,
    requestedCategory,
    rawHash,
    receivedAt,
  }) {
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

  findByRawHash(mailboxId, rawHash) {
    return (
      this.db
        .prepare('SELECT * FROM messages WHERE mailbox_id = ? AND raw_hash = ?')
        .get(mailboxId, rawHash) ?? null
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

  listIndexedWithoutView() {
    return this.db
      .prepare(
        "SELECT * FROM messages WHERE status = 'indexed' AND view_json IS NULL ORDER BY received_at ASC",
      )
      .all();
  }

  findIndexedByContentHashAndCategory(mailboxId, contentHash, category) {
    return (
      this.db
        .prepare(
          `SELECT * FROM messages
            WHERE mailbox_id = ? AND content_hash = ? AND category = ?
              AND status = 'indexed'
            LIMIT 1`,
        )
        .get(mailboxId, contentHash, category) ?? null
    );
  }

  markIndexed(id, data) {
    this.db
      .prepare(
        `UPDATE messages SET
           content_hash = ?, message_id = ?, from_addr = ?, from_name = ?, to_addr = ?,
           subject = ?, date_header = ?, sent_at = ?, storage_path = ?, size_bytes = ?,
           snippet = ?, has_attachments = ?, attachment_count = ?, status = 'indexed',
           error = NULL, view_json = ?, updated_at = ?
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
        data.viewJson ?? null,
        Date.now(),
        id,
      );
  }

  insertAnnexEntries(mailboxId, entries, now = Date.now()) {
    const insertAnnex = this.db.prepare(
      `INSERT INTO annex (mailbox_id, path, content_hash, size_bytes, mimetype, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(mailbox_id, path) DO UPDATE SET
         content_hash = excluded.content_hash,
         size_bytes = excluded.size_bytes,
         mimetype = excluded.mimetype`,
    );
    for (const entry of entries) {
      insertAnnex.run(
        mailboxId,
        entry.path,
        entry.contentHash,
        entry.size ?? 0,
        entry.mimetype ?? null,
        now,
      );
    }
  }

  /**
   * Mark a message indexed and record its annex references atomically.
   */
  markIndexedWithAnnex(id, mailboxId, data, annexEntries = []) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.markIndexed(id, data);
      const now = Date.now();
      this.insertAnnexEntries(mailboxId, annexEntries, now);
      const insertRef = this.db.prepare(
        `INSERT OR IGNORE INTO message_annex (message_id, mailbox_id, path)
         VALUES (?, ?, ?)`,
      );
      for (const entry of annexEntries) {
        insertRef.run(id, mailboxId, entry.path);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /**
   * Persist a lazily-built view for an older message and record annex refs.
   */
  saveView(id, mailboxId, viewJson, annexEntries = []) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          'UPDATE messages SET view_json = ?, updated_at = ? WHERE id = ?',
        )
        .run(viewJson, Date.now(), id);
      this.insertAnnexEntries(mailboxId, annexEntries);
      const insertRef = this.db.prepare(
        `INSERT OR IGNORE INTO message_annex (message_id, mailbox_id, path)
         VALUES (?, ?, ?)`,
      );
      for (const entry of annexEntries) {
        insertRef.run(id, mailboxId, entry.path);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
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

  listMessages({
    mailboxId,
    category,
    search,
    archivedOnly = false,
    limit = 25,
    offset = 0,
  }) {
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

  /**
   * Delete a message and drop annex files that no other message references.
   * Returns the message row and the relative paths that are now orphaned.
   */
  deleteMessageCascade(id) {
    const row = this.findById(id);
    if (!row) return null;
    const refs = this.db
      .prepare('SELECT path FROM message_annex WHERE message_id = ?')
      .all(id);

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare('DELETE FROM message_annex WHERE message_id = ?')
        .run(id);
      this.db.prepare('DELETE FROM messages WHERE id = ?').run(id);

      const orphanPaths = [];
      const countRefs = this.db.prepare(
        'SELECT COUNT(*) AS n FROM message_annex WHERE mailbox_id = ? AND path = ?',
      );
      const deleteAnnex = this.db.prepare(
        'DELETE FROM annex WHERE mailbox_id = ? AND path = ?',
      );
      for (const { path } of refs) {
        if (Number(countRefs.get(row.mailbox_id, path).n) === 0) {
          deleteAnnex.run(row.mailbox_id, path);
          orphanPaths.push(path);
        }
      }
      this.db.exec('COMMIT');
      return { row, orphanPaths };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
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
