#!/usr/bin/env node
/**
 * Move the legacy single-mailbox data directory into the per-mailbox layout
 * and backfill persisted views + annex files for existing messages.
 *
 * Usage:
 *   npm run migrate:data
 *   npm run migrate:data -- --mailbox <email>
 *   npm run migrate:data -- --no-backfill
 */
import { loadConfig, ensureDataDirs } from '../src/config.js';
import { openDatabase, Store } from '../src/db.js';
import { createStorage } from '../src/storage.js';
import { migrateLegacyDataLayout } from '../src/data-layout.js';
import { ensureStoredView } from '../src/view.js';
import { logger } from '../src/logger.js';

function parseArgs(argv) {
  const args = { mailbox: null, backfill: true };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--mailbox') {
      args.mailbox = argv[index + 1] || null;
      index += 1;
    } else if (arg.startsWith('--mailbox=')) {
      args.mailbox = arg.slice('--mailbox='.length) || null;
    } else if (arg === '--no-backfill') {
      args.backfill = false;
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/migrate-data.js [--mailbox <email>] [--no-backfill]',
      );
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const config = loadConfig();
ensureDataDirs(config);

const selectedMailbox = args.mailbox ? config.findMailbox(args.mailbox) : null;
if (args.mailbox && !selectedMailbox) {
  logger.error(`unknown mailbox email: ${args.mailbox}`);
  process.exit(1);
}

let migration;
try {
  migration = migrateLegacyDataLayout({
    config,
    logger,
    mailboxEmail: selectedMailbox?.email,
  });
} catch (error) {
  logger.error(error?.message || String(error));
  process.exit(1);
}

const db = openDatabase(config.dbPath, {
  defaultMailboxEmail: selectedMailbox?.email || config.mailboxes[0].email,
});
const store = new Store(db);
for (const mailbox of config.mailboxes) {
  store.seedCategories(mailbox.email, mailbox.categories);
}
const storage = createStorage(config);
storage.ensure(config.mailboxes.map((mailbox) => mailbox.email));

let backfilled = 0;
let failed = 0;
if (args.backfill) {
  const rows = store.listIndexedWithoutView();
  if (rows.length > 0) {
    logger.info(
      `backfilling ${rows.length} message(s): parse once, write annex files and store the view`,
    );
  }
  for (const row of rows) {
    if (!config.mailboxByEmail.has(row.mailbox_id)) {
      logger.warn(`skipping ${row.id}: unknown mailbox ${row.mailbox_id}`);
      failed += 1;
      continue;
    }
    try {
      await ensureStoredView(row, { config, store, storage });
      backfilled += 1;
      if (backfilled % 100 === 0) {
        logger.info(`backfilled ${backfilled}/${rows.length}`);
      }
    } catch (error) {
      failed += 1;
      logger.error(
        `backfill ${row.id} failed: ${error?.stack || error?.message || error}`,
      );
    }
  }
}

logger.info(
  `migration finished: layout=${migration.migrated ? 'moved' : 'unchanged'}, ` +
    `backfilled=${backfilled}, failed=${failed}`,
);
db.close();
if (failed > 0) process.exitCode = 1;
