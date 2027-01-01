import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  rawAttachmentMessage,
  startBackend,
  waitFor,
} from './helpers.js';

const MAILBOXES = JSON.stringify([
  {
    email: 'alpha@example.com',
    name: 'Alpha',
    categories: ['tech'],
  },
  {
    email: 'beta@example.com',
    name: 'Beta',
    categories: ['life'],
  },
]);

test('one backend serves multiple mailboxes selected by recipient email', async (t) => {
  const { root, config, store, base } = await startBackend(t, {
    TREEHOLE_MAILBOXES: MAILBOXES,
    TREEHOLE_INGEST_TOKEN: '',
    TREEHOLE_READ_TOKEN: '',
  });
  const alpha = config.findMailbox('alpha@example.com');
  const beta = config.findMailbox('beta@example.com');
  const alphaPath = encodeURIComponent(alpha.email);
  const betaPath = encodeURIComponent(beta.email);

  const mailboxes = await fetch(`${base}/api/v1/mailboxes`).then((r) => r.json());
  assert.deepEqual(
    mailboxes.map((mailbox) => mailbox.email),
    ['alpha@example.com', 'beta@example.com'],
  );
  assert.equal('id' in mailboxes[0], false);

  const siteConfig = await fetch(`${base}/api/v1/config`).then((r) => r.json());
  assert.deepEqual(siteConfig.domains, ['example.com']);
  assert.deepEqual(siteConfig.emailAddresses, [
    'alpha@example.com',
    'beta@example.com',
  ]);
  assert.equal('mailboxId' in siteConfig, false);

  const ingestPath = (mailboxPath, raw, category) =>
    fetch(`${base}/api/v1/mailboxes/${mailboxPath}/ingest`, {
      method: 'POST',
      headers: {
        'Content-Type': 'message/rfc822',
        'X-Category': category,
      },
      body: raw,
    });

  // With several mailboxes, the generic endpoint needs the recipient email.
  const noMailbox = await fetch(`${base}/api/v1/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'message/rfc822' },
    body: 'x',
  });
  assert.equal(noMailbox.status, 400);
  assert.equal(
    (
      await fetch(`${base}/api/v1/mailboxes/${encodeURIComponent('unknown@example.com')}/ingest`, {
        method: 'POST',
        headers: { 'Content-Type': 'message/rfc822' },
        body: 'x',
      })
    ).status,
    404,
  );

  const raw = rawAttachmentMessage({
    subject: 'Shared message',
    body: 'same bytes to two mailboxes',
    messageId: 'shared',
  });

  // Same raw bytes are accepted independently in each mailbox.
  const alphaResponse = await ingestPath(alphaPath, raw, 'tech');
  assert.equal(alphaResponse.status, 202);
  assert.equal((await alphaResponse.json()).duplicate, false);

  const betaResponse = await fetch(`${base}/api/v1/ingest`, {
    method: 'POST',
    headers: {
      'Content-Type': 'message/rfc822',
      'X-Mailbox-Email': 'BETA@example.com',
      'X-Category': 'life',
    },
    body: raw,
  });
  assert.equal(betaResponse.status, 202);
  assert.equal((await betaResponse.json()).duplicate, false);
  assert.equal(
    (
      await fetch(`${base}/api/v1/ingest`, {
        method: 'POST',
        headers: {
          'Content-Type': 'message/rfc822',
          'X-Mailbox-Email': 'missing@example.com',
        },
        body: raw,
      })
    ).status,
    404,
  );

  await waitFor(async () => {
    const a = await fetch(`${base}/api/v1/mailboxes/${alphaPath}/emails`).then((r) => r.json());
    const b = await fetch(`${base}/api/v1/mailboxes/${betaPath}/emails`).then((r) => r.json());
    return a.totalCount === 1 && b.totalCount === 1 ? true : null;
  });

  const alphaList = await fetch(`${base}/api/v1/mailboxes/${alphaPath}/emails`).then((r) => r.json());
  const betaList = await fetch(`${base}/api/v1/mailboxes/${betaPath}/emails`).then((r) => r.json());
  assert.equal(alphaList.emails[0].folder_id, 'tech');
  assert.equal(betaList.emails[0].folder_id, 'life');

  // Each mailbox has its own storage directory under data/<email hash>/.
  const alphaRow = store.findById(alphaList.emails[0].id);
  const betaRow = store.findById(betaList.emails[0].id);
  assert.ok(alphaRow.storage_path.startsWith(`${alpha.hash}/mail/tech/`));
  assert.ok(betaRow.storage_path.startsWith(`${beta.hash}/mail/life/`));
  assert.equal(fs.existsSync(path.join(root, alphaRow.storage_path)), true);
  assert.equal(fs.existsSync(path.join(root, betaRow.storage_path)), true);
  assert.notEqual(alpha.hash, beta.hash);

  // Categories are per-mailbox.
  const addCategory = await fetch(`${base}/api/v1/mailboxes/${alphaPath}/folders`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'alpha-only' }),
  });
  assert.equal(addCategory.status, 201);
  const alphaFolders = await fetch(`${base}/api/v1/mailboxes/${alphaPath}/folders`).then((r) => r.json());
  const betaFolders = await fetch(`${base}/api/v1/mailboxes/${betaPath}/folders`).then((r) => r.json());
  assert.ok(alphaFolders.some((folder) => folder.id === 'alpha-only'));
  assert.equal(betaFolders.some((folder) => folder.id === 'alpha-only'), false);
  assert.ok(betaFolders.some((folder) => folder.id === 'life'));
  assert.equal(alphaFolders.some((folder) => folder.id === 'life'), false);

  // Annex files are namespaced by mailbox hash too.
  const alphaDetail = await fetch(
    `${base}/api/v1/mailboxes/${alphaPath}/emails/${alphaList.emails[0].id}`,
  ).then((r) => r.json());
  const betaDetail = await fetch(
    `${base}/api/v1/mailboxes/${betaPath}/emails/${betaList.emails[0].id}`,
  ).then((r) => r.json());
  assert.ok(alphaDetail.attachments[0].url.includes(`/files/${alpha.hash}/annex/tech/`));
  assert.ok(betaDetail.attachments[0].url.includes(`/files/${beta.hash}/annex/life/`));
  assert.equal((await fetch(`${base}${alphaDetail.attachments[0].url}`)).status, 200);
  assert.equal((await fetch(`${base}${betaDetail.attachments[0].url}`)).status, 200);

  assert.equal(
    await fetch(`${base}${alphaDetail.attachments[0].url}`).then((r) => r.text()),
    'hello',
  );
});
