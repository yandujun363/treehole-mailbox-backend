import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startBackend, waitFor } from './helpers.js';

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
  const { root, config, store, base } = await startBackend(t, {
    TREEHOLE_CATEGORIES: 'tech',
    ...env,
  });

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
    `${base}/api/v1/mailboxes/treehole@example.com/emails/${row.id}`,
  ).then((res) => res.json());
  const storedRaw = await fetch(
    `${base}/api/v1/mailboxes/treehole@example.com/emails/${row.id}/raw`,
  ).then((res) => res.text());

  return { root, config, row, detail, storedRaw };
}

function annexRoot(config) {
  return path.join(config.dataDir, config.mailboxes[0].hash, 'annex');
}

function countFiles(dir) {
  if (!fs.existsSync(dir)) return 0;
  let count = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    count += entry.isDirectory() ? countFiles(full) : 1;
  }
  return count;
}

test('attachment count limit removes all attachments and keeps text', async (t) => {
  const { config, row, detail, storedRaw } = await ingestWithLimits(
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
  assert.equal(countFiles(annexRoot(config)), 0);
});

test('single attachment size limit removes attachments and keeps text', async (t) => {
  const { config, detail, storedRaw } = await ingestWithLimits(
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
  assert.equal(countFiles(annexRoot(config)), 0);
});

test('total mail size limit removes attachments and keeps text', async (t) => {
  const { config, detail, storedRaw } = await ingestWithLimits(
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
  assert.equal(countFiles(annexRoot(config)), 0);
});

test('raw body over the hard limit is rejected with 413', async (t) => {
  const { base } = await startBackend(t, {
    TREEHOLE_CATEGORIES: 'tech',
    TREEHOLE_MAX_RAW_BYTES: '100',
  });

  const response = await fetch(`${base}/api/v1/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'message/rfc822' },
    body: 'x'.repeat(200),
  });
  assert.equal(response.status, 413);
});
