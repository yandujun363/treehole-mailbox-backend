import fs from 'node:fs';
import path from 'node:path';
import { mimeForExtension } from './annex.js';
import { toBytes } from './canonical.js';
import {
  bearerMatches,
  readBody,
  readJson,
  sendBuffer,
  sendError,
  sendJson,
} from './http.js';
import { rawHeadersText, textToHtml } from './parse.js';
import { parseEmailInWorker } from './parser.js';
import { normalizeCategoryName, UNCATEGORIZED } from './segments.js';
import { ensureStoredView } from './view.js';

const RESERVED_FOLDERS = new Set(['inbox', 'all']);

function formatSender(name, address) {
  if (name && address) return `${name} <${address}>`;
  return address || name || '';
}

function displayFolderName(name) {
  return name === UNCATEGORIZED ? '未分类' : name;
}

function annexUrlFor(config, relPath) {
  return `${config.annexUrlPrefix}/${relPath}`;
}

function publicAttachment(meta, config) {
  return {
    id: meta.id,
    filename: meta.filename,
    mimetype: meta.mimetype,
    size: meta.size,
    content_id: meta.content_id ?? null,
    disposition: meta.disposition ?? null,
    related: Boolean(meta.related),
    url: meta.path ? annexUrlFor(config, meta.path) : null,
  };
}

function rewriteCidReferences(html, attachments) {
  if (!html) return '';
  let result = html;
  for (const attachment of attachments) {
    if (!attachment.content_id || !attachment.url) continue;
    const cid = String(attachment.content_id).replace(/^<|>$/g, '');
    if (!cid) continue;
    const escaped = cid.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    result = result.replace(
      new RegExp(`cid:${escaped}`, 'gi'),
      () => attachment.url,
    );
  }
  return result;
}

function renderView(view, config) {
  const attachments = (view.attachments || []).map((attachment) =>
    publicAttachment(attachment, config),
  );
  const html = rewriteCidReferences(view.html || '', attachments);
  return {
    attachments,
    body: html || textToHtml(view.text),
  };
}

function isAnnexRelativePath(relPath, config) {
  const parts = String(relPath).split('/');
  if (parts.length < 6) return false;
  if (parts[1] !== 'annex') return false;
  const [mailboxHash] = parts;
  return config.mailboxes.some((mailbox) => mailbox.hash === mailboxHash);
}

