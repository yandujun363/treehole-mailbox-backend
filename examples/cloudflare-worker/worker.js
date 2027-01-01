/**
 * Stateless Cloudflare Email Worker forwarder for treehole-mailbox-backend.
 *
 * One Worker can route every mailbox on the backend. It derives the target
 * mailbox from the recipient address (`message.to`), strips an optional
 * `+category` suffix, and sends the base address as `X-Mailbox-Email`.
 *
 * It does not store or parse the message. Attachment limits and body-only
 * trimming are handled by the backend.
 *
 * Configure with:
 *   INGEST_URL           backend ingest endpoint (variable)
 *   INGEST_TOKEN         shared secret (secret, never in source control)
 *   INGEST_TIMEOUT_MS    optional fetch timeout, default 20000
 *   MAX_RAW_BYTES        optional simple raw-size guard, default 26214400
 */

const CATEGORY_RE = /^[a-z0-9](?:[a-z0-9-]{0,31})$/;

function extractAddress(value) {
  const text = String(value || "").trim();
  const match = /<([^>]+)>/.exec(text);
  return (match ? match[1] : text).trim().toLowerCase();
}

function splitAddress(value) {
  const address = extractAddress(value);
  const at = address.lastIndexOf("@");
  if (at <= 0 || at === address.length - 1) {
    return { local: "", domain: "" };
  }
  return {
    local: address.slice(0, at),
    domain: address.slice(at + 1),
  };
}

export function extractCategory(recipient) {
  const { local } = splitAddress(recipient);
  const plus = local.indexOf("+");
  if (plus < 0) return "";
  const requested = local.slice(plus + 1).trim().toLowerCase();
  return CATEGORY_RE.test(requested) ? requested : "";
}

export function extractMailboxEmail(recipient) {
  const { local, domain } = splitAddress(recipient);
  if (!local || !domain) return "";
  const base = local.split("+")[0];
  return base ? `${base}@${domain}` : "";
}

export default {
  async email(message, env, ctx) {
    const mailboxEmail = extractMailboxEmail(message.to);
    const category = extractCategory(message.to);
    const maxRawBytes = Number(env.MAX_RAW_BYTES || 25 * 1024 * 1024);

    // Simple byte-size guard only. Do not parse MIME in the Worker.
    // Cloudflare has already accepted the message, so returning here drops it
    // instead of asking the sender to retry a permanently oversized message.
    if (typeof message.rawSize === "number" && message.rawSize > maxRawBytes) {
      console.log("dropped oversize message", message.rawSize, ">", maxRawBytes);
      return;
    }

    const raw = await new Response(message.raw).arrayBuffer();
    if (raw.byteLength > maxRawBytes) {
      console.log("dropped oversize message", raw.byteLength, ">", maxRawBytes);
      return;
    }

    const response = await fetch(env.INGEST_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.INGEST_TOKEN}`,
        "Content-Type": "message/rfc822",
        "X-Category": category,
        ...(mailboxEmail ? { "X-Mailbox-Email": mailboxEmail } : {}),
      },
      body: raw,
      signal: AbortSignal.timeout(Number(env.INGEST_TIMEOUT_MS || 20000)),
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      console.log("ingest rejected", response.status, detail.slice(0, 200));

      // 4xx: message or configuration problem; retrying will not help.
      // 5xx: throw so the sending MTA retries later.
      if (response.status >= 500) {
        throw new Error(`ingest failed with status ${response.status}`);
      }
      return;
    }
    console.log(
      "accepted",
      mailboxEmail || "(unknown recipient)",
      category || "(uncategorized)",
      response.status,
    );
  },
};
