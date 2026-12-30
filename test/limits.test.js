import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { loadConfig, ensureDataDirs } from '../src/config.js';
import { openDatabase, Store } from '../src/db.js';
import { Storage } from '../src/storage.js';
import { Ingestor } from '../src/ingestor.js';
import { createApp } from '../src/app.js';

const silentLogger = { info() {}, warn() {}, error() {} };

function makeRoot(t) {
  const base = path.join(process.cwd(), '.tmpf');
  fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(base, 'limits-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

async function waitFor(predicate, timeoutMs = 5000) {
  const started = Date.now();
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function rawWithAttachments(count, content = 'hello') {
  const lines = [
    'From: Alice <alice@example.com>',
    'To: treehole@example.com',
    'Subject: Limit test',
    'Message-ID: <limit@example.com>',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="b2"',
    '',
    '--b2',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'text body',
    '',
  ];
  for (let index = 0; index < count; index += 1) {
    lines.push(
      '--b2',
      'Content-Type: application/octet-stream; name="a.txt"',
      `Content-Disposition: attachment; filename="a${index}.txt"`,
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from(content, 'utf8').toString('base64'),
      '',
    );
  }
  lines.push('--b2--', '');
  return lines.join('\r\n');
}

async function ingestWithLimits(t, env, raw) {
  const root = makeRoot(t);
  const config = loadConfig({
    TREEHOLE_DATA_DIR: root,
    TREEHOLE_INGEST_TOKEN: '',
    TREEHOLE_READ_TOKEN: '',
    TREEHOLE_CATEGORIES: 'tech',
    ...env,
  });
  ensureDataDirs(config);
  const db = openDatabase(config.dbPath);
  t.after(() => db.close());
  const store = new Store(db);
  store.seedCategories(config.categories);
  const storage = new Storage(config.dataDir);
  storage.ensure();
  const ingestor = new Ingestor({ config, store, storage, logger: silentLogger });
  const server = http.createServer(
    createApp({ config, store, storage, ingestor, logger: silentLogger }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;

  const response = await fetch(`${base}/api/v1/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'message/rfc822', 'X-Category': 'tech' },
    body: raw,
  });
  assert.equal(response.status, 202);
  const accepted = await response.json();
  const row = await waitFor(() => {
    const current = store.findById(accepted.id);
    return current && current.status !== 'pending' ? current : null;
  });
  assert.equal(row.status, 'indexed');

  const detail = await fetch(
    `${base}/api/v1/mailboxes/treehole/emails/${row.id}`,
  ).then((res) => res.json());
  const storedRaw = await fetch(
    `${base}/api/v1/mailboxes/treehole/emails/${row.id}/raw`,
  ).then((res) => res.text());

  return { row, detail, storedRaw };
}

test('attachment count limit removes all attachments and keeps text', async (t) => {
  const { row, detail, storedRaw } = await ingestWithLimits(
    t,
    {
      TREEHOLE_MAX_ATTACHMENTS: '1',
      TREEHOLE_MAX_ATTACHMENT_BYTES: String(1024 * 1024),
      TREEHOLE_MAX_MAIL_BYTES: String(1024 * 1024),
    },
    rawWithAttachments(2),
  );

  assert.equal(detail.attachments.length, 0);
  assert.equal(detail.has_attachments, false);
  assert.equal(row.attachment_count, 0);
  assert.match(detail.text, /text body/);
  assert.doesNotMatch(storedRaw, /Content-Disposition: attachment/i);
});

test('single attachment size limit removes attachments and keeps text', async (t) => {
  const { detail, storedRaw } = await ingestWithLimits(
    t,
    {
      TREEHOLE_MAX_ATTACHMENTS: '10',
      TREEHOLE_MAX_ATTACHMENT_BYTES: '2',
      TREEHOLE_MAX_MAIL_BYTES: String(1024 * 1024),
    },
    rawWithAttachments(1, 'hello'),
  );

  assert.equal(detail.attachments.length, 0);
  assert.match(detail.text, /text body/);
  assert.doesNotMatch(storedRaw, /Content-Disposition: attachment/i);
});

test('total mail size limit removes attachments and keeps text', async (t) => {
  const { detail, storedRaw } = await ingestWithLimits(
    t,
    {
      TREEHOLE_MAX_ATTACHMENTS: '10',
      TREEHOLE_MAX_ATTACHMENT_BYTES: String(1024 * 1024),
      TREEHOLE_MAX_MAIL_BYTES: '100',
    },
    rawWithAttachments(1),
  );

  assert.equal(detail.attachments.length, 0);
  assert.match(detail.text, /text body/);
  assert.doesNotMatch(storedRaw, /Content-Disposition: attachment/i);
});

test('raw body over the hard limit is rejected with 413', async (t) => {
  const root = makeRoot(t);
  const config = loadConfig({
    TREEHOLE_DATA_DIR: root,
    TREEHOLE_INGEST_TOKEN: '',
    TREEHOLE_READ_TOKEN: '',
    TREEHOLE_CATEGORIES: 'tech',
    TREEHOLE_MAX_RAW_BYTES: '100',
  });
  ensureDataDirs(config);
  const db = openDatabase(config.dbPath);
  t.after(() => db.close());
  const store = new Store(db);
  store.seedCategories(config.categories);
  const storage = new Storage(config.dataDir);
  storage.ensure();
  const ingestor = new Ingestor({ config, store, storage, logger: silentLogger });
  const server = http.createServer(
    createApp({ config, store, storage, ingestor, logger: silentLogger }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;

  const response = await fetch(`${base}/api/v1/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'message/rfc822' },
    body: 'x'.repeat(200),
  });
  assert.equal(response.status, 413);
});
