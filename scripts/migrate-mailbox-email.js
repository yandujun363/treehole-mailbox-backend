#!/usr/bin/env node
/**
 * Move legacy mailbox ids to email-based mailbox identities.
 *
 * Usage:
 *   npm run migrate:identity -- --from old-id --to mailbox@example.com
 *   npm run migrate:identity -- --map old-id=mailbox@example.com
 */
import { loadConfig, ensureDataDirs } from '../src/config.js';
import { openDatabase } from '../src/db.js';
import { migrateMailboxIdentities } from '../src/identity-migration.js';
import { logger } from '../src/logger.js';

function parseArgs(argv) {
  const mappings = [];
  let from = null;
  let to = null;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--map') {
      const value = argv[index + 1] || '';
      const separator = value.indexOf('=');
      if (separator <= 0 || separator === value.length - 1) {
        throw new Error(`invalid --map value: ${value}`);
      }
      mappings.push({
        from: value.slice(0, separator),
        to: value.slice(separator + 1),
      });
      index += 1;
    } else if (arg === '--from') {
      from = argv[index + 1] || null;
      index += 1;
    } else if (arg === '--to') {
      to = argv[index + 1] || null;
      index += 1;
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/migrate-mailbox-email.js --from <old-id> --to <email>',
      );
      console.log(
        '   or: node scripts/migrate-mailbox-email.js --map <old-id>=<email>',
      );
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (from || to) {
    if (!from || !to) {
      throw new Error('--from and --to must be used together');
    }
    mappings.push({ from, to });
  }
  if (mappings.length === 0) {
    throw new Error(
      'at least one mapping is required: --from <old-id> --to <email>',
    );
  }
  return mappings;
}

const mappings = parseArgs(process.argv.slice(2));
const config = loadConfig();
for (const mapping of mappings) {
  if (!config.findMailbox(mapping.to)) {
    throw new Error(
      `target mailbox is not configured: ${mapping.to} (update the mailbox configuration first)`,
    );
  }
}

const db = openDatabase(config.dbPath, {
  defaultMailboxEmail: config.mailboxes[0].email,
});
try {
  migrateMailboxIdentities({
    db,
    dataDir: config.dataDir,
    mappings,
    logger,
  });
  ensureDataDirs(config);
} finally {
  db.close();
}
