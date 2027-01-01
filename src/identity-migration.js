import fs from 'node:fs';
import path from 'node:path';
import { normalizeEmail } from './config.js';
import { movePathInto } from './data-layout.js';
import { mailboxHash } from './hash.js';

function updateMailboxIdentity(db, { from, to, oldHash, newHash }) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(
      `UPDATE messages
          SET storage_path = replace(storage_path, ?, ?)
        WHERE mailbox_id = ? AND storage_path IS NOT NULL`,
    ).run(oldHash, newHash, from);
    db.prepare(
      `UPDATE messages
          SET view_json = replace(view_json, ?, ?)
        WHERE mailbox_id = ? AND view_json IS NOT NULL`,
    ).run(oldHash, newHash, from);
    db.prepare('UPDATE messages SET mailbox_id = ? WHERE mailbox_id = ?').run(
      to,
      from,
    );
    db.prepare('UPDATE categories SET mailbox_id = ? WHERE mailbox_id = ?').run(
      to,
      from,
    );
    db.prepare(
      `UPDATE annex
          SET path = replace(path, ?, ?)
        WHERE mailbox_id = ?`,
    ).run(oldHash, newHash, from);
    db.prepare('UPDATE annex SET mailbox_id = ? WHERE mailbox_id = ?').run(
      to,
      from,
    );
    db.prepare(
      `UPDATE message_annex
          SET path = replace(path, ?, ?)
        WHERE mailbox_id = ?`,
    ).run(oldHash, newHash, from);
    db.prepare(
      'UPDATE message_annex SET mailbox_id = ? WHERE mailbox_id = ?',
    ).run(to, from);
    db.prepare('UPDATE meta SET key = ? WHERE key = ?').run(
      `mailbox:${to}:settings`,
      `mailbox:${from}:settings`,
    );
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/**
 * Move legacy id-based mailboxes to email-based identities.
 * `mappings` is a list of `{ from, to }` where `from` is the old mailbox id
 * and `to` is the mailbox email address.
 */
export function migrateMailboxIdentities({ db, dataDir, mappings, logger }) {
  const results = [];
  for (const mapping of mappings) {
    const from = String(mapping?.from ?? '').trim();
    const to = normalizeEmail(mapping?.to);
    if (!from) {
      throw new Error('identity migration requires a previous mailbox id');
    }
    if (from === to) {
      results.push({ from, to, moved: false });
      continue;
    }

    const oldHash = mailboxHash(from);
    const newHash = mailboxHash(to);
    const oldDir = path.join(dataDir, oldHash);
    const newDir = path.join(dataDir, newHash);
    let moved = false;
    if (fs.existsSync(oldDir)) {
      movePathInto(oldDir, newDir);
      moved = true;
    }
    updateMailboxIdentity(db, { from, to, oldHash, newHash });
    logger.info(
      `mailbox identity: ${from} -> ${to} (data ${moved ? 'moved' : 'not found'})`,
    );
    results.push({ from, to, moved });
  }
  return results;
}
