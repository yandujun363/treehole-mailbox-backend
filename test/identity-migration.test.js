import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { openDatabase, Store } from '../src/db.js';
import { mailboxHash } from '../src/hash.js';
import { migrateMailboxIdentities } from '../src/identity-migration.js';
import { makeRoot, silentLogger } from './helpers.js';

test('legacy mailbox ids are migrated to email identities', (t) => {
  const root = makeRoot(t, 'identity-');
  const config = loadConfig({
    TREEHOLE_DATA_DIR: root,
    TREEHOLE_MAILBOX_EMAIL: 'treehole@example.com',
  });
  const oldId = 'treehole';
  const email = 'treehole@example.com';
  const oldHash = mailboxHash(oldId);
  const newHash = mailboxHash(email);
  const rawHash = 'a'.repeat(64);
  const contentHash = 'b'.repeat(64);
  const attachmentHash = 'c'.repeat(64);
  const oldMailRel = `${oldHash}/mail/tech/2026/12/${contentHash}.eml`;
  const oldAnnexRel = `${oldHash}/annex/tech/2026/12/${attachmentHash}.png`;

  fs.mkdirSync(path.dirname(path.join(root, oldMailRel)), { recursive: true });
  fs.mkdirSync(path.dirname(path.join(root, oldAnnexRel)), { recursive: true });
  fs.writeFileSync(path.join(root, oldMailRel), 'raw');
  fs.writeFileSync(path.join(root, oldAnnexRel), 'image');

  const db = openDatabase(config.dbPath, { defaultMailboxEmail: email });
  t.after(() => db.close());
  const store = new Store(db);
  store.seedCategories(oldId, ['tech']);
  store.setMeta(`mailbox:${oldId}:settings`, '{"fromName":"Treehole"}');
  store.insertPending({
    id: 'legacy-message',
    mailboxId: oldId,
    category: 'tech',
    requestedCategory: 'tech',
    rawHash,
    receivedAt: Date.UTC(2026, 11, 30),
  });
  store.markIndexedWithAnnex(
    'legacy-message',
    oldId,
    {
      contentHash,
      storagePath: oldMailRel,
      viewJson: JSON.stringify({
        text: 'body',
        html: '',
        headers: [],
        headerLines: [],
        attachments: [{ id: attachmentHash, path: oldAnnexRel }],
      }),
    },
    [
      {
        path: oldAnnexRel,
        contentHash: attachmentHash,
        size: 5,
        mimetype: 'image/png',
      },
    ],
  );

  migrateMailboxIdentities({
    db,
    dataDir: root,
    mappings: [{ from: oldId, to: email }],
    logger: silentLogger,
  });

  assert.equal(fs.existsSync(path.join(root, oldHash)), false);
  assert.equal(fs.existsSync(path.join(root, newHash)), true);
  assert.equal(
    fs.readFileSync(path.join(root, newHash, 'mail/tech/2026/12', `${contentHash}.eml`), 'utf8'),
    'raw',
  );
  assert.equal(
    fs.readFileSync(path.join(root, newHash, 'annex/tech/2026/12', `${attachmentHash}.png`), 'utf8'),
    'image',
  );

  const row = store.findById('legacy-message');
  assert.equal(row.mailbox_id, email);
  assert.equal(row.storage_path, `${newHash}/mail/tech/2026/12/${contentHash}.eml`);
  assert.match(row.view_json, new RegExp(newHash));
  assert.doesNotMatch(row.view_json, new RegExp(oldHash));
  assert.equal(store.findByRawHash(email, rawHash).id, 'legacy-message');
  assert.ok(store.listCategories(email).some((category) => category.name === 'tech'));
  assert.equal(
    store.getMeta(`mailbox:${email}:settings`),
    '{"fromName":"Treehole"}',
  );

  const annex = db.prepare('SELECT mailbox_id, path FROM annex').all();
  assert.equal(annex.length, 1);
  assert.equal(annex[0].mailbox_id, email);
  assert.ok(annex[0].path.startsWith(`${newHash}/annex/`));
  const refs = db.prepare('SELECT mailbox_id, path FROM message_annex').all();
  assert.equal(refs.length, 1);
  assert.equal(refs[0].mailbox_id, email);
  assert.ok(refs[0].path.startsWith(`${newHash}/annex/`));
});
