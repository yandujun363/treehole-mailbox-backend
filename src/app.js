import { LruCache } from './cache.js';
import { toBytes } from './canonical.js';
import { bearerMatches, readBody, readJson, sendBuffer, sendError, sendJson } from './http.js';
import { rawHeadersText, textToHtml } from './parse.js';
import { parseEmailInWorker } from './parser.js';
import { normalizeCategoryName, UNCATEGORIZED } from './segments.js';

const RESERVED_FOLDERS = new Set(['inbox', 'all']);

function formatSender(name, address) {
  if (name && address) return `${name} <${address}>`;
  return address || name || '';
}

function displayFolderName(name) {
  return name === UNCATEGORIZED ? '未分类' : name;
}

export function createApp({ config, store, storage, ingestor, logger }) {
  const viewCache = new LruCache({
    maxEntries: config.viewCacheEntries,
    maxBytes: config.viewCacheBytes,
  });

  const getEmailView = async (row) => {
    const cached = viewCache.get(row.id);
    if (cached) return cached;
    const raw = await storage.readRelative(row.storage_path);
    const view = await parseEmailInWorker('view', raw, {
      timeoutMs: config.parseTimeoutMs,
    });
    viewCache.set(row.id, view, raw.length);
    return view;
  };

  const mailboxView = () => {
    const raw = store.getMeta(`mailbox:${config.mailboxId}:settings`);
    let settings;
    if (raw) {
      try {
        settings = JSON.parse(raw);
      } catch {
        settings = undefined;
      }
    }
    return {
      id: config.mailboxId,
      email: config.mailboxEmail,
      name: config.mailboxName,
      ...(settings !== undefined ? { settings } : {}),
    };
  };

  const mapRow = (row) => ({
    id: row.id,
    thread_id: null,
    folder_id: row.category,
    subject: row.subject || '',
    sender: formatSender(row.from_name, row.from_addr),
    recipient: row.to_addr || config.mailboxEmail,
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

    try {
      if (method === 'GET' && pathname === '/api/v1/health') {
        return sendJson(res, 200, { ok: true });
      }

      const ingestPaths = new Set([
        '/api/v1/ingest',
        `/api/v1/mailboxes/${encodeURIComponent(config.mailboxId)}/ingest`,
      ]);
      if (method === 'POST' && ingestPaths.has(pathname)) {
        if (!bearerMatches(req, config.ingestToken)) {
          return sendError(res, 401, 'unauthorized');
        }
        const raw = await readBody(req, config.maxRawBytes);
        if (raw.length === 0) return sendError(res, 400, 'empty message body');
        const requestedCategory =
          typeof req.headers['x-category'] === 'string' ? req.headers['x-category'] : '';
        const result = ingestor.ingest({
          raw,
          requestedCategory,
          mailboxId: config.mailboxId,
        });
        return sendJson(res, 202, {
          accepted: true,
          id: result.id,
          duplicate: result.duplicate,
          status: result.status,
        });
      }

      if (method === 'GET' && pathname === '/api/v1/config') {
        if (!authRead()) return;
        return sendJson(res, 200, {
          domains: [config.domain],
          emailAddresses: [config.mailboxEmail],
          mailboxId: config.mailboxId,
        });
      }

      if (method === 'GET' && pathname === '/api/v1/mailboxes') {
        if (!authRead()) return;
        return sendJson(res, 200, [mailboxView()]);
      }

      let match = /^\/api\/v1\/mailboxes\/([^/]+)$/.exec(pathname);
      if (match) {
        if (!authRead()) return;
        const id = decodeURIComponent(match[1]);
        if (id !== config.mailboxId) return sendError(res, 404, 'mailbox not found');
        if (method === 'GET') return sendJson(res, 200, mailboxView());
        if (method === 'PUT') {
          const body = await readJson(req);
          const settings =
            body && typeof body === 'object' && 'settings' in body ? body.settings : body;
          store.setMeta(
            `mailbox:${config.mailboxId}:settings`,
            JSON.stringify(settings ?? null),
          );
          return sendJson(res, 200, mailboxView());
        }
        return sendError(res, 405, 'method not allowed');
      }

      match = /^\/api\/v1\/mailboxes\/([^/]+)\/folders$/.exec(pathname);
      if (match) {
        if (!authRead()) return;
        const id = decodeURIComponent(match[1]);
        if (id !== config.mailboxId) return sendError(res, 404, 'mailbox not found');

        if (method === 'GET') {
          const counts = new Map(
            store.folderCounts(id).map((row) => [row.category, row]),
          );
          const folders = store.listCategories().map((category) => {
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
          if (store.categoryExists(name)) {
            return sendError(res, 409, 'category already exists');
          }
          store.addCategory(name);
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
        const id = decodeURIComponent(match[1]);
        const name = decodeURIComponent(match[2]).toLowerCase();
        if (id !== config.mailboxId) return sendError(res, 404, 'mailbox not found');
        if (method !== 'DELETE') return sendError(res, 405, 'method not allowed');
        if (name === UNCATEGORIZED) {
          return sendError(res, 400, 'uncategorized category cannot be removed');
        }
        if (!store.categoryExists(name)) {
          return sendError(res, 404, 'category not found');
        }
        if (store.countByCategory(name) > 0) {
          return sendError(res, 409, 'category is not empty');
        }
        store.removeCategory(name);
        res.writeHead(204);
        res.end();
        return;
      }

      match = /^\/api\/v1\/mailboxes\/([^/]+)\/(?:emails|search)$/.exec(pathname);
      if (match && method === 'GET') {
        if (!authRead()) return;
        const id = decodeURIComponent(match[1]);
        if (id !== config.mailboxId) return sendError(res, 404, 'mailbox not found');

        const folder = (url.searchParams.get('folder') || 'inbox').trim().toLowerCase();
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
          mailboxId: id,
          category: folder,
          search,
          archivedOnly,
          limit,
          offset: (page - 1) * limit,
        });
        const totalCount = store.countMessages({
          mailboxId: id,
          category: folder,
          search,
          archivedOnly,
        });
        return sendJson(res, 200, {
          emails: rows.map(mapRow),
          totalCount,
          page,
          limit,
        });
      }

      match = /^\/api\/v1\/mailboxes\/([^/]+)\/emails\/([^/]+)$/.exec(pathname);
      if (match) {
        if (!authRead()) return;
        const id = decodeURIComponent(match[1]);
        const emailId = decodeURIComponent(match[2]);
        if (id !== config.mailboxId) return sendError(res, 404, 'mailbox not found');
        const row = loadIndexedRow(id, emailId);
        if (!row) return sendError(res, 404, 'email not found');

        if (method === 'GET') {
          const view = await getEmailView(row);
          return sendJson(res, 200, {
            ...mapRow(row),
            body: view.html || textToHtml(view.text),
            text: view.text,
            html: view.html,
            attachments: view.attachments,
            raw_headers: rawHeadersText(view.parsed.headers),
            headers: view.parsed.headers,
            header_lines: view.parsed.headerLines,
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
          const fresh = loadIndexedRow(id, emailId);
          return sendJson(res, 200, mapRow(fresh));
        }

        if (method === 'DELETE') {
          if (!row.archived_at) {
            return sendError(
              res,
              409,
              'email must be archived before deletion',
            );
          }
          if (row.storage_path) {
            await storage.deleteRelative(row.storage_path);
          }
          store.deleteMessage(emailId);
          viewCache.delete(emailId);
          res.writeHead(204);
          res.end();
          return;
        }

        return sendError(res, 405, 'method not allowed');
      }

      match = /^\/api\/v1\/mailboxes\/([^/]+)\/emails\/([^/]+)\/(archive|unarchive)$/.exec(
        pathname,
      );
      if (match && method === 'POST') {
        if (!authRead()) return;
        const id = decodeURIComponent(match[1]);
        const emailId = decodeURIComponent(match[2]);
        const action = match[3];
        if (id !== config.mailboxId) return sendError(res, 404, 'mailbox not found');
        const row = store.findById(emailId);
        if (!row || row.mailbox_id !== id || row.status !== 'indexed') {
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
        const id = decodeURIComponent(match[1]);
        const emailId = decodeURIComponent(match[2]);
        if (id !== config.mailboxId) return sendError(res, 404, 'mailbox not found');
        const row = loadIndexedRow(id, emailId);
        if (!row) return sendError(res, 404, 'email not found');
        const raw = await storage.readRelative(row.storage_path);
        return sendBuffer(res, 200, raw, {
          'Content-Type': 'message/rfc822',
          'Content-Disposition': `attachment; filename="${row.id}.eml"`,
        });
      }

      match = /^\/api\/v1\/mailboxes\/([^/]+)\/emails\/([^/]+)\/headers$/.exec(pathname);
      if (match && method === 'GET') {
        if (!authRead()) return;
        const id = decodeURIComponent(match[1]);
        const emailId = decodeURIComponent(match[2]);
        if (id !== config.mailboxId) return sendError(res, 404, 'mailbox not found');
        const row = loadIndexedRow(id, emailId);
        if (!row) return sendError(res, 404, 'email not found');
        const view = await getEmailView(row);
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
          headers: view.parsed.headers,
          header_lines: view.parsed.headerLines,
        });
      }

      match = /^\/api\/v1\/mailboxes\/([^/]+)\/emails\/([^/]+)\/attachments\/([^/]+)$/.exec(
        pathname,
      );
      if (match && method === 'GET') {
        if (!authRead()) return;
        const id = decodeURIComponent(match[1]);
        const emailId = decodeURIComponent(match[2]);
        const attachmentId = decodeURIComponent(match[3]);
        if (id !== config.mailboxId) return sendError(res, 404, 'mailbox not found');
        const row = loadIndexedRow(id, emailId);
        if (!row) return sendError(res, 404, 'email not found');
        const view = await getEmailView(row);
        const index = view.attachments.findIndex((item) => item.id === attachmentId);
        if (index < 0) return sendError(res, 404, 'attachment not found');
        const meta = view.attachments[index];
        const bytes = toBytes(view.parsed.attachments[index].content);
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
