import fs from 'node:fs';
import path from 'node:path';

const CATEGORY_SEGMENT_RE = /^[a-z0-9](?:[a-z0-9-]{0,31})$/;

function assertCategorySegment(category) {
  if (typeof category !== 'string' || !CATEGORY_SEGMENT_RE.test(category)) {
    throw new Error(`invalid category segment: ${String(category)}`);
  }
}

async function writeAtomic(target, bytes) {
  const dir = path.dirname(target);
  await fs.promises.mkdir(dir, { recursive: true });
  const nonce = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}`;
  const tmp = path.join(dir, `.${path.basename(target)}.${nonce}.tmp`);
  await fs.promises.writeFile(tmp, bytes, { mode: 0o600 });
  await fs.promises.rename(tmp, target);
}

/**
 * File storage for raw .eml messages.
 *
 * All paths stored in the database are relative to `root`, so the data
 * directory can be moved or mounted at a different location.
 */
export class Storage {
  constructor(root) {
    this.root = path.resolve(root);
    this.mailRoot = path.join(this.root, 'mail');
    this.tmpRoot = path.join(this.root, 'tmp');
  }

  ensure() {
    fs.mkdirSync(this.mailRoot, { recursive: true });
    fs.mkdirSync(this.tmpRoot, { recursive: true });
  }

  tempPath(rawHash) {
    return path.join(this.tmpRoot, `${rawHash}.eml`);
  }

  async writeTemp(rawHash, bytes) {
    this.ensure();
    const target = this.tempPath(rawHash);
    await writeAtomic(target, bytes);
    return target;
  }

  async deleteTemp(rawHash) {
    await fs.promises.rm(this.tempPath(rawHash), { force: true });
  }

  /**
   * Build a relative storage path:
   * mail/<category>/<yyyy>/<mm>/<contentHash>.eml
   * Directories use UTC to stay stable across server time zones.
   */
  relativePathFor(category, timestampMs, contentHash) {
    assertCategorySegment(category);
    if (!/^[a-f0-9]{64}$/.test(contentHash)) {
      throw new Error('content hash must be a sha256 hex string');
    }
    const date = new Date(timestampMs);
    if (Number.isNaN(date.getTime())) throw new Error('invalid timestamp');
    const year = String(date.getUTCFullYear());
    const month = String(date.getUTCMonth() + 1).padStart(2, '0');
    return ['mail', category, year, month, `${contentHash}.eml`].join('/');
  }

  /**
   * Convert a stored relative path to an absolute path under this storage root.
   * Rejects absolute paths, traversal and anything outside the root.
   */
  resolveRelative(relPath) {
    if (typeof relPath !== 'string' || relPath.length === 0) {
      throw new Error('storage path is empty');
    }
    if (path.isAbsolute(relPath) || relPath.startsWith('\\')) {
      throw new Error('storage path must be relative');
    }
    const normalized = relPath.replace(/\\/g, '/');
    if (normalized.split('/').includes('..')) {
      throw new Error('storage path must not traverse');
    }
    const abs = path.resolve(this.root, normalized);
    const prefix = this.root.endsWith(path.sep) ? this.root : this.root + path.sep;
    if (!abs.startsWith(prefix)) {
      throw new Error('storage path escapes the data root');
    }
    return abs;
  }

  async readRelative(relPath) {
    return fs.promises.readFile(this.resolveRelative(relPath));
  }

  async writeRelative(relPath, bytes) {
    const abs = this.resolveRelative(relPath);
    await writeAtomic(abs, bytes);
    return abs;
  }

  async deleteRelative(relPath) {
    const abs = this.resolveRelative(relPath);
    await fs.promises.rm(abs, { force: true });
  }
}
