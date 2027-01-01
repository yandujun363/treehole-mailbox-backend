import test from 'node:test';
import assert from 'node:assert/strict';
import { parseForView } from '../src/parse.js';
import { cidMessage, startBackend, waitFor } from './helpers.js';

test('inline CID parts are reported with content_id and related', async () => {
  const view = await parseForView(Buffer.from(cidMessage(), 'utf8'));
  assert.equal(view.attachments.length, 1);
  const attachment = view.attachments[0];
  assert.match(attachment.content_id ?? '', /img1@example\.com/);
  assert.equal(attachment.disposition, 'inline');
  assert.equal(attachment.related, true);
  assert.equal(attachment.mimetype, 'image/png');
  assert.equal(attachment.size, 5);
  assert.equal(Buffer.from(attachment.content).toString('utf8'), 'hello');
});

test('inline images are written to annex and CID URLs are rewritten', async (t) => {
  const { store, base } = await startBackend(t, {
    TREEHOLE_CATEGORIES: 'tech',
  });

  const response = await fetch(`${base}/api/v1/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'message/rfc822', 'X-Category': 'tech' },
    body: cidMessage(),
  });
  assert.equal(response.status, 202);
  const accepted = await response.json();
  const row = await waitFor(() => {
    const current = store.findById(accepted.id);
    return current && current.status === 'indexed' ? current : null;
  });

  const detail = await fetch(
    `${base}/api/v1/mailboxes/treehole@example.com/emails/${row.id}`,
  ).then((r) => r.json());
  assert.equal(detail.attachments.length, 1);
  const attachment = detail.attachments[0];
  assert.match(attachment.url, /\/files\/[0-9a-f]{64}\/annex\/tech\/\d{4}\/\d{2}\/[0-9a-f]{64}\.png$/);
  assert.doesNotMatch(detail.body, /cid:img1@example\.com/);
  assert.match(detail.body, new RegExp(attachment.url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(detail.html.includes('cid:img1@example.com'), true);

  const image = await fetch(`${base}${attachment.url}`);
  assert.equal(image.status, 200);
  assert.equal(image.headers.get('content-type'), 'image/png');
  assert.equal(await image.text(), 'hello');
});
