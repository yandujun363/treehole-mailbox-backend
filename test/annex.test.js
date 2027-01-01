import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  rawAttachmentMessage,
  startBackend,
  waitFor,
} from './helpers.js';

async function ingestAndWait({ base, store }, raw) {
  const response = await fetch(`${base}/api/v1/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'message/rfc822', 'X-Category': 'tech' },
    body: raw,
  });
  assert.equal(response.status, 202);
  const { id } = await response.json();
  return waitFor(() => {
    const row = store.findById(id);
    return row && row.status === 'indexed' ? row : null;
  });
}

test('identical attachment content is stored once and survives until unreferenced', async (t) => {
  const { root, store, base } = await startBackend(t, {
    TREEHOLE_CATEGORIES: 'tech',
  });

  const first = await ingestAndWait(
    { base, store },
    rawAttachmentMessage({
      subject: 'First',
      body: 'first body',
      messageId: 'first',
      attachment: 'aGVsbG8=',
    }),
  );
  const second = await ingestAndWait(
    { base, store },
    rawAttachmentMessage({
      subject: 'Second',
      body: 'second body',
      messageId: 'second',
      attachment: 'aGVsbG8=',
    }),
  );

  const firstView = JSON.parse(first.view_json);
  const secondView = JSON.parse(second.view_json);
  const annexPath = firstView.attachments[0].path;
  assert.equal(secondView.attachments[0].path, annexPath);
  assert.equal(fs.existsSync(path.join(root, annexPath)), true);

  for (const row of [first, second]) {
    const archived = await fetch(
      `${base}/api/v1/mailboxes/treehole@example.com/emails/${row.id}/archive`,
      { method: 'POST' },
    );
    assert.equal(archived.status, 204);
  }

  const firstDelete = await fetch(
    `${base}/api/v1/mailboxes/treehole@example.com/emails/${first.id}`,
    { method: 'DELETE' },
  );
  assert.equal(firstDelete.status, 204);
  assert.equal(fs.existsSync(path.join(root, annexPath)), true);

  const secondDelete = await fetch(
    `${base}/api/v1/mailboxes/treehole@example.com/emails/${second.id}`,
    { method: 'DELETE' },
  );
  assert.equal(secondDelete.status, 204);
  assert.equal(fs.existsSync(path.join(root, annexPath)), false);
});
