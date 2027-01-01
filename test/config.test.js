import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, ensureDataDirs } from '../src/config.js';
import { mailboxHash } from '../src/hash.js';
import { makeRoot } from './helpers.js';

const MAILBOXES = JSON.stringify([
  { email: 'alpha@example.com', name: 'Alpha', categories: ['tech'] },
  { email: 'beta@example.com', name: 'Beta', categories: ['life'] },
]);

test('multiple mailboxes are identified by email and hashed independently', (t) => {
  const root = makeRoot(t, 'config-');
  const config = loadConfig({
    TREEHOLE_DATA_DIR: root,
    TREEHOLE_MAILBOXES: MAILBOXES,
  });
  assert.deepEqual(
    config.mailboxes.map((mailbox) => mailbox.email),
    ['alpha@example.com', 'beta@example.com'],
  );
  assert.equal(config.mailboxes[0].hash, mailboxHash('alpha@example.com'));
  assert.equal(config.mailboxes[1].hash, mailboxHash('beta@example.com'));
  assert.equal('id' in config.mailboxes[0], false);
  assert.equal(config.annexUrlPrefix, '/files');
  assert.deepEqual(config.mailboxes[0].categories, ['tech', 'uncategorized']);
  assert.deepEqual(config.mailboxes[1].categories, ['life', 'uncategorized']);
  assert.equal(config.findMailbox('BETA@example.com').email, 'beta@example.com');

  ensureDataDirs(config);
  for (const mailbox of config.mailboxes) {
    for (const dir of ['mail', 'annex', 'tmp']) {
      assert.equal(
        fs.existsSync(path.join(root, mailbox.hash, dir)),
        true,
        `${mailbox.email}/${dir}`,
      );
    }
  }
});

test('single mailbox env uses email identity and annex URL prefix is normalized', (t) => {
  const config = loadConfig({
    TREEHOLE_DATA_DIR: makeRoot(t, 'config-prefix-'),
    TREEHOLE_MAILBOX_EMAIL: 'Solo@Example.com',
    TREEHOLE_ANNEX_URL_PREFIX: '/static/mail/',
  });
  assert.equal(config.mailboxEmail, 'solo@example.com');
  assert.equal(config.findMailbox('solo@example.com').email, 'solo@example.com');
  assert.equal(config.mailboxes[0].hash, mailboxHash('solo@example.com'));
  assert.equal(config.annexUrlPrefix, '/static/mail');
});

test('duplicate mailbox emails are rejected', () => {
  assert.throws(
    () =>
      loadConfig({
        TREEHOLE_MAILBOXES: JSON.stringify([
          { email: 'same@example.com' },
          { email: 'SAME@example.com' },
        ]),
      }),
    /duplicate mailbox email/,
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
