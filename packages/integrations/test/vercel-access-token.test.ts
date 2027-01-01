import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, mock, test } from "node:test";

import { vercelAccessToken } from "../src/vercel/access-token";

/**
 * The token of each Vercel API call. The cache is a module map, so each test has its own
 * installation id.
 */

const MINUTE_MS = 60_000;

const STORED_TOKEN = "stored-long-lived";

const realFetch = globalThis.fetch;

/** `serverEnv()` parses the full env. A fixture value only fills a gap. */
function ensureVercelTestEnv(): void {
  process.env.DATABASE_URL ??= "postgresql://test:test@localhost:5432/test"; // drift-ok: seeds a fixture value, does not gate a suite
  process.env.REDIS_URL ??= "redis://localhost:6379"; // drift-ok: seeds a fixture value, does not gate a suite
  process.env.BETTER_AUTH_SECRET ??= "test-secret-that-is-at-least-32-characters";
  process.env.BETTER_AUTH_URL ??= "http://localhost:3001";
  process.env.ALFRED_ALLOWED_EMAIL ??= "test@example.test";
  process.env.ENTITY_ID_NAMESPACE ??=
    "test-entity-id-namespace-long-enough-for-the-schema-0000000000";
  process.env.RESEND_API_KEY ??= "test";
  process.env.RESEND_FROM_EMAIL ??= "test@example.test";
  process.env.CLOUDFLARE_AI_GATEWAY_TOKEN ??= "test-cf-token";
  process.env.CLOUDFLARE_ACCOUNT_ID ??= "test-cf-account";
  process.env.CLOUDFLARE_GATEWAY_ID ??= "test-cf-gateway";
  process.env.GOOGLE_OAUTH_CLIENT_ID ??= "test";
  process.env.GOOGLE_OAUTH_CLIENT_SECRET ??= "test";
  process.env.GOOGLE_OAUTH_REDIRECT_URI ??= "http://localhost:3001/google/callback";
  process.env.GITHUB_APP_ID ??= "test";
  process.env.GITHUB_APP_SLUG ??= "test";
  process.env.GITHUB_APP_CLIENT_ID ??= "test";
  process.env.GITHUB_APP_CLIENT_SECRET ??= "test";
  process.env.GITHUB_APP_PRIVATE_KEY ??= "test";
  process.env.GITHUB_WEBHOOK_SECRET ??= "test";
  process.env.GITHUB_APP_REDIRECT_URI ??= "http://localhost:3001/github/callback";
  process.env.OAUTH_CREDENTIAL_KEK ??= Buffer.from(
    "0123456789abcdef0123456789abcdef",
    "utf8",
  ).toString("base64url");
  process.env.VERCEL_CLIENT_ID ??= "test";
  process.env.VERCEL_CLIENT_SECRET ??= "test";
  process.env.VERCEL_REDIRECT_URI ??= "http://localhost:3001/vercel/callback";
  process.env.VERCEL_APP_SLUG ??= "test";
}

/** Each token request answers `short-1`, `short-2`, and so on, until `down` is true. */
function stubTokenEndpoint() {
  const endpoint = { requests: 0, down: false };

  globalThis.fetch = () => {
    endpoint.requests += 1;

    return Promise.resolve(
      endpoint.down
        ? new Response("unavailable", { status: 503 })
        : Response.json({ access_token: `short-${endpoint.requests}`, expires_in: 3_600 }),
    );
  };

  return endpoint;
}

function credential(expiresAt: Date | null = null) {
  return {
    accessToken: STORED_TOKEN,
    expiresAt,
    metadata: { installation_id: `icfg_${randomUUID()}` },
  };
}

async function tokenOf(row: Parameters<typeof vercelAccessToken>[0]): Promise<string> {
  return (await vercelAccessToken(row)).unwrap();
}

describe("vercelAccessToken", () => {
  beforeEach(() => {
    ensureVercelTestEnv();
    mock.timers.enable({ apis: ["Date"], now: new Date("2027-01-02T00:00:00Z") });
  });

  afterEach(() => {
    mock.timers.reset();
    globalThis.fetch = realFetch;
  });

  test("parallel calls share one request, and the token serves until it is near its end", async () => {
    const endpoint = stubTokenEndpoint();
    const row = credential();

    assert.deepEqual(await Promise.all([tokenOf(row), tokenOf(row)]), ["short-1", "short-1"]);

    mock.timers.tick(54 * MINUTE_MS);
    assert.equal(await tokenOf(row), "short-1");

    mock.timers.tick(2 * MINUTE_MS);
    assert.equal(await tokenOf(row), "short-2");
    assert.equal(endpoint.requests, 2);
  });

  test("a failed request uses the stored token, and the next request waits five minutes", async () => {
    const endpoint = stubTokenEndpoint();
    endpoint.down = true;
    const row = credential();

    assert.equal(await tokenOf(row), STORED_TOKEN);
    assert.equal(await tokenOf(row), STORED_TOKEN);
    assert.equal(endpoint.requests, 1);

    endpoint.down = false;
    mock.timers.tick(6 * MINUTE_MS);
    assert.equal(await tokenOf(row), "short-2");
  });

  test("a failed renewal keeps the short-lived token only while it is valid", async () => {
    const endpoint = stubTokenEndpoint();
    const row = credential();
    await tokenOf(row);

    endpoint.down = true;
    mock.timers.tick(56 * MINUTE_MS);
    assert.equal(await tokenOf(row), "short-1");

    mock.timers.tick(5 * MINUTE_MS);
    assert.equal(await tokenOf(row), STORED_TOKEN);
  });

  test("a failed request with an expired stored token is an error", async () => {
    stubTokenEndpoint().down = true;

    await assert.rejects(tokenOf(credential(new Date("2027-01-01T00:00:00Z"))), /503/);
  });

  test("a row with no installation id uses its stored token and sends no request", async () => {
    const endpoint = stubTokenEndpoint();

    assert.equal(await tokenOf({ ...credential(), metadata: {} }), STORED_TOKEN);
    assert.equal(endpoint.requests, 0);
  });
});
