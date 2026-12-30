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

const INGEST_TOKEN = 'test-ingest-token';
const READ_TOKEN = 'test-read-token';

const silentLogger = { info() {}, warn() {}, error() {} };

function makeRoot(t) {
  const base = path.join(process.cwd(), '.tmpf');
  fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(base, 'api-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function buildRaw({ subject, body, messageId, extraHeaders = '' }) {
  const lines = [
    'From: Alice <alice@example.com>',
    'To: treehole+tech@example.com',
    `Subject: ${subject}`,
    `Message-ID: <${messageId}@example.com>`,
    'Date: Tue, 30 Dec 2026 12:00:00 +0800',
    'MIME-Version: 1.0',
  ];
  if (extraHeaders) lines.push(extraHeaders);
  lines.push(
    'Content-Type: multipart/mixed; boundary="b1"',
    '',
    '--b1',
    'Content-Type: text/plain; charset=utf-8',
    '',
    body,
    '',
    '--b1',
    'Content-Type: application/octet-stream; name="a.txt"',
    'Content-Disposition: attachment; filename="a.txt"',
    'Content-Transfer-Encoding: base64',
    '',
    'aGVsbG8=',
    '--b1--',
    '',
  );
  return lines.join('\r\n');
}

async function waitFor(predicate, timeoutMs = 4000) {
  const started = Date.now();
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test('ingest, index, read, deduplicate and route unknown categories', async (t) => {
  const root = makeRoot(t);
  const config = loadConfig({
    TREEHOLE_DATA_DIR: root,
    TREEHOLE_INGEST_TOKEN: INGEST_TOKEN,
    TREEHOLE_READ_TOKEN: READ_TOKEN,
    TREEHOLE_CATEGORIES: 'tech,life',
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

  const ingest = (raw, category, token = INGEST_TOKEN) =>
    fetch(`${base}/api/v1/ingest`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'message/rfc822',
        'X-Category': category,
      },
      body: raw,
    });

  const list = (folder, token = READ_TOKEN) =>
    fetch(`${base}/api/v1/mailboxes/treehole/emails?folder=${folder}`, {
      headers: { Authorization: `Bearer ${token}` },
    }).then((response) => response.json());

  // Unauthenticated requests are rejected.
  assert.equal((await fetch(`${base}/api/v1/mailboxes/treehole/emails`)).status, 401);
  assert.equal((await ingest(buildRaw({ subject: 'x', body: 'x', messageId: 'x' }), 'tech', 'bad')).status, 401);

  // Happy path.
  const raw = buildRaw({ subject: 'Hello', body: 'hello treehole', messageId: 'm1' });
  const firstResponse = await ingest(raw, 'tech');
  assert.equal(firstResponse.status, 202);
  const firstBody = await firstResponse.json();
  assert.equal(firstBody.accepted, true);
  assert.equal(firstBody.duplicate, false);

  const firstList = await waitFor(async () => {
    const data = await list('tech');
    return data.totalCount === 1 ? data : null;
  });
  const email = firstList.emails[0];
  assert.equal(email.subject, 'Hello');
  assert.equal(email.sender, 'Alice <alice@example.com>');
  assert.equal(email.folder_id, 'tech');
  assert.equal(email.has_attachments, true);

  const folders = await fetch(`${base}/api/v1/mailboxes/treehole/folders`, {
    headers: { Authorization: `Bearer ${READ_TOKEN}` },
  }).then((response) => response.json());
  assert.equal(folders.find((folder) => folder.id === 'tech').totalCount, 1);
  assert.ok(folders.find((folder) => folder.id === 'uncategorized'));

  const detail = await fetch(`${base}/api/v1/mailboxes/treehole/emails/${email.id}`, {
    headers: { Authorization: `Bearer ${READ_TOKEN}` },
  }).then((response) => response.json());
  assert.match(detail.body, /hello treehole/);
  assert.equal(detail.attachments.length, 1);
  assert.match(detail.raw_headers, /From: Alice/);

  const rawResponse = await fetch(
    `${base}/api/v1/mailboxes/treehole/emails/${email.id}/raw`,
    { headers: { Authorization: `Bearer ${READ_TOKEN}` } },
  );
  assert.equal(rawResponse.headers.get('content-type'), 'message/rfc822');
  assert.match(await rawResponse.text(), /hello treehole/);

  const headers = await fetch(
    `${base}/api/v1/mailboxes/treehole/emails/${email.id}/headers`,
    { headers: { Authorization: `Bearer ${READ_TOKEN}` } },
  ).then((response) => response.json());
  assert.equal(headers.message_id, '<m1@example.com>');

  const attachment = await fetch(
    `${base}/api/v1/mailboxes/treehole/emails/${email.id}/attachments/${detail.attachments[0].id}`,
    { headers: { Authorization: `Bearer ${READ_TOKEN}` } },
  );
  assert.equal(attachment.status, 200);
  assert.equal(await attachment.text(), 'hello');

  // Same raw bytes: rejected by raw_hash.
  const duplicateRaw = await (await ingest(raw, 'tech')).json();
  assert.equal(duplicateRaw.duplicate, true);

  // Same content, different delivery headers: content hash dedup in the same category.
  const resent = buildRaw({
    subject: 'Hello',
    body: 'hello treehole',
    messageId: 'm2',
    extraHeaders: 'Received: from relay.example by mx.example\r\nX-Test: changed',
  });
  const resentBody = await (await ingest(resent, 'tech')).json();
  assert.equal(resentBody.duplicate, false);
  await waitFor(() => {
    const row = store.findById(resentBody.id);
    return row && row.status === 'duplicate';
  });
  assert.equal((await list('tech')).totalCount, 1);

  // Unknown category falls back to uncategorized and does not create a directory.
  const unknown = buildRaw({
    subject: 'Unknown category',
    body: 'some other text',
    messageId: 'm3',
  });
  await ingest(unknown, 'does-not-exist');
  const uncategorized = await waitFor(async () => {
    const data = await list('uncategorized');
    return data.totalCount === 1 ? data : null;
  });
  assert.equal(uncategorized.emails[0].requested_category, 'does-not-exist');
  assert.equal(fs.existsSync(path.join(root, 'mail', 'does-not-exist')), false);

  // Read flag update, archive (hide) and unarchive.
  const put = await fetch(`${base}/api/v1/mailboxes/treehole/emails/${email.id}`, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${READ_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ read: true, starred: true }),
  });
  assert.equal(put.status, 200);
  const updated = await put.json();
  assert.equal(updated.read, true);
  assert.equal(updated.starred, true);

  const archive = await fetch(`${base}/api/v1/mailboxes/treehole/emails/${email.id}/archive`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${READ_TOKEN}` },
  });
  assert.equal(archive.status, 204);
  assert.equal((await list('tech')).totalCount, 0);

  // Archived detail stays readable by ID (archive page / pinned OBS links),
  // while the default list hides it.
  const archivedDetail = await fetch(
    `${base}/api/v1/mailboxes/treehole/emails/${email.id}`,
    { headers: { Authorization: `Bearer ${READ_TOKEN}` } },
  );
  assert.equal(archivedDetail.status, 200);
  assert.equal((await archivedDetail.json()).archived, true);
  const archivedList = await fetch(
    `${base}/api/v1/mailboxes/treehole/emails?folder=tech&archived=1`,
    { headers: { Authorization: `Bearer ${READ_TOKEN}` } },
  ).then((response) => response.json());
  assert.equal(archivedList.totalCount, 1);

  const unarchive = await fetch(`${base}/api/v1/mailboxes/treehole/emails/${email.id}/unarchive`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${READ_TOKEN}` },
  });
  assert.equal(unarchive.status, 204);
  assert.equal((await list('tech')).totalCount, 1);

  // Deleting an active (non-archived) email is refused.
  const deleteActive = await fetch(
    `${base}/api/v1/mailboxes/treehole/emails/${email.id}`,
    { method: 'DELETE', headers: { Authorization: `Bearer ${READ_TOKEN}` } },
  );
  assert.equal(deleteActive.status, 409);

  // True deletion is allowed only after archiving again; it removes the
  // index row and the raw .eml file.
  const archiveAgain = await fetch(
    `${base}/api/v1/mailboxes/treehole/emails/${email.id}/archive`,
    { method: 'POST', headers: { Authorization: `Bearer ${READ_TOKEN}` } },
  );
  assert.equal(archiveAgain.status, 204);
  const beforeDelete = store.findById(email.id);
  assert.ok(beforeDelete);
  const filePath = path.join(root, beforeDelete.storage_path);
  assert.equal(fs.existsSync(filePath), true);

  const del = await fetch(`${base}/api/v1/mailboxes/treehole/emails/${email.id}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${READ_TOKEN}` },
  });
  assert.equal(del.status, 204);
  assert.equal(fs.existsSync(filePath), false);
  assert.equal(store.findById(email.id), null);
  assert.equal((await list('tech')).totalCount, 0);
});

test('category management validates names and refuses to remove a non-empty category', async (t) => {
  const root = makeRoot(t);
  const config = loadConfig({
    TREEHOLE_DATA_DIR: root,
    TREEHOLE_INGEST_TOKEN: '',
    TREEHOLE_READ_TOKEN: '',
    TREEHOLE_CATEGORIES: 'tech',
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

  const create = (name) =>
    fetch(`${base}/api/v1/mailboxes/treehole/folders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    });

  assert.equal((await create('../bad')).status, 400);
  assert.equal((await create('inbox')).status, 400);
  assert.equal((await create('new-category')).status, 201);
  assert.equal((await create('new-category')).status, 409);
  assert.equal(
    (
      await fetch(`${base}/api/v1/mailboxes/treehole/folders/uncategorized`, {
        method: 'DELETE',
      })
    ).status,
    400,
  );
});
