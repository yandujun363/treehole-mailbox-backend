/**
 * Small in-memory LRU cache. `bytes` is a caller-supplied weight (for email
 * views we use the size of the raw .eml).
 */
export class LruCache {
  constructor({ maxEntries = 32, maxBytes = 64 * 1024 * 1024 } = {}) {
    this.maxEntries = Math.max(0, Number(maxEntries) || 0);
    this.maxBytes = Math.max(0, Number(maxBytes) || 0);
    this.entries = new Map();
    this.totalBytes = 0;
  }

  get size() {
    return this.entries.size;
  }

  get bytes() {
    return this.totalBytes;
  }

  get(key) {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    // Refresh recency.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key, value, bytes) {
    const weight = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
    if (this.maxEntries <= 0 || this.maxBytes <= 0 || weight > this.maxBytes) {
      this.delete(key);
      return;
    }

    const existing = this.entries.get(key);
    if (existing) {
      this.entries.delete(key);
      this.totalBytes -= existing.bytes;
    }

    this.entries.set(key, { value, bytes: weight });
    this.totalBytes += weight;

    while (
      this.entries.size > this.maxEntries ||
      this.totalBytes > this.maxBytes
    ) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.delete(oldestKey);
    }
  }

  delete(key) {
    const entry = this.entries.get(key);
    if (!entry) return false;
    this.entries.delete(key);
    this.totalBytes -= entry.bytes;
    return true;
  }

  clear() {
    this.entries.clear();
    this.totalBytes = 0;
  }
}
