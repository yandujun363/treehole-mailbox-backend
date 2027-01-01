import http from 'node:http';
import { loadConfig, ensureDataDirs } from './config.js';
import { openDatabase, Store } from './db.js';
import { Storage } from './storage.js';
import { Ingestor } from './ingestor.js';
import { createApp } from './app.js';
import { migrateLegacyDataLayout } from './data-layout.js';
import { logger } from './logger.js';

const config = loadConfig();
ensureDataDirs(config);

const db = openDatabase(config.dbPath, {
  defaultMailboxId: config.defaultMailboxId || config.mailboxId,
});
const store = new Store(db);
for (const mailbox of config.mailboxes) {
  store.seedCategories(mailbox.id, mailbox.categories);
}

try {
  migrateLegacyDataLayout({ config, logger });
} catch (error) {
  logger.error(error?.message || String(error));
  process.exit(1);
}

const storage = new Storage(config.dataDir);
storage.ensure(config.mailboxes.map((mailbox) => mailbox.id));

const ingestor = new Ingestor({ config, store, storage, logger });
await ingestor.recover();

const app = createApp({ config, store, storage, ingestor, logger });
const server = http.createServer(app);

server.listen(config.port, config.host, () => {
  logger.info(`treehole mailbox backend listening on http://${config.host}:${config.port}`);
  logger.info(`data dir: ${config.dataDir}`);
  logger.info(
    `mailboxes: ${config.mailboxes.map((mailbox) => `${mailbox.id} (${mailbox.hash.slice(0, 12)}…)`).join(', ')}`,
  );
  logger.info(`annex URL prefix: ${config.annexUrlPrefix}`);
  if (!config.ingestToken) {
    logger.warn(
      'TREEHOLE_INGEST_TOKEN is empty: /api/v1/ingest is unauthenticated (development only)',
    );
  }
  if (!config.readToken) {
    logger.warn(
      'TREEHOLE_READ_TOKEN is empty: the read API is unauthenticated (development only)',
    );
  }
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info(`received ${signal}, shutting down`);
  server.close(() => {
    try {
      db.close();
    } catch {
      // ignore
    }
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 5000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
