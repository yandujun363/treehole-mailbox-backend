import test from 'node:test';
import assert from 'node:assert/strict';
import { parseForView } from '../src/parse.js';

function cidMessage() {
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

test('inline CID parts are reported with content_id and related', async () => {
  const view = await parseForView(Buffer.from(cidMessage(), 'utf8'));
  assert.equal(view.attachments.length, 1);
  const attachment = view.attachments[0];
  assert.match(attachment.content_id ?? '', /img1@example\.com/);
  assert.equal(attachment.disposition, 'inline');
  assert.equal(attachment.related, true);
  assert.equal(attachment.mimetype, 'image/png');
});
