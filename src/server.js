import http from 'node:http';
import { loadConfig, ensureDataDirs } from './config.js';
import { openDatabase, Store } from './db.js';
import { Storage } from './storage.js';
import { Ingestor } from './ingestor.js';
import { createApp } from './app.js';
import { logger } from './logger.js';

const config = loadConfig();
ensureDataDirs(config);

const db = openDatabase(config.dbPath);
const store = new Store(db);
store.seedCategories(config.categories);

const storage = new Storage(config.dataDir);
storage.ensure();

const ingestor = new Ingestor({ config, store, storage, logger });
await ingestor.recover();

const app = createApp({ config, store, storage, ingestor, logger });
const server = http.createServer(app);

server.listen(config.port, config.host, () => {
  logger.info(`treehole mailbox backend listening on http://${config.host}:${config.port}`);
  logger.info(`data dir: ${config.dataDir}`);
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
