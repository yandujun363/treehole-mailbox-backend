import fs from 'node:fs';
import path from 'node:path';
import { mailboxHash } from './hash.js';

const CATEGORY_SEGMENT_RE = /^[a-z0-9](?:[a-z0-9-]{0,31})$/;
const HASH_RE = /^[a-f0-9]{64}$/;
const EXTENSION_RE = /^[a-z0-9]{1,10}$/;

function assertCategorySegment(category) {
  if (typeof category !== 'string' || !CATEGORY_SEGMENT_RE.test(category)) {
    throw new Error(`invalid category segment: ${String(category)}`);
  }
}

function assertMailboxId(mailboxId) {
  if (typeof mailboxId !== 'string' || mailboxId.length === 0) {
    throw new Error('mailbox id is required');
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

function dateParts(timestampMs) {
  const date = new Date(timestampMs);
  if (Number.isNaN(date.getTime())) throw new Error('invalid timestamp');
  return [
    String(date.getUTCFullYear()),
    String(date.getUTCMonth() + 1).padStart(2, '0'),
  ];
}

/**
 * File storage for raw .eml messages and pre-extracted annex files.
 *
 * Layout:
 *   <data>/<mailboxHash>/mail/<category>/<yyyy>/<mm>/<contentHash>.eml
 *   <data>/<mailboxHash>/annex/<category>/<yyyy>/<mm>/<attachmentHash>.<ext>
 *   <data>/<mailboxHash>/tmp/<rawHash>.eml
 *
 * All paths stored in the database are relative to `root`, so the data
 * directory can be moved or mounted at a different location.
 */
export class Storage {
  constructor(root) {
    this.root = path.resolve(root);
  }

  mailboxRoot(mailboxId) {
    assertMailboxId(mailboxId);
    return path.join(this.root, mailboxHash(mailboxId));
  }

  mailRoot(mailboxId) {
    return path.join(this.mailboxRoot(mailboxId), 'mail');
  }

  annexRoot(mailboxId) {
    return path.join(this.mailboxRoot(mailboxId), 'annex');
  }

  tmpRoot(mailboxId) {
    return path.join(this.mailboxRoot(mailboxId), 'tmp');
  }

  /**
   * Create the data root and the per-mailbox directories.
   * @param {string[]} mailboxIds
   */
  ensure(mailboxIds = []) {
    fs.mkdirSync(this.root, { recursive: true });
    for (const mailboxId of mailboxIds) {
      for (const dir of [
        this.mailRoot(mailboxId),
        this.annexRoot(mailboxId),
        this.tmpRoot(mailboxId),
      ]) {
        fs.mkdirSync(dir, { recursive: true });
      }
    }
  }

  tempPath(mailboxId, rawHash) {
    if (!HASH_RE.test(String(rawHash))) {
      throw new Error('raw hash must be a sha256 hex string');
    }
    return path.join(this.tmpRoot(mailboxId), `${rawHash}.eml`);
  }

  async writeTemp(mailboxId, rawHash, bytes) {
    this.ensure([mailboxId]);
    const target = this.tempPath(mailboxId, rawHash);
    await writeAtomic(target, bytes);
    return target;
  }

  async deleteTemp(mailboxId, rawHash) {
    await fs.promises.rm(this.tempPath(mailboxId, rawHash), { force: true });
  }

  /**
   * Build a relative storage path:
   * <mailboxHash>/mail/<category>/<yyyy>/<mm>/<contentHash>.eml
   * Directories use UTC to stay stable across server time zones.
   */
  relativePathFor(mailboxId, category, timestampMs, contentHash) {
    assertMailboxId(mailboxId);
    assertCategorySegment(category);
    if (!HASH_RE.test(String(contentHash))) {
      throw new Error('content hash must be a sha256 hex string');
    }
    const [year, month] = dateParts(timestampMs);
    return [
      mailboxHash(mailboxId),
      'mail',
      category,
      year,
      month,
      `${contentHash}.eml`,
    ].join('/');
  }

  /**
   * Build a relative annex path:
   * <mailboxHash>/annex/<category>/<yyyy>/<mm>/<attachmentHash>.<ext>
   */
  annexPathFor(mailboxId, category, timestampMs, attachmentHash, extension) {
    assertMailboxId(mailboxId);
    assertCategorySegment(category);
    if (!HASH_RE.test(String(attachmentHash))) {
      throw new Error('attachment hash must be a sha256 hex string');
    }
    const ext = String(extension || 'bin').toLowerCase();
    if (!EXTENSION_RE.test(ext)) {
      throw new Error(`invalid annex extension: ${String(extension)}`);
    }
    const [year, month] = dateParts(timestampMs);
    return [
      mailboxHash(mailboxId),
      'annex',
      category,
      year,
      month,
      `${attachmentHash}.${ext}`,
    ].join('/');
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
