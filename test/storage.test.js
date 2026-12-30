import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Storage } from '../src/storage.js';

function makeRoot(t) {
  const base = path.join(process.cwd(), '.tmpf');
  fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(base, 'storage-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('relative storage paths use category, UTC year/month and content hash', (t) => {
  const storage = new Storage(makeRoot(t));
  const rel = storage.relativePathFor('tech', Date.UTC(2026, 11, 30, 12), 'a'.repeat(64));
  assert.equal(rel, `mail/tech/2026/12/${'a'.repeat(64)}.eml`);
});

test('storage round-trips relative files', async (t) => {
  const storage = new Storage(makeRoot(t));
  storage.ensure();
  const rel = storage.relativePathFor('life', Date.UTC(2026, 11, 30), 'b'.repeat(64));
  await storage.writeRelative(rel, Buffer.from('raw email bytes'));
  assert.equal((await storage.readRelative(rel)).toString('utf8'), 'raw email bytes');
});

test('storage rejects absolute paths and traversal', (t) => {
  const storage = new Storage(makeRoot(t));
  assert.throws(() => storage.resolveRelative('/etc/passwd'), /must be relative/);
  assert.throws(() => storage.resolveRelative('../outside.eml'), /traverse/);
  assert.throws(() => storage.resolveRelative('mail/../../outside.eml'), /traverse/);
});

test('temp files are content-addressed and removable', async (t) => {
  const storage = new Storage(makeRoot(t));
  storage.ensure();
  const hash = 'c'.repeat(64);
  await storage.writeTemp(hash, Buffer.from('temporary'));
  assert.equal(fs.readFileSync(storage.tempPath(hash), 'utf8'), 'temporary');
  await storage.deleteTemp(hash);
  assert.equal(fs.existsSync(storage.tempPath(hash)), false);
});
