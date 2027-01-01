/**
 * Stateless Cloudflare Email Worker forwarder for treehole-mailbox-backend.
 *
 * It does not store or parse the message. It extracts `treehole+category`
 * from the recipient, validates the category format, applies a single simple
 * raw-size guard, and POSTs the raw MIME bytes to the backend. Attachment
 * limits and body-only trimming are intentionally handled by the backend.
 *
 * Configure with:
 *   INGEST_URL           backend ingest endpoint (variable)
 *   INGEST_TOKEN         shared secret (secret, never in source control)
 *   MAILBOX_ID           optional mailbox id sent as X-Mailbox-Id (multi-mailbox deployments)
 *   INGEST_TIMEOUT_MS    optional fetch timeout, default 20000
 *   MAX_RAW_BYTES        optional simple raw-size guard, default 26214400
 */

const CATEGORY_RE = /^[a-z0-9](?:[a-z0-9-]{0,31})$/;

export function extractCategory(recipient) {
  const local = String(recipient || '').split('@')[0] || '';
  const plus = local.indexOf('+');
  if (plus < 0) return '';
  const requested = local.slice(plus + 1).trim().toLowerCase();
  return CATEGORY_RE.test(requested) ? requested : '';
}

export default {
  async email(message, env, ctx) {
    const category = extractCategory(message.to);
    const mailboxId = String(env.MAILBOX_ID || '').trim();
    const maxRawBytes = Number(env.MAX_RAW_BYTES || 25 * 1024 * 1024);

    // Simple byte-size guard only. Do not parse MIME in the Worker.
    // Cloudflare has already accepted the message, so returning here drops it
    // instead of asking the sender to retry a permanently oversized message.
    if (typeof message.rawSize === 'number' && message.rawSize > maxRawBytes) {
      console.log('dropped oversize message', message.rawSize, '>', maxRawBytes);
      return;
    }

    const raw = await new Response(message.raw).arrayBuffer();
    if (raw.byteLength > maxRawBytes) {
      console.log('dropped oversize message', raw.byteLength, '>', maxRawBytes);
      return;
    }

    const response = await fetch(env.INGEST_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.INGEST_TOKEN}`,
        'Content-Type': 'message/rfc822',
        'X-Category': category,
        ...(mailboxId ? { 'X-Mailbox-Id': mailboxId } : {}),
      },
      body: raw,
      signal: AbortSignal.timeout(Number(env.INGEST_TIMEOUT_MS || 20000)),
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      console.log('ingest rejected', response.status, detail.slice(0, 200));

      // 4xx: message or configuration problem; retrying will not help.
      // 5xx: throw so the sending MTA retries later.
      if (response.status >= 500) {
        throw new Error(`ingest failed with status ${response.status}`);
      }
      return;
    }
    console.log(
      'accepted',
      mailboxId || '(default mailbox)',
      category || '(uncategorized)',
      response.status,
    );
  },
};
