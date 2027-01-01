import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  rawAttachmentMessage,
  rawTextMessage,
  startBackend,
  waitFor,
} from './helpers.js';

const INGEST_TOKEN = 'test-ingest-token';
const READ_TOKEN = 'test-read-token';

test('ingest, index, read, deduplicate and route unknown categories', async (t) => {
  const { root, config, store, base } = await startBackend(t, {
    TREEHOLE_INGEST_TOKEN: INGEST_TOKEN,
    TREEHOLE_READ_TOKEN: READ_TOKEN,
    TREEHOLE_CATEGORIES: 'tech,life',
  });
  const mailbox = config.mailboxes[0];
  const auth = { Authorization: `Bearer ${READ_TOKEN}` };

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
    fetch(`${base}/api/v1/mailboxes/treehole@example.com/emails?folder=${folder}`, {
      headers: { Authorization: `Bearer ${token}` },
    }).then((response) => response.json());

  assert.equal((await fetch(`${base}/api/v1/mailboxes/treehole@example.com/emails`)).status, 401);
  assert.equal(
    (await ingest(rawTextMessage({ subject: 'x', body: 'x', messageId: 'x' }), 'tech', 'bad')).status,
    401,
  );

  const raw = rawAttachmentMessage({
    subject: 'Hello',
    body: 'hello treehole',
    messageId: 'm1',
  });
  const firstResponse = await ingest(raw, 'tech');
  assert.equal(firstResponse.status, 202);
  const firstBody = await firstResponse.json();
  assert.equal(firstBody.accepted, true);
  assert.equal(firstBody.duplicate, false);
  assert.equal(firstBody.mailbox_email, 'treehole@example.com');

  const firstList = await waitFor(async () => {
    const data = await list('tech');
    return data.totalCount === 1 ? data : null;
  });
  const email = firstList.emails[0];
  assert.equal(email.subject, 'Hello');
  assert.equal(email.sender, 'Alice <alice@example.com>');
  assert.equal(email.folder_id, 'tech');
  assert.equal(email.has_attachments, true);

  const folders = await fetch(`${base}/api/v1/mailboxes/treehole@example.com/folders`, {
    headers: auth,
  }).then((response) => response.json());
  assert.equal(folders.find((folder) => folder.id === 'tech').totalCount, 1);
  assert.ok(folders.find((folder) => folder.id === 'uncategorized'));

  const detail = await fetch(`${base}/api/v1/mailboxes/treehole@example.com/emails/${email.id}`, {
    headers: auth,
  }).then((response) => response.json());
  assert.match(detail.body, /hello treehole/);
  assert.equal(detail.attachments.length, 1);
  assert.match(detail.raw_headers, /From: Alice/);

  // The new layout: data/<mailboxHash>/mail/... and attachment annex file.
  const row = store.findById(email.id);
  assert.ok(row.storage_path.startsWith(`${mailbox.hash}/mail/tech/`));
  assert.ok(row.storage_path.endsWith('.eml'));
  const view = JSON.parse(row.view_json);
  assert.equal(view.attachments.length, 1);
  const annexPath = view.attachments[0].path;
  assert.ok(annexPath.startsWith(`${mailbox.hash}/annex/tech/`));
  assert.ok(annexPath.endsWith('.txt'));
  assert.equal(fs.existsSync(path.join(root, annexPath)), true);
  assert.equal(detail.attachments[0].url, `/files/${annexPath}`);

  // Direct nginx-compatible URL works through the backend too.
  const staticResponse = await fetch(`${base}${detail.attachments[0].url}`, {
    headers: auth,
  });
  assert.equal(staticResponse.status, 200);
  assert.match(staticResponse.headers.get('content-type'), /^text\/plain/);
  assert.equal(await staticResponse.text(), 'hello');
  assert.equal(
    (await fetch(`${base}${detail.attachments[0].url}`)).status,
    401,
  );

  const rawResponse = await fetch(
    `${base}/api/v1/mailboxes/treehole@example.com/emails/${email.id}/raw`,
    { headers: auth },
  );
  assert.equal(rawResponse.headers.get('content-type'), 'message/rfc822');
  assert.match(await rawResponse.text(), /hello treehole/);

  const headers = await fetch(
    `${base}/api/v1/mailboxes/treehole@example.com/emails/${email.id}/headers`,
    { headers: auth },
  ).then((response) => response.json());
  assert.equal(headers.message_id, '<m1@example.com>');

  const attachment = await fetch(
    `${base}/api/v1/mailboxes/treehole@example.com/emails/${email.id}/attachments/${detail.attachments[0].id}`,
    { headers: auth },
  );
  assert.equal(attachment.status, 200);
  assert.equal(await attachment.text(), 'hello');

  // Same raw bytes: rejected by (mailbox_id, raw_hash).
  const duplicateRaw = await (await ingest(raw, 'tech')).json();
  assert.equal(duplicateRaw.duplicate, true);

  // Same content, different delivery headers: content hash dedup in the same category.
  const resent = rawAttachmentMessage({
    subject: 'Hello',
    body: 'hello treehole',
    messageId: 'm2',
    extraHeaders: 'Received: from relay.example by mx.example\r\nX-Test: changed',
  });
  const resentBody = await (await ingest(resent, 'tech')).json();
  assert.equal(resentBody.duplicate, false);
  await waitFor(() => {
    const current = store.findById(resentBody.id);
    return current && current.status === 'duplicate';
  });
  assert.equal((await list('tech')).totalCount, 1);

  // Unknown category falls back to uncategorized and does not create a directory.
  const unknown = rawTextMessage({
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
  assert.equal(
    fs.existsSync(path.join(root, mailbox.hash, 'mail', 'does-not-exist')),
    false,
  );

  // Read flag update, archive (hide) and unarchive.
  const put = await fetch(`${base}/api/v1/mailboxes/treehole@example.com/emails/${email.id}`, {
    method: 'PUT',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ read: true, starred: true }),
  });
  assert.equal(put.status, 200);
  const updated = await put.json();
  assert.equal(updated.read, true);
  assert.equal(updated.starred, true);

  const archive = await fetch(
    `${base}/api/v1/mailboxes/treehole@example.com/emails/${email.id}/archive`,
    { method: 'POST', headers: auth },
  );
  assert.equal(archive.status, 204);
  assert.equal((await list('tech')).totalCount, 0);

  // Archived detail stays readable by ID (archive page / pinned OBS links).
  const archivedDetail = await fetch(
    `${base}/api/v1/mailboxes/treehole@example.com/emails/${email.id}`,
    { headers: auth },
  );
  assert.equal(archivedDetail.status, 200);
  assert.equal((await archivedDetail.json()).archived, true);
  const archivedList = await fetch(
    `${base}/api/v1/mailboxes/treehole@example.com/emails?folder=tech&archived=1`,
    { headers: auth },
  ).then((response) => response.json());
  assert.equal(archivedList.totalCount, 1);

  const unarchive = await fetch(
    `${base}/api/v1/mailboxes/treehole@example.com/emails/${email.id}/unarchive`,
    { method: 'POST', headers: auth },
  );
  assert.equal(unarchive.status, 204);
  assert.equal((await list('tech')).totalCount, 1);

  // Deleting an active (non-archived) email is refused.
  const deleteActive = await fetch(
    `${base}/api/v1/mailboxes/treehole@example.com/emails/${email.id}`,
    { method: 'DELETE', headers: auth },
  );
  assert.equal(deleteActive.status, 409);

  // True deletion is allowed only after archiving again; it removes the
  // index row, the raw .eml and the unreferenced annex file.
  const archiveAgain = await fetch(
    `${base}/api/v1/mailboxes/treehole@example.com/emails/${email.id}/archive`,
    { method: 'POST', headers: auth },
  );
  assert.equal(archiveAgain.status, 204);
  const beforeDelete = store.findById(email.id);
  assert.ok(beforeDelete);
  const filePath = path.join(root, beforeDelete.storage_path);
  assert.equal(fs.existsSync(filePath), true);
  assert.equal(fs.existsSync(path.join(root, annexPath)), true);

  const del = await fetch(`${base}/api/v1/mailboxes/treehole@example.com/emails/${email.id}`, {
    method: 'DELETE',
    headers: auth,
  });
  assert.equal(del.status, 204);
  assert.equal(fs.existsSync(filePath), false);
  assert.equal(fs.existsSync(path.join(root, annexPath)), false);
  assert.equal(store.findById(email.id), null);
  assert.equal((await list('tech')).totalCount, 0);
});

test('category management validates names and refuses to remove a non-empty category', async (t) => {
  const { base } = await startBackend(t, {
    TREEHOLE_CATEGORIES: 'tech',
  });

  const create = (name) =>
    fetch(`${base}/api/v1/mailboxes/treehole@example.com/folders`, {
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
      await fetch(`${base}/api/v1/mailboxes/treehole@example.com/folders/uncategorized`, {
        method: 'DELETE',
      })
    ).status,
    400,
  );
});
