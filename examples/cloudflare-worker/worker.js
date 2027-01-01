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
 * The target backend is chosen by the recipient mailbox:
 *   full email > exact domain > "*.example.com" wildcard > "*" / "default"
 *   > INGEST_URL
 *
 * Configure with:
 *   INGEST_URL           default backend ingest endpoint (variable)
 *   INGEST_ROUTES        optional JSON map of email/domain to backend URL
 *   INGEST_TOKEN         shared secret (secret, never in source control)
 *   INGEST_TIMEOUT_MS    optional fetch timeout, default 20000
 *   MAX_RAW_BYTES        optional simple raw-size guard, default 26214400
 *
 * Example INGEST_ROUTES:
 *   {"a.example.com":"https://mail-a.example.com/api/v1/ingest",
 *    "b.example.com":{"url":"https://mail-b.example.com/api/v1/ingest",
 *                     "tokenEnv":"INGEST_TOKEN_B"}}
 * A route-level tokenEnv names another Worker secret. Without it that route
 * uses INGEST_TOKEN.
 */

const CATEGORY_RE = /^[a-z0-9](?:[a-z0-9-]{0,31})$/;
const ROUTE_FALLBACK_KEYS = ["*", "default"];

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

function validateRouteUrl(value, label) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) {
    throw new Error(`${label} must be a non-empty URL`);
  }
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new Error(`${label} is not a valid URL: ${text}`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`${label} must use http or https`);
  }
  return text;
}

export function parseIngestRoutes(value) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) return new Map();

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`INGEST_ROUTES is not valid JSON: ${error.message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(
      "INGEST_ROUTES must be a JSON object keyed by mailbox email or domain",
    );
  }

  const routes = new Map();
  for (const [rawKey, rawValue] of Object.entries(parsed)) {
    const key = String(rawKey).trim().toLowerCase();
    if (!key) continue;

    let url;
    let token;
    let tokenEnv;
    if (typeof rawValue === "string") {
      url = rawValue;
    } else if (rawValue && typeof rawValue === "object") {
      url = rawValue.url;
      if (typeof rawValue.token === "string") token = rawValue.token;
      if (typeof rawValue.tokenEnv === "string") {
        tokenEnv = rawValue.tokenEnv.trim();
      }
    }

    routes.set(key, {
      url: validateRouteUrl(url, `INGEST_ROUTES["${key}"]`),
      token,
      tokenEnv,
    });
  }
  return routes;
}

function findIngestRoute(routes, mailboxEmail, domain) {
  if (mailboxEmail && routes.has(mailboxEmail)) {
    return { route: routes.get(mailboxEmail), key: mailboxEmail };
  }
  if (domain && routes.has(domain)) {
    return { route: routes.get(domain), key: domain };
  }

  if (domain) {
    let wildcard = null;
    for (const [key, route] of routes) {
      if (!key.startsWith("*.")) continue;
      const suffix = key.slice(1);
      if (domain.length <= suffix.length || !domain.endsWith(suffix)) continue;
      if (!wildcard || key.length > wildcard.key.length) {
        wildcard = { route, key };
      }
    }
    if (wildcard) return wildcard;
  }

  for (const key of ROUTE_FALLBACK_KEYS) {
    if (routes.has(key)) return { route: routes.get(key), key };
  }
  return null;
}

function routeToken(route, env) {
  if (route.token !== undefined) return route.token;
  if (route.tokenEnv) {
    const value = env[route.tokenEnv];
    if (typeof value !== "string" || !value.trim()) {
      throw new Error(
        `INGEST_ROUTES tokenEnv "${route.tokenEnv}" is not set`,
      );
    }
    return value;
  }
  return env.INGEST_TOKEN;
}

export function resolveIngestTarget(env, recipient) {
  const mailboxEmail = extractMailboxEmail(recipient);
  const { domain } = splitAddress(mailboxEmail);
  const routes = parseIngestRoutes(env.INGEST_ROUTES);
  const matched = routes.size
    ? findIngestRoute(routes, mailboxEmail, domain)
    : null;

  if (matched) {
    return {
      url: matched.route.url,
      token: routeToken(matched.route, env),
      mailboxEmail,
      domain,
      route: matched.key,
    };
  }

  const fallback = validateRouteUrl(env.INGEST_URL, "INGEST_URL");
  return {
    url: fallback,
    token: env.INGEST_TOKEN,
    mailboxEmail,
    domain,
    route: null,
  };
}

export default {
  async email(message, env, ctx) {
    const mailboxEmail = extractMailboxEmail(message.to);
    const category = extractCategory(message.to);
    const maxRawBytes = Number(env.MAX_RAW_BYTES || 25 * 1024 * 1024);
    const target = resolveIngestTarget(env, message.to);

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

    const headers = {
      "Content-Type": "message/rfc822",
      "X-Category": category,
      ...(mailboxEmail ? { "X-Mailbox-Email": mailboxEmail } : {}),
    };
    if (target.token) {
      headers.Authorization = `Bearer ${target.token}`;
    }

    const response = await fetch(target.url, {
      method: "POST",
      headers,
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
      target.route ? `route=${target.route}` : "route=default",
      response.status,
    );
  },
};
