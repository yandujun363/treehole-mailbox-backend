import test from 'node:test';
import assert from 'node:assert/strict';
import { LruCache } from '../src/cache.js';

test('LRU evicts the least recently used entry by count', () => {
  const cache = new LruCache({ maxEntries: 2, maxBytes: 100 });
  cache.set('a', 1, 10);
  cache.set('b', 2, 10);
  assert.equal(cache.get('a'), 1); // refresh a
  cache.set('c', 3, 10);
  assert.equal(cache.get('a'), 1);
  assert.equal(cache.get('b'), undefined);
  assert.equal(cache.get('c'), 3);
});

test('LRU evicts by total byte weight and skips oversized entries', () => {
  const cache = new LruCache({ maxEntries: 10, maxBytes: 100 });
  cache.set('a', 1, 60);
  cache.set('b', 2, 60);
  assert.equal(cache.get('a'), undefined);
  assert.equal(cache.get('b'), 2);
  assert.equal(cache.bytes, 60);

  cache.set('huge', 3, 101);
  assert.equal(cache.get('huge'), undefined);
  assert.equal(cache.bytes, 60);
});

test('LRU delete and clear reset byte accounting', () => {
  const cache = new LruCache({ maxEntries: 10, maxBytes: 100 });
  cache.set('a', 1, 30);
  cache.set('b', 2, 40);
  assert.equal(cache.bytes, 70);
  assert.equal(cache.delete('a'), true);
  assert.equal(cache.bytes, 40);
  cache.clear();
  assert.equal(cache.size, 0);
  assert.equal(cache.bytes, 0);
});
