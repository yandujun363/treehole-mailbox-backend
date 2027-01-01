import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, ensureDataDirs } from '../src/config.js';
import { mailboxHash } from '../src/hash.js';
import { makeRoot } from './helpers.js';

const MAILBOXES = JSON.stringify([
  { id: 'alpha', email: 'alpha@example.com', name: 'Alpha', categories: ['tech'] },
  { id: 'beta', email: 'beta@example.com', name: 'Beta', categories: ['life'] },
]);

test('multiple mailboxes are parsed from JSON and hashed independently', (t) => {
  const root = makeRoot(t, 'config-');
  const config = loadConfig({
    TREEHOLE_DATA_DIR: root,
    TREEHOLE_MAILBOXES: MAILBOXES,
  });
  assert.deepEqual(
    config.mailboxes.map((mailbox) => mailbox.id),
    ['alpha', 'beta'],
  );
  assert.equal(config.mailboxes[0].hash, mailboxHash('alpha'));
  assert.equal(config.mailboxes[1].hash, mailboxHash('beta'));
  assert.equal(config.defaultMailboxId, null);
  assert.equal(config.annexUrlPrefix, '/files');
  assert.deepEqual(config.mailboxes[0].categories, ['tech', 'uncategorized']);
  assert.deepEqual(config.mailboxes[1].categories, ['life', 'uncategorized']);

  ensureDataDirs(config);
  for (const mailbox of config.mailboxes) {
    for (const dir of ['mail', 'annex', 'tmp']) {
      assert.equal(
        fs.existsSync(path.join(root, mailbox.hash, dir)),
        true,
        `${mailbox.id}/${dir}`,
      );
    }
  }
});

test('explicit default mailbox and annex URL prefix are honored', (t) => {
  const config = loadConfig({
    TREEHOLE_DATA_DIR: makeRoot(t, 'config-prefix-'),
    TREEHOLE_MAILBOXES: MAILBOXES,
    TREEHOLE_MAILBOX_ID: 'beta',
    TREEHOLE_ANNEX_URL_PREFIX: '/static/mail/',
  });
  assert.equal(config.defaultMailboxId, 'beta');
  assert.equal(config.mailboxId, 'beta');
  assert.equal(config.annexUrlPrefix, '/static/mail');
});

test('duplicate mailbox ids are rejected', () => {
  assert.throws(
    () =>
      loadConfig({
        TREEHOLE_MAILBOXES: JSON.stringify([
          { id: 'same', email: 'a@example.com' },
          { id: 'same', email: 'b@example.com' },
        ]),
      }),
    /duplicate mailbox id/,
  );
});

test('storage permission modes are parsed from env', (t) => {
  const config = loadConfig({
    TREEHOLE_DATA_DIR: makeRoot(t, 'config-modes-'),
    TREEHOLE_STORAGE_DIR_MODE: '0755',
    TREEHOLE_STORAGE_FILE_MODE: '0644',
  });
  assert.equal(config.storageDirMode, 0o755);
  assert.equal(config.storageFileMode, 0o644);
});
