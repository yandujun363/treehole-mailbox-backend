import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadConfig, ensureDataDirs } from '../src/config.js';
import { mailboxHash } from '../src/hash.js';
import { openDatabase, Store } from '../src/db.js';
import { migrateLegacyDataLayout } from '../src/data-layout.js';
import { createStorage } from '../src/storage.js';
import { ensureStoredView } from '../src/view.js';
import { makeRoot, rawAttachmentMessage, silentLogger } from './helpers.js';

const OLD_SCHEMA = `
CREATE TABLE categories (
  name TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
);
CREATE TABLE messages (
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
CREATE UNIQUE INDEX idx_messages_content_category
  ON messages(content_hash, category) WHERE status = 'indexed';
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

test('legacy single-mailbox data dir and database are migrated', async (t) => {
  const root = makeRoot(t, 'migration-');
  fs.mkdirSync(path.join(root, 'mail', 'tech', '2026', '12'), { recursive: true });
  const contentHash = 'd'.repeat(64);
  const rawHash = 'e'.repeat(64);
  const oldRel = `mail/tech/2026/12/${contentHash}.eml`;
  const legacyRaw = rawAttachmentMessage({
    subject: 'Legacy',
    body: 'legacy raw email',
    messageId: 'legacy',
  });
  fs.writeFileSync(path.join(root, oldRel), legacyRaw);

  const oldDb = new DatabaseSync(path.join(root, 'index.db'));
  oldDb.exec(OLD_SCHEMA);
  oldDb
    .prepare('INSERT INTO categories(name, created_at) VALUES (?, ?)')
    .run('tech', 1);
  oldDb
    .prepare(
      `INSERT INTO messages
        (id, mailbox_id, category, content_hash, raw_hash, received_at, storage_path,
         status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'indexed', ?, ?)`,
    )
    .run(
      'legacy-id',
      'treehole@example.com',
      'tech',
      contentHash,
      rawHash,
      1000,
      oldRel,
      1,
      1,
    );
  oldDb.close();

  const config = loadConfig({ TREEHOLE_DATA_DIR: root });
  ensureDataDirs(config);
  const db = openDatabase(config.dbPath, {
    defaultMailboxEmail: config.mailboxes[0].email,
  });
  t.after(() => db.close());

  const version = db.prepare('PRAGMA user_version').get().user_version;
  assert.equal(version, 2);

  const store = new Store(db);
  store.seedCategories('treehole@example.com', config.categories);
  const categories = store
    .listCategories('treehole@example.com')
    .map((row) => row.name);
  assert.ok(categories.includes('tech'));
  assert.ok(categories.includes('uncategorized'));

  const migrated = store.findById('legacy-id');
  const hash = mailboxHash('treehole@example.com');
  assert.equal(migrated.storage_path, `${hash}/${oldRel}`);
  assert.equal(migrated.view_json, null);

  // Same raw bytes may now be accepted by another mailbox.
  store.insertPending({
    id: 'second-mailbox-id',
    mailboxId: 'another@example.com',
    category: 'tech',
    requestedCategory: 'tech',
    rawHash,
    receivedAt: 2000,
  });
  assert.equal(
    store.findByRawHash('another@example.com', rawHash).id,
    'second-mailbox-id',
  );

  const result = migrateLegacyDataLayout({ config, logger: silentLogger });
  assert.equal(result.migrated, true);
  assert.equal(result.mailboxEmail, 'treehole@example.com');
  assert.equal(fs.existsSync(path.join(root, 'mail')), false);
  assert.equal(
    fs.existsSync(path.join(root, hash, 'mail', 'tech', '2026', '12', `${contentHash}.eml`)),
    true,
  );
  assert.equal(
    fs.readFileSync(path.join(root, migrated.storage_path), 'utf8'),
    legacyRaw,
  );

  // A legacy row without view_json is backfilled on first read: parse once,
  // write annex files and persist the view.
  const storage = createStorage(config);
  storage.ensure(['treehole@example.com']);
  const view = await ensureStoredView(store.findById('legacy-id'), {
    config,
    store,
    storage,
  });
  assert.equal(view.attachments.length, 1);
  const backfilled = store.findById('legacy-id');
  assert.ok(backfilled.view_json);
  const storedView = JSON.parse(backfilled.view_json);
  const annexPath = storedView.attachments[0].path;
  assert.ok(annexPath.startsWith(`${hash}/annex/tech/`));
  assert.equal(fs.existsSync(path.join(root, annexPath)), true);
  assert.equal((await storage.readRelative(annexPath)).toString('utf8'), 'hello');
});
