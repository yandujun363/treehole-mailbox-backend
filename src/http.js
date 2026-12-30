import { timingSafeEqual } from 'node:crypto';

export function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };

    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > limit) {
        const error = new Error('payload too large');
        error.status = 413;
        fail(error);
        req.resume();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });

    req.on('error', (error) => fail(error));
  });
}

export async function readJson(req, limit = 1024 * 1024) {
  const raw = await readBody(req, limit);
  if (raw.length === 0) return {};
  try {
    return JSON.parse(raw.toString('utf8'));
  } catch {
    const error = new Error('invalid JSON body');
    error.status = 400;
    throw error;
  }
}

export function sendJson(res, status, body) {
  const payload = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': payload.length,
  });
  res.end(payload);
}

export function sendError(res, status, message) {
  sendJson(res, status, { error: message });
}

export function sendBuffer(res, status, buffer, headers = {}) {
  const payload = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  res.writeHead(status, { 'Content-Length': payload.length, ...headers });
  res.end(payload);
}

export function bearerMatches(req, expectedToken) {
  if (!expectedToken) return true;
  const header = req.headers['authorization'];
  if (typeof header !== 'string') return false;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) return false;
  const provided = Buffer.from(match[1]);
  const expected = Buffer.from(expectedToken);
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(provided, expected);
}
