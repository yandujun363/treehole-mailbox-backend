import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractCategory,
  extractMailboxEmail,
} from '../examples/cloudflare-worker/worker.js';

test('worker derives mailbox email and category from the recipient', () => {
  assert.equal(
    extractMailboxEmail('treehole+tech@example.com'),
    'treehole@example.com',
  );
  assert.equal(extractCategory('treehole+tech@example.com'), 'tech');

  assert.equal(
    extractMailboxEmail('Second@Example.COM'),
    'second@example.com',
  );
  assert.equal(extractCategory('Second@Example.COM'), '');

  assert.equal(
    extractMailboxEmail('Treehole <treehole+life@example.com>'),
    'treehole@example.com',
  );
  assert.equal(extractCategory('treehole+bad_cat@example.com'), '');
  assert.equal(extractMailboxEmail('not-an-address'), '');
});
