/**
 * Stateless Cloudflare Email Worker forwarder for treehole-mailbox-backend.
 *
 * It does not store or parse the message. It extracts `treehole+category`
 * from the recipient, validates the category format, and POSTs the raw
 * MIME bytes to the backend.
 *
 * Configure with:
 *   INGEST_URL           backend ingest endpoint (variable)
 *   INGEST_TOKEN         shared secret (secret, never in source control)
 *   INGEST_TIMEOUT_MS    optional fetch timeout, default 20000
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
    const raw = await new Response(message.raw).arrayBuffer();

    const response = await fetch(env.INGEST_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.INGEST_TOKEN}`,
        'Content-Type': 'message/rfc822',
        'X-Category': category,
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
    console.log('accepted', category || '(uncategorized)', response.status);
  },
};
