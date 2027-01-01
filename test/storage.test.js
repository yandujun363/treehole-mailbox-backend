import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { mailboxHash } from '../src/hash.js';
import { Storage } from '../src/storage.js';

function makeRoot(t) {
  const base = path.join(process.cwd(), '.tmpf');
  fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(base, 'storage-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('relative storage paths include the mailbox hash, category and date', (t) => {
  const storage = new Storage(makeRoot(t));
  const hash = mailboxHash('treehole');
  const rel = storage.relativePathFor(
    'treehole',
    'tech',
    Date.UTC(2026, 11, 30, 12),
    'a'.repeat(64),
  );
  assert.equal(rel, `${hash}/mail/tech/2026/12/${'a'.repeat(64)}.eml`);

  const annex = storage.annexPathFor(
    'treehole',
    'tech',
    Date.UTC(2026, 11, 30, 12),
    'b'.repeat(64),
    'png',
  );
  assert.equal(annex, `${hash}/annex/tech/2026/12/${'b'.repeat(64)}.png`);
});

test('storage round-trips relative files and creates mailbox directories', async (t) => {
  const storage = new Storage(makeRoot(t));
  storage.ensure(['life']);
  const rel = storage.relativePathFor(
    'life',
    'tech',
    Date.UTC(2026, 11, 30),
    'b'.repeat(64),
  );
  await storage.writeRelative(rel, Buffer.from('raw email bytes'));
  assert.equal((await storage.readRelative(rel)).toString('utf8'), 'raw email bytes');
  assert.equal(fs.existsSync(storage.mailRoot('life')), true);
  assert.equal(fs.existsSync(storage.annexRoot('life')), true);
  assert.equal(fs.existsSync(storage.tmpRoot('life')), true);
});

test('storage rejects absolute paths and traversal', (t) => {
  const storage = new Storage(makeRoot(t));
  assert.throws(() => storage.resolveRelative('/etc/passwd'), /must be relative/);
  assert.throws(() => storage.resolveRelative('../outside.eml'), /traverse/);
  assert.throws(() => storage.resolveRelative('mail/../../outside.eml'), /traverse/);
});

test('temp files are per-mailbox, content-addressed and removable', async (t) => {
  const storage = new Storage(makeRoot(t));
  storage.ensure(['a', 'b']);
  const hash = 'c'.repeat(64);
  await storage.writeTemp('a', hash, Buffer.from('temporary'));
  assert.equal(fs.readFileSync(storage.tempPath('a', hash), 'utf8'), 'temporary');
  assert.equal(storage.tempPath('a', hash).includes(mailboxHash('a')), true);
  assert.notEqual(storage.tempPath('a', hash), storage.tempPath('b', hash));
  await storage.deleteTemp('a', hash);
  assert.equal(fs.existsSync(storage.tempPath('a', hash)), false);
});

test('new storage directories and files use group-readable modes by default', async (t) => {
  const storage = new Storage(makeRoot(t));
  storage.ensure(['life']);

  assert.equal(fs.statSync(storage.annexRoot('life')).mode & 0o777, 0o750);
  assert.equal(fs.statSync(storage.mailRoot('life')).mode & 0o777, 0o750);
  assert.equal(fs.statSync(storage.tmpRoot('life')).mode & 0o777, 0o750);

  const rel = storage.annexPathFor(
    'life',
    'tech',
    Date.UTC(2026, 11, 30),
    'b'.repeat(64),
    'png',
  );
  await storage.writeRelative(rel, Buffer.from('image'));
  assert.equal(fs.statSync(storage.resolveRelative(rel)).mode & 0o777, 0o640);
  assert.equal(
    fs.statSync(path.join(storage.root, mailboxHash('life'), 'annex', 'tech')).mode &
      0o777,
    0o750,
  );
});
