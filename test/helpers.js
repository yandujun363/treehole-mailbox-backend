import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { loadConfig, ensureDataDirs } from '../src/config.js';
import { openDatabase, Store } from '../src/db.js';
import { createStorage } from '../src/storage.js';
import { Ingestor } from '../src/ingestor.js';
import { createApp } from '../src/app.js';

export const silentLogger = { info() {}, warn() {}, error() {} };

export function makeRoot(t, prefix = 'test-') {
  const base = path.join(process.cwd(), '.tmpf');
  fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(base, prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

export async function waitFor(predicate, timeoutMs = 5000) {
  const started = Date.now();
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

export async function startBackend(t, env = {}) {
  const root = makeRoot(t, `${env.__prefix || 'test'}-`);
  const config = loadConfig({
    TREEHOLE_DATA_DIR: root,
    TREEHOLE_INGEST_TOKEN: '',
    TREEHOLE_READ_TOKEN: '',
    TREEHOLE_CATEGORIES: 'tech',
    ...env,
  });
  ensureDataDirs(config);
  const db = openDatabase(config.dbPath, {
    defaultMailboxId: config.defaultMailboxId || config.mailboxId,
  });
  t.after(() => db.close());
  const store = new Store(db);
  for (const mailbox of config.mailboxes) {
    store.seedCategories(mailbox.id, mailbox.categories);
  }
  const storage = createStorage(config);
  storage.ensure(config.mailboxes.map((mailbox) => mailbox.id));
  const ingestor = new Ingestor({
    config,
    store,
    storage,
    logger: silentLogger,
  });
  const server = http.createServer(
    createApp({ config, store, storage, ingestor, logger: silentLogger }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { root, config, db, store, storage, ingestor, server, base };
}

export function rawTextMessage({
  subject = 'Hello',
  body = 'hello treehole',
  messageId = 'm1',
  extraHeaders = '',
} = {}) {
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
    'Content-Type: text/plain; charset=utf-8',
    '',
    body,
    '',
  );
  return lines.join('\r\n');
}

export function rawAttachmentMessage({
  subject = 'Hello',
  body = 'hello treehole',
  messageId = 'm1',
  filename = 'a.txt',
  attachment = 'aGVsbG8=',
  extraHeaders = '',
} = {}) {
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
    `Content-Type: application/octet-stream; name="${filename}"`,
    `Content-Disposition: attachment; filename="${filename}"`,
    'Content-Transfer-Encoding: base64',
    '',
    attachment,
    '--b1--',
    '',
  );
  return lines.join('\r\n');
}

export function cidMessage() {
  return [
    'From: Alice <alice@example.com>',
    'To: treehole@example.com',
    'Subject: CID image',
    'Message-ID: <cid-test@example.com>',
    'MIME-Version: 1.0',
    'Content-Type: multipart/related; boundary="rel"',
    '',
    '--rel',
    'Content-Type: text/html; charset=utf-8',
    '',
    '<html><body><p>hello</p><img src="cid:img1@example.com"></body></html>',
    '',
    '--rel',
    'Content-Type: application/octet-stream',
    'Content-ID: <img1@example.com>',
    'Content-Disposition: inline; filename="pixel.png"',
    'Content-Transfer-Encoding: base64',
    '',
    'aGVsbG8=',
    '--rel--',
    '',
  ].join('\r\n');
}
