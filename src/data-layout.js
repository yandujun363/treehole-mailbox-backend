import fs from 'node:fs';
import path from 'node:path';

/**
 * Move src into dest, merging directories. Files that already exist at the
 * destination are kept (content-addressed paths should be identical) and the
 * duplicate source file is discarded.
 */
function moveInto(src, dest) {
  if (!fs.existsSync(src)) return false;
  if (!fs.existsSync(dest)) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.renameSync(src, dest);
    return true;
  }
  const stat = fs.lstatSync(src);
  if (!stat.isDirectory()) {
    fs.rmSync(src, { force: true });
    return false;
  }
  fs.mkdirSync(dest, { recursive: true });
  let moved = false;
  for (const entry of fs.readdirSync(src)) {
    if (moveInto(path.join(src, entry), path.join(dest, entry))) moved = true;
  }
  try {
    fs.rmdirSync(src);
  } catch {
    // Directory not empty (a conflict was kept) — leave it for inspection.
  }
  return moved;
}

/**
 * Move the old single-mailbox layout into the new per-mailbox layout:
 *   data/mail -> data/<mailboxHash>/mail
 *   data/tmp  -> data/<mailboxHash>/tmp
 *
 * Refuses to guess when several mailboxes are configured and no default
 * mailbox is set; run `npm run migrate:data -- --mailbox <id>` instead.
 */
export function migrateLegacyDataLayout({ config, logger, mailboxId }) {
  const legacyMail = path.join(config.dataDir, 'mail');
  const legacyTmp = path.join(config.dataDir, 'tmp');
  if (!fs.existsSync(legacyMail) && !fs.existsSync(legacyTmp)) {
    return { migrated: false, moved: [] };
  }

  const targetId =
    mailboxId ||
    config.defaultMailboxId ||
    (config.mailboxes.length === 1 ? config.mailboxes[0].id : null);
  if (!targetId) {
    throw new Error(
      'legacy data layout (data/mail) detected with multiple mailboxes; ' +
        'run "npm run migrate:data -- --mailbox <id>" to move it explicitly',
    );
  }

  const mailbox = config.mailboxById.get(targetId);
  if (!mailbox) {
    throw new Error(`unknown mailbox id: ${targetId}`);
  }
  const mailboxDir = path.join(config.dataDir, mailbox.hash);
  fs.mkdirSync(mailboxDir, { recursive: true });
  const moved = [];
  if (fs.existsSync(legacyMail)) {
    moveInto(legacyMail, path.join(mailboxDir, 'mail'));
    moved.push('mail');
  }
  if (fs.existsSync(legacyTmp)) {
    moveInto(legacyTmp, path.join(mailboxDir, 'tmp'));
    moved.push('tmp');
  }
  if (moved.length > 0) {
    logger.info(
      `migrated legacy data layout into mailbox "${mailbox.id}" (${moved.join(', ')})`,
    );
  }
  return { migrated: moved.length > 0, mailboxId: mailbox.id, moved };
}
