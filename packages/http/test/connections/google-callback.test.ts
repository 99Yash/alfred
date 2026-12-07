import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { sameOriginPathSchema } from "@alfred/contracts/oauth-return";

import { applyServerEnvFixtures } from "../support/server-env";

// `serverEnv()` memoizes, so seed first. No service is dialed: the handshake, the token exchange,
// and the write are stubs (ADR-0138 amendment 2026-12-07, decision 5).
applyServerEnvFixtures({
  databaseUrl: "postgresql://localhost:5432/alfred_test",
  redisUrl: "redis://localhost:6379",
});

const { googleCallbackLocation } = await import("../../src/connections/google-routes");

const { failedCallbackUrl, returnToSearch } = await import("../../src/connections/return-to");

type Steps = NonNullable<Parameters<typeof googleCallbackLocation>[1]>;

type HandshakeState = Awaited<ReturnType<Steps["complete"]>>;

type Tokens = Awaited<ReturnType<Steps["exchangeCode"]>>;

const WEB = "http://localhost:3000";

const THREAD = sameOriginPathSchema.parse("/chat/thread_1?view=full#offer");

function tokensFor(accountId: string): Tokens {
  return {
    access_token: "ya29.token",
    refresh_token: "1//refresh",
    expires_in: 3600,
    token_type: "Bearer",
    accountId,
    accountEmail: `${accountId}@example.com`,
    expiresAt: new Date("2026-12-07T13:00:00Z"),
    scopes: [],
  };
}

/** Stub steps that record each call, so a test can prove which steps ran and what was written. */
function steps(state: HandshakeState, tokens: Tokens = tokensFor("sub_a")) {
  const calls: string[] = [];

  const stub: Steps = {
    complete: async (rawState) => {
      calls.push(`complete:${rawState}`);

      return state;
    },
    exchangeCode: async (code) => {
      calls.push(`exchange:${code}`);

      return tokens;
    },
    connect: async (_state, written) => {
      calls.push(`connect:${written.accountId}`);

      return "/?google_connected=1";
    },
  };

  return { calls, stub };
}

describe("googleCallbackLocation", () => {
  test("a canceled consent spends the state and returns to the repair with the reason", async () => {
    const { calls, stub } = steps({ userId: "user_1", returnTo: THREAD });

    const url = new URL(
      await googleCallbackLocation({ state: "s1", error: "access_denied" }, stub),
    );

    assert.equal(url.origin, WEB);
    assert.equal(url.pathname, "/chat/thread_1");
    assert.equal(url.searchParams.get("google_error"), "access_denied");
    assert.deepEqual(calls, ["complete:s1"]);
  });

  test("an unknown provider error is `unknown`, and with no return path it ends on integrations", async () => {
    const { stub } = steps({ userId: "user_1" });

    const url = new URL(
      await googleCallbackLocation({ state: "s2", error: "<b>inject</b>" }, stub),
    );

    assert.equal(url.pathname, "/integrations");
    assert.equal(url.searchParams.get("google_error"), "unknown");
  });

  test("another account than the one the repair named writes nothing", async () => {
    const { calls, stub } = steps(
      { userId: "user_1", returnTo: THREAD, expectedAccountId: "sub_a" },
      tokensFor("sub_b"),
    );

    const url = new URL(await googleCallbackLocation({ state: "s3", code: "c3" }, stub));

    assert.equal(url.pathname, "/chat/thread_1");
    assert.equal(url.searchParams.get("google_error"), "wrong_account");
    // The copy names no address: a crafted link could put text into the page.
    assert.equal(url.search.includes("example.com"), false);
    assert.deepEqual(calls, ["complete:s3", "exchange:c3"]);
  });

  test("the named account connects", async () => {
    const { calls, stub } = steps({ userId: "user_1", expectedAccountId: "sub_a" });

    const location = await googleCallbackLocation({ state: "s4", code: "c4" }, stub);

    assert.equal(location, `${WEB}/?google_connected=1`);
    assert.deepEqual(calls, ["complete:s4", "exchange:c4", "connect:sub_a"]);
  });

  test("a connect with no named account takes any account", async () => {
    const { calls, stub } = steps({ userId: "user_1" }, tokensFor("sub_b"));

    await googleCallbackLocation({ state: "s5", code: "c5" }, stub);

    assert.deepEqual(calls, ["complete:s5", "exchange:c5", "connect:sub_b"]);
  });
});

describe("failedCallbackUrl", () => {
  test("keeps the query and the fragment of the return path, and sets the error once", () => {
    const url = new URL(
      failedCallbackUrl(sameOriginPathSchema.parse("/chat/t?github_error=old#x"), {
        key: "github_error",
        value: "access_denied",
      }),
    );

    assert.equal(url.origin, WEB);
    assert.equal(url.pathname, "/chat/t");
    assert.deepEqual(url.searchParams.getAll("github_error"), ["access_denied"]);
    assert.equal(url.hash, "#x");
  });

  test("with no return path, ends on the integrations page", () => {
    assert.equal(
      failedCallbackUrl(undefined, { key: "vercel_error", value: "unknown" }),
      `${WEB}/integrations?vercel_error=unknown`,
    );
  });
});

describe("returnToSearch", () => {
  test("encodes the return path for the next connect route, and is empty with none", () => {
    assert.equal(returnToSearch(undefined), "");

    const search = new URLSearchParams(returnToSearch(THREAD));

    assert.equal(search.get("returnTo"), THREAD);
  });
});
