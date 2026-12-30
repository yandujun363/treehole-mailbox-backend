import test from 'node:test';
import assert from 'node:assert/strict';
import { computeContentHash, normalizeText } from '../src/canonical.js';
import { normalizeCategoryName, resolveCategory } from '../src/segments.js';

test('normalizeText unifies line endings and trims trailing spaces', () => {
  assert.equal(normalizeText('a \r\nb\t\r\n'), 'a\nb');
  assert.equal(normalizeText(undefined), '');
});

test('content hash ignores delivery headers and changes with content', () => {
  const base = {
    from: { name: 'Alice', address: 'alice@example.com' },
    subject: 'Hello',
    text: 'hello treehole',
    html: '',
    attachments: [],
  };
  const first = computeContentHash(base);
  const second = computeContentHash({
    ...base,
    messageId: '<different@example.com>',
    date: '2027-01-01T00:00:00Z',
    headers: [{ key: 'received', originalKey: 'Received', value: 'by another mx' }],
  });
  assert.equal(first, second);
  assert.notEqual(first, computeContentHash({ ...base, subject: 'Other' }));
  assert.notEqual(first, computeContentHash({ ...base, text: 'another body' }));
});

test('content hash is independent of attachment order', () => {
  const attachment = (content) => ({ content: Buffer.from(content) });
  const base = {
    from: { address: 'alice@example.com' },
    subject: 'Files',
    text: '',
    html: '',
  };
  const forward = computeContentHash({
    ...base,
    attachments: [attachment('one'), attachment('two')],
  });
  const reversed = computeContentHash({
    ...base,
    attachments: [attachment('two'), attachment('one')],
  });
  assert.equal(forward, reversed);
});

test('category names are normalized and invalid names are rejected', () => {
  assert.equal(normalizeCategoryName('  TeCh '), 'tech');
  assert.equal(normalizeCategoryName('a-b-c'), 'a-b-c');
  assert.equal(normalizeCategoryName(''), null);
  assert.equal(normalizeCategoryName('../etc'), null);
  assert.equal(normalizeCategoryName('a/b'), null);
  assert.equal(normalizeCategoryName('a'.repeat(33)), null);
});

test('unknown or invalid categories fall back to uncategorized', () => {
  const known = new Set(['tech', 'life', 'uncategorized']);
  assert.deepEqual(resolveCategory('tech', known), { category: 'tech', requested: 'tech' });
  assert.deepEqual(resolveCategory('TECH', known), { category: 'tech', requested: 'TECH' });
  assert.deepEqual(resolveCategory('unknown', known), {
    category: 'uncategorized',
    requested: 'unknown',
  });
  assert.deepEqual(resolveCategory('../etc', known), {
    category: 'uncategorized',
    requested: '../etc',
  });
});