export function createApp({ config, store, storage, ingestor, logger }) {
  const mailboxView = (mailbox) => {
    const raw = store.getMeta(`mailbox:${mailbox.id}:settings`);
    let settings;
    if (raw) {
      try {
        settings = JSON.parse(raw);
      } catch {
        settings = undefined;
      }
    }
    return {
      id: mailbox.id,
      email: mailbox.email,
      name: mailbox.name,
      ...(settings !== undefined ? { settings } : {}),
    };
  };

  const mapRow = (row, mailbox) => ({
    id: row.id,
    thread_id: null,
    folder_id: row.category,
    subject: row.subject || '',
    sender: formatSender(row.from_name, row.from_addr),
    recipient: row.to_addr || mailbox.email,
    cc: '',
    bcc: '',
    date: row.date_header || new Date(row.received_at).toISOString(),
    received_at: row.received_at,
    read: Boolean(row.read),
    starred: Boolean(row.starred),
    body: null,
    snippet: row.snippet || '',
    message_id: row.message_id || null,
    raw_headers: null,
    attachments: [],
    has_attachments: Boolean(row.has_attachments),
    attachment_count: row.attachment_count ?? 0,
    category: row.category,
    requested_category: row.requested_category || null,
    archived: Boolean(row.archived_at),
  });

  const loadIndexedRow = (mailboxId, emailId) => {
    const row = store.findById(emailId);
    if (!row) return null;
    if (row.mailbox_id !== mailboxId) return null;
    if (row.status !== 'indexed') return null;
    return row;
  };

  return async function handler(req, res) {
    res.setHeader('Access-Control-Allow-Origin', config.corsOrigin);
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Authorization, Content-Type, X-Category, X-Mailbox-Id',
    );
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname;
    const method = req.method;

    const authRead = () => {
      if (bearerMatches(req, config.readToken)) return true;
      sendError(res, 401, 'unauthorized');
      return false;
    };

    const ingestInto = async (mailbox) => {
      if (!bearerMatches(req, config.ingestToken)) {
        return sendError(res, 401, 'unauthorized');
      }
      const raw = await readBody(req, config.maxRawBytes);
      if (raw.length === 0) return sendError(res, 400, 'empty message body');
      const requestedCategory =
        typeof req.headers['x-category'] === 'string'
          ? req.headers['x-category']
          : '';
      const result = ingestor.ingest({
        raw,
        requestedCategory,
        mailboxId: mailbox.id,
      });
      return sendJson(res, 202, {
        accepted: true,
        id: result.id,
        duplicate: result.duplicate,
        status: result.status,
        mailbox_id: mailbox.id,
      });
    };

    try {
      if (method === 'GET' && pathname === '/api/v1/health') {
        return sendJson(res, 200, { ok: true });
      }

      // Static annex files. nginx can intercept this prefix with `alias` to
      // serve the same paths directly from disk; the backend route keeps a
      // non-nginx deployment working (and still requires the read token).
      if (
        method === 'GET' &&
        config.filesServePrefix &&
        pathname.startsWith(`${config.filesServePrefix}/`)
      ) {
        if (!authRead()) return;
        let relPath;
        try {
          relPath = decodeURIComponent(
            pathname.slice(config.filesServePrefix.length + 1),
          );
        } catch {
          return sendError(res, 400, 'invalid file path');
        }
        if (!isAnnexRelativePath(relPath, config)) {
          return sendError(res, 404, 'not found');
        }
        let absolute;
        try {
          absolute = storage.resolveRelative(relPath);
        } catch {
          return sendError(res, 404, 'not found');
        }
        let bytes;
        try {
          bytes = await fs.promises.readFile(absolute);
        } catch (error) {
          if (error?.code === 'ENOENT') return sendError(res, 404, 'not found');
          throw error;
        }
        const extension = path.extname(relPath).slice(1).toLowerCase();
        return sendBuffer(res, 200, bytes, {
          'Content-Type': mimeForExtension(extension),
          'Content-Disposition': 'inline',
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'private, max-age=31536000, immutable',
        });
      }

      if (method === 'POST' && pathname === '/api/v1/ingest') {
        const headerMailbox =
          typeof req.headers['x-mailbox-id'] === 'string'
            ? req.headers['x-mailbox-id'].trim()
            : '';
        let mailbox;
        if (headerMailbox) {
          mailbox = config.mailboxById.get(headerMailbox);
          if (!mailbox) return sendError(res, 404, 'mailbox not found');
        } else if (config.defaultMailboxId) {
          mailbox = config.mailboxById.get(config.defaultMailboxId);
        }
        if (!mailbox) return sendError(res, 400, 'mailbox id required');
        return await ingestInto(mailbox);
      }

      const ingestMatch = /^\/api\/v1\/mailboxes\/([^/]+)\/ingest$/.exec(pathname);
      if (method === 'POST' && ingestMatch) {
        const mailbox = config.mailboxById.get(decodeURIComponent(ingestMatch[1]));
        if (!mailbox) return sendError(res, 404, 'mailbox not found');
        return await ingestInto(mailbox);
      }

      if (method === 'GET' && pathname === '/api/v1/config') {
        if (!authRead()) return;
        const domains = [...new Set(config.mailboxes.map((mailbox) => mailbox.domain))];
        return sendJson(res, 200, {
          domains,
          emailAddresses: config.mailboxes.map((mailbox) => mailbox.email),
          mailboxId: config.defaultMailboxId,
          mailboxes: config.mailboxes.map(({ id, email, name }) => ({
            id,
            email,
            name,
          })),
        });
      }

      if (method === 'GET' && pathname === '/api/v1/mailboxes') {
        if (!authRead()) return;
        return sendJson(res, 200, config.mailboxes.map(mailboxView));
      }

      let match = /^\/api\/v1\/mailboxes\/([^/]+)$/.exec(pathname);
      if (match) {
        if (!authRead()) return;
        const mailbox = config.mailboxById.get(decodeURIComponent(match[1]));
        if (!mailbox) return sendError(res, 404, 'mailbox not found');
        if (method === 'GET') return sendJson(res, 200, mailboxView(mailbox));
        if (method === 'PUT') {
          const body = await readJson(req);
          const settings =
            body && typeof body === 'object' && 'settings' in body
              ? body.settings
              : body;
          store.setMeta(
            `mailbox:${mailbox.id}:settings`,
            JSON.stringify(settings ?? null),
          );
          return sendJson(res, 200, mailboxView(mailbox));
        }
        return sendError(res, 405, 'method not allowed');
      }

      match = /^\/api\/v1\/mailboxes\/([^/]+)\/folders$/.exec(pathname);
      if (match) {
        if (!authRead()) return;
        const mailbox = config.mailboxById.get(decodeURIComponent(match[1]));
        if (!mailbox) return sendError(res, 404, 'mailbox not found');

        if (method === 'GET') {
          const counts = new Map(
            store.folderCounts(mailbox.id).map((row) => [row.category, row]),
          );
          const folders = store.listCategories(mailbox.id).map((category) => {
            const count = counts.get(category.name) || { total: 0, unread: 0 };
            return {
              id: category.name,
              name: displayFolderName(category.name),
              unreadCount: Number(count.unread || 0),
              totalCount: Number(count.total || 0),
            };
          });
          return sendJson(res, 200, folders);
        }

        if (method === 'POST') {
          const body = await readJson(req);
          const name = normalizeCategoryName(body?.name);
          if (!name) return sendError(res, 400, 'invalid category name');
          if (RESERVED_FOLDERS.has(name)) {
            return sendError(res, 400, 'reserved category name');
          }
          if (store.categoryExists(mailbox.id, name)) {
            return sendError(res, 409, 'category already exists');
          }
          store.addCategory(mailbox.id, name);
          return sendJson(res, 201, {
            id: name,
            name: displayFolderName(name),
            unreadCount: 0,
            totalCount: 0,
          });
        }

        return sendError(res, 405, 'method not allowed');
      }

      match = /^\/api\/v1\/mailboxes\/([^/]+)\/folders\/([^/]+)$/.exec(pathname);
      if (match) {
        if (!authRead()) return;
        const mailbox = config.mailboxById.get(decodeURIComponent(match[1]));
        const name = decodeURIComponent(match[2]).toLowerCase();
        if (!mailbox) return sendError(res, 404, 'mailbox not found');
        if (method !== 'DELETE') return sendError(res, 405, 'method not allowed');
        if (name === UNCATEGORIZED) {
          return sendError(res, 400, 'uncategorized category cannot be removed');
        }
        if (!store.categoryExists(mailbox.id, name)) {
          return sendError(res, 404, 'category not found');
        }
        if (store.countByCategory(mailbox.id, name) > 0) {
          return sendError(res, 409, 'category is not empty');
        }
        store.removeCategory(mailbox.id, name);
        res.writeHead(204);
        res.end();
        return;
      }

      match = /^\/api\/v1\/mailboxes\/([^/]+)\/(?:emails|search)$/.exec(pathname);
      if (match && method === 'GET') {
        if (!authRead()) return;
        const mailbox = config.mailboxById.get(decodeURIComponent(match[1]));
        if (!mailbox) return sendError(res, 404, 'mailbox not found');

        const folder = (url.searchParams.get('folder') || 'inbox')
          .trim()
          .toLowerCase();
        const page = Math.max(1, Number(url.searchParams.get('page') || '1') || 1);
        const limit = Math.min(
          100,
          Math.max(1, Number(url.searchParams.get('limit') || '25') || 25),
        );
        const search = (
          url.searchParams.get('search') ||
          url.searchParams.get('q') ||
          ''
        ).trim();
        const archivedOnly = ['1', 'true'].includes(
          (url.searchParams.get('archived') || '').toLowerCase(),
        );

        const rows = store.listMessages({
          mailboxId: mailbox.id,
          category: folder,
          search,
          archivedOnly,
          limit,
          offset: (page - 1) * limit,
        });
        const totalCount = store.countMessages({
          mailboxId: mailbox.id,
          category: folder,
          search,
          archivedOnly,
        });
        return sendJson(res, 200, {
          emails: rows.map((row) => mapRow(row, mailbox)),
          totalCount,
          page,
          limit,
        });
      }

      match = /^\/api\/v1\/mailboxes\/([^/]+)\/emails\/([^/]+)$/.exec(pathname);
      if (match) {
        if (!authRead()) return;
        const mailbox = config.mailboxById.get(decodeURIComponent(match[1]));
        const emailId = decodeURIComponent(match[2]);
        if (!mailbox) return sendError(res, 404, 'mailbox not found');
        const row = loadIndexedRow(mailbox.id, emailId);
        if (!row) return sendError(res, 404, 'email not found');

        if (method === 'GET') {
          const view = await ensureStoredView(row, {
            config,
            store,
            storage,
          });
          const rendered = renderView(view, config);
          return sendJson(res, 200, {
            ...mapRow(row, mailbox),
            body: rendered.body,
            text: view.text,
            html: view.html,
            attachments: rendered.attachments,
            raw_headers: rawHeadersText(view.headers),
            headers: view.headers,
            header_lines: view.headerLines,
            size_bytes: row.size_bytes,
          });
        }

        if (method === 'PUT') {
          const body = await readJson(req);
          const patch = {};
          if (typeof body?.read === 'boolean') patch.read = body.read;
          if (typeof body?.starred === 'boolean') patch.starred = body.starred;
          if (Object.keys(patch).length === 0) {
            return sendError(res, 400, 'nothing to update');
          }
          store.updateFlags(emailId, patch);
          const fresh = loadIndexedRow(mailbox.id, emailId);
          return sendJson(res, 200, mapRow(fresh, mailbox));
        }

        if (method === 'DELETE') {
          if (!row.archived_at) {
            return sendError(res, 409, 'email must be archived before deletion');
          }
          const removed = store.deleteMessageCascade(emailId);
          if (!removed) return sendError(res, 404, 'email not found');
          if (removed.row.storage_path) {
            await storage.deleteRelative(removed.row.storage_path);
          }
          for (const annexPath of removed.orphanPaths) {
            await storage.deleteRelative(annexPath);
          }
          res.writeHead(204);
          res.end();
          return;
        }

        return sendError(res, 405, 'method not allowed');
      }

      match =
        /^\/api\/v1\/mailboxes\/([^/]+)\/emails\/([^/]+)\/(archive|unarchive)$/.exec(
          pathname,
        );
      if (match && method === 'POST') {
        if (!authRead()) return;
        const mailbox = config.mailboxById.get(decodeURIComponent(match[1]));
        const emailId = decodeURIComponent(match[2]);
        const action = match[3];
        if (!mailbox) return sendError(res, 404, 'mailbox not found');
        const row = store.findById(emailId);
        if (!row || row.mailbox_id !== mailbox.id || row.status !== 'indexed') {
          return sendError(res, 404, 'email not found');
        }
        if (action === 'archive') {
          if (!row.archived_at) store.archive(emailId);
        } else if (row.archived_at) {
          store.unarchive(emailId);
        }
        res.writeHead(204);
        res.end();
        return;
      }

      match = /^\/api\/v1\/mailboxes\/([^/]+)\/emails\/([^/]+)\/raw$/.exec(pathname);
      if (match && method === 'GET') {
        if (!authRead()) return;
        const mailbox = config.mailboxById.get(decodeURIComponent(match[1]));
        const emailId = decodeURIComponent(match[2]);
        if (!mailbox) return sendError(res, 404, 'mailbox not found');
        const row = loadIndexedRow(mailbox.id, emailId);
        if (!row) return sendError(res, 404, 'email not found');
        const raw = await storage.readRelative(row.storage_path);
        return sendBuffer(res, 200, raw, {
          'Content-Type': 'message/rfc822',
          'Content-Disposition': `attachment; filename="${row.id}.eml"`,
        });
      }

      match = /^\/api\/v1\/mailboxes\/([^/]+)\/emails\/([^/]+)\/headers$/.exec(
        pathname,
      );
      if (match && method === 'GET') {
        if (!authRead()) return;
        const mailbox = config.mailboxById.get(decodeURIComponent(match[1]));
        const emailId = decodeURIComponent(match[2]);
        if (!mailbox) return sendError(res, 404, 'mailbox not found');
        const row = loadIndexedRow(mailbox.id, emailId);
        if (!row) return sendError(res, 404, 'email not found');
        const view = await ensureStoredView(row, { config, store, storage });
        return sendJson(res, 200, {
          id: row.id,
          mailbox_id: row.mailbox_id,
          category: row.category,
          from: formatSender(row.from_name, row.from_addr),
          to: row.to_addr,
          subject: row.subject,
          date: row.date_header,
          message_id: row.message_id,
          received_at: row.received_at,
          size_bytes: row.size_bytes,
          headers: view.headers,
          header_lines: view.headerLines,
        });
      }

      match =
        /^\/api\/v1\/mailboxes\/([^/]+)\/emails\/([^/]+)\/attachments\/([^/]+)$/.exec(
          pathname,
        );
      if (match && method === 'GET') {
        if (!authRead()) return;
        const mailbox = config.mailboxById.get(decodeURIComponent(match[1]));
        const emailId = decodeURIComponent(match[2]);
        const attachmentId = decodeURIComponent(match[3]);
        if (!mailbox) return sendError(res, 404, 'mailbox not found');
        const row = loadIndexedRow(mailbox.id, emailId);
        if (!row) return sendError(res, 404, 'email not found');
        const view = await ensureStoredView(row, { config, store, storage });
        const index = view.attachments.findIndex(
          (item) => item.id === attachmentId,
        );
        if (index < 0) return sendError(res, 404, 'attachment not found');
        const meta = view.attachments[index];

        let bytes = null;
        if (meta.path) {
          try {
            bytes = await storage.readRelative(meta.path);
          } catch (error) {
            if (error?.code !== 'ENOENT') throw error;
          }
        }
        if (!bytes) {
          // Last-resort fallback for a manually removed annex file.
          const raw = await storage.readRelative(row.storage_path);
          const parsed = await parseEmailInWorker('view', raw, {
            timeoutMs: config.parseTimeoutMs,
          });
          const found = parsed.attachments.find((item) => item.id === attachmentId);
          if (!found) return sendError(res, 404, 'attachment not found');
          bytes = toBytes(found.content);
        }

        return sendBuffer(res, 200, bytes, {
          'Content-Type': meta.mimetype || 'application/octet-stream',
          'Content-Disposition': `${meta.disposition === 'inline' ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(meta.filename)}`,
        });
      }

      return sendError(res, 404, 'not found');
    } catch (error) {
      if (error && error.status) {
        return sendError(res, error.status, error.message);
      }
      logger.error(error?.stack || String(error));
      if (!res.headersSent) return sendError(res, 500, 'internal server error');
      res.end();
    }
  };
}
