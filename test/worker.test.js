import test from 'node:test';
import assert from 'node:assert/strict';
import worker, {
  extractCategory,
  extractMailboxEmail,
  parseIngestRoutes,
  resolveIngestTarget,
} from '../examples/cloudflare-worker/worker.js';

test('worker derives mailbox email and category from the recipient', () => {
  assert.equal(
    extractMailboxEmail('treehole+tech@example.com'),
    'treehole@example.com',
  );
  assert.equal(extractCategory('treehole+tech@example.com'), 'tech');

  assert.equal(
    extractMailboxEmail('Second@Example.COM'),
    'second@example.com',
  );
  assert.equal(extractCategory('Second@Example.COM'), '');

  assert.equal(
    extractMailboxEmail('Treehole <treehole+life@example.com>'),
    'treehole@example.com',
  );
  assert.equal(extractCategory('treehole+bad_cat@example.com'), '');
  assert.equal(extractMailboxEmail('not-an-address'), '');
});

const defaultEnv = {
  INGEST_URL: 'https://default.example/api/v1/ingest',
  INGEST_TOKEN: 'default-token',
};

test('worker routes by email, domain, wildcard and fallback without KV', () => {
  const env = {
    ...defaultEnv,
    WILD_TOKEN: 'wild-token',
    INGEST_ROUTES: JSON.stringify({
      'special@example.com': 'https://special.example/api/v1/ingest',
      'example.com': 'https://a.example/api/v1/ingest',
      '*.wild.example': {
        url: 'https://wild.example/api/v1/ingest',
        tokenEnv: 'WILD_TOKEN',
      },
      default: 'https://fallback.example/api/v1/ingest',
    }),
  };

  const byEmail = resolveIngestTarget(env, 'Special@Example.COM');
  assert.equal(byEmail.url, 'https://special.example/api/v1/ingest');
  assert.equal(byEmail.route, 'special@example.com');
  assert.equal(byEmail.token, 'default-token');

  const byDomain = resolveIngestTarget(env, 'treehole+tech@example.com');
  assert.equal(byDomain.url, 'https://a.example/api/v1/ingest');
  assert.equal(byDomain.mailboxEmail, 'treehole@example.com');
  assert.equal(byDomain.domain, 'example.com');

  const byWildcard = resolveIngestTarget(env, 'treehole@sub.wild.example');
  assert.equal(byWildcard.url, 'https://wild.example/api/v1/ingest');
  assert.equal(byWildcard.token, 'wild-token');

  const byDefault = resolveIngestTarget(env, 'treehole@other.org');
  assert.equal(byDefault.url, 'https://fallback.example/api/v1/ingest');
  assert.equal(byDefault.route, 'default');
});

test('worker falls back to INGEST_URL and rejects broken route config', () => {
  const fallback = resolveIngestTarget(defaultEnv, 'treehole@example.com');
  assert.equal(fallback.url, defaultEnv.INGEST_URL);
  assert.equal(fallback.route, null);
  assert.equal(fallback.token, 'default-token');

  assert.throws(
    () => parseIngestRoutes('{not-json'),
    /INGEST_ROUTES is not valid JSON/,
  );
  assert.throws(
    () =>
      parseIngestRoutes(JSON.stringify({ 'example.com': 'ftp://bad.example' })),
    /must use http or https/,
  );
  assert.throws(
    () => resolveIngestTarget({}, 'a@example.com'),
    /INGEST_URL must be a non-empty URL/,
  );
  assert.throws(
    () =>
      resolveIngestTarget(
        {
          ...defaultEnv,
          INGEST_ROUTES: JSON.stringify({
            'example.com': {
              url: 'https://a.example/ingest',
              tokenEnv: 'MISSING_TOKEN',
            },
          }),
        },
        'a@example.com',
      ),
    /tokenEnv "MISSING_TOKEN" is not set/,
  );
});

test('worker posts to the domain-specific backend with the matching token', async () => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return new Response('{"accepted":true}', { status: 202 });
  };

  try {
    await worker.email(
      {
        to: 'treehole+tech@a.example',
        raw: new TextEncoder().encode('raw message'),
      },
      {
        ...defaultEnv,
        A_TOKEN: 'a-token',
        MAX_RAW_BYTES: '1000',
        INGEST_ROUTES: JSON.stringify({
          'a.example': {
            url: 'https://a.example/api/v1/ingest',
            tokenEnv: 'A_TOKEN',
          },
        }),
      },
      {},
    );
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://a.example/api/v1/ingest');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer a-token');
  assert.equal(calls[0].init.headers['X-Mailbox-Email'], 'treehole@a.example');
  assert.equal(calls[0].init.headers['X-Category'], 'tech');
});
