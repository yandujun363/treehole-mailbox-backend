import crypto from 'node:crypto';
import fs from 'node:fs';
import { sha256Hex } from './hash.js';
import { parseEmailInWorker } from './parser.js';
import { resolveCategory } from './segments.js';
import { materializeView } from './view.js';

function isUniqueViolation(error) {
  return /UNIQUE constraint failed/i.test(String(error?.message || ''));
}

function clipRequestedCategory(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, 64) : null;
}

/**
 * Accepts raw messages, stores them durably on disk and indexes them in the
 * background. The HTTP request only waits for the pending row and raw hash
 * reservation; MIME parsing, annex extraction and indexing happen after 202.
 */
export class Ingestor {
  constructor({ config, store, storage, logger }) {
    this.config = config;
    this.store = store;
    this.storage = storage;
    this.logger = logger;
    this.queue = [];
    this.draining = false;
  }

  ingest({ raw, requestedCategory, mailboxId }) {
    const rawHash = sha256Hex(raw);
    const existing = this.store.findByRawHash(mailboxId, rawHash);
    if (existing) {
      return { id: existing.id, duplicate: true, status: existing.status };
    }

    const known = new Set(
      this.store.listCategories(mailboxId).map((row) => row.name),
    );
    const { category } = resolveCategory(requestedCategory, known);
    const id = crypto.randomUUID();
    const now = Date.now();

    try {
      this.store.insertPending({
        id,
        mailboxId,
        category,
        requestedCategory: clipRequestedCategory(requestedCategory),
        rawHash,
        receivedAt: now,
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        const row = this.store.findByRawHash(mailboxId, rawHash);
        return {
          id: row?.id ?? null,
          duplicate: true,
          status: row?.status ?? 'pending',
        };
      }
      throw error;
    }

    // The pending row and (mailbox_id, raw_hash) unique constraint already
    // occupy the dedup slot. Persisting the temporary file and parsing can
    // safely happen after the HTTP response.
    this.persistAndProcess(id, mailboxId, rawHash, raw);
    return { id, duplicate: false, status: 'pending' };
  }

  persistAndProcess(id, mailboxId, rawHash, raw) {
    this.storage
      .writeTemp(mailboxId, rawHash, raw)
      .then(() => this.enqueue(id))
      .catch((error) => {
        this.logger.error(
          `writing temp file for ${id} failed: ${error.stack || error}`,
        );
        try {
          this.store.markFailed(id, `temp write failed: ${error?.message || error}`);
        } catch (secondary) {
          this.logger.error(`markFailed ${id} failed: ${secondary.message}`);
        }
      });
  }

  enqueue(id) {
    this.queue.push(id);
    this.#drain();
  }

  #drain() {
    if (this.draining) return;
    this.draining = true;
    this.#run()
      .catch((error) => this.logger.error(`queue failure: ${error.stack || error}`))
      .finally(() => {
        this.draining = false;
        if (this.queue.length > 0) this.#drain();
      });
  }

  async #run() {
    while (this.queue.length > 0) {
      const id = this.queue.shift();
      try {
        await this.process(id);
      } catch (error) {
        this.logger.error(`processing ${id} failed: ${error.stack || error}`);
        try {
          this.store.markFailed(id, error?.message || String(error));
        } catch (secondary) {
          this.logger.error(`markFailed ${id} failed: ${secondary.message}`);
        }
      }
    }
  }

  async process(id) {
    const row = this.store.findById(id);
    if (!row || row.status !== 'pending') return;
    if (!this.config.mailboxByEmail.has(row.mailbox_id)) {
      this.store.markFailed(id, `unknown mailbox: ${row.mailbox_id}`);
      return;
    }

    const tempPath = this.storage.tempPath(row.mailbox_id, row.raw_hash);
    let raw;
    try {
      raw = await fs.promises.readFile(tempPath);
    } catch (error) {
      this.store.markFailed(
        id,
        `missing raw temp file: ${error?.code || error?.message}`,
      );
      return;
    }

    const summary = await parseEmailInWorker('index', raw, {
      timeoutMs: this.config.parseTimeoutMs,
      limits: {
        maxMailBytes: this.config.maxMailBytes,
        maxAttachments: this.config.maxAttachments,
        maxAttachmentBytes: this.config.maxAttachmentBytes,
      },
    });

    if (summary.trimmed) {
      this.logger.warn(
        `message ${id} attachments removed (${summary.trimReasons.join(', ')}); original attachments=${summary.originalAttachmentCount}, bytes=${summary.originalSize}`,
      );
    } else if (summary.trimReasons.length > 0) {
      this.logger.warn(
        `message ${id} exceeded limits (${summary.trimReasons.join(', ')}) but has no attachments`,
      );
    }

    const duplicate = this.store.findIndexedByContentHashAndCategory(
      row.mailbox_id,
      summary.contentHash,
      row.category,
    );
    if (duplicate) {
      this.store.markDuplicate(id);
      await this.storage.deleteTemp(row.mailbox_id, row.raw_hash);
      return;
    }

    const relPath = this.storage.relativePathFor(
      row.mailbox_id,
      row.category,
      row.received_at,
      summary.contentHash,
    );

    let storedRaw = raw;
    if (summary.trimmed) {
      if (!summary.trimmedRaw) {
        throw new Error('attachment trimming failed: missing trimmed message');
      }
      storedRaw = Buffer.from(summary.trimmedRaw);
    }

    // Parse once, persist the view, and write every attachment/inline image
    // to its content-addressed annex file. Later reads never re-extract them.
    const { view, annexEntries } = await materializeView(
      row,
      { ...summary.view, attachments: summary.attachments },
      { storage: this.storage },
    );

    await this.storage.writeRelative(relPath, storedRaw);
    try {
      this.store.markIndexedWithAnnex(
        id,
        row.mailbox_id,
        {
          contentHash: summary.contentHash,
          messageId: summary.messageId,
          fromAddr: summary.fromAddr,
          fromName: summary.fromName,
          toAddr: summary.toAddr,
          subject: summary.subject,
          dateHeader: summary.dateHeader,
          sentAt: summary.sentAt,
          snippet: summary.snippet,
          hasAttachments: summary.hasAttachments,
          attachmentCount: summary.attachmentCount,
          storagePath: relPath,
          sizeBytes: storedRaw.length,
          viewJson: JSON.stringify(view),
        },
        annexEntries,
      );
    } catch (error) {
      if (isUniqueViolation(error)) {
        this.store.markDuplicate(id);
        await this.storage.deleteTemp(row.mailbox_id, row.raw_hash);
        return;
      }
      throw error;
    }
    await this.storage.deleteTemp(row.mailbox_id, row.raw_hash);
  }

  async recover() {
    for (const row of this.store.listPending()) {
      if (fs.existsSync(this.storage.tempPath(row.mailbox_id, row.raw_hash))) {
        this.enqueue(row.id);
      } else {
        this.store.markFailed(row.id, 'missing raw temp file on startup');
      }
    }
  }
}
