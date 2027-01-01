/**
 * DB-backed: each connect and disconnect route writes one act (#2061). GitHub and Vercel answer
 * through a stub `fetch`, so no provider is dialed.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test, type TestContext } from "node:test";

import { dbBackedSkip } from "../support/db-backed";
import { applyServerEnvFixtures } from "../support/server-env";
import { asTestDouble } from "../support/test-double";

// `serverEnv()` memoizes, so seed first.
applyServerEnvFixtures();

process.env["VERCEL_CLIENT_ID"] ??= "test-vercel-client"; // drift-ok: seeds the fixture environment, does not gate a suite

process.env["VERCEL_CLIENT_SECRET"] ??= "test-vercel-secret"; // drift-ok: seeds the fixture environment, does not gate a suite

process.env["VERCEL_REDIRECT_URI"] ??= "http://localhost:3001/api/integrations/vercel/callback"; // drift-ok: seeds the fixture environment, does not gate a suite

process.env["VERCEL_APP_SLUG"] ??= "test-vercel-app"; // drift-ok: seeds the fixture environment, does not gate a suite

const SKIP = dbBackedSkip("database+redis");

/** The route graph reads the env when it loads, so load it only when the suite runs. */
async function load() {
  const [
    { auth },
    { closeConnections, db },
    { connectionActs, integrationCredentials, mcpConnections, user },
    { eq, inArray },
    { Elysia },
    { errorHandler, mcpIntegrationRoutes },
    { getMcpConnectionManager, mcpOAuthProviderForConnection },
    { ensureConnection },
    { openConnect },
    { githubIntegrationRoutes },
    { vercelIntegrationRoutes },
    { googleCallbackLocation },
  ] = await Promise.all([
    import("@alfred/auth"),
    import("@alfred/db"),
    import("@alfred/db/schemas"),
    import("drizzle-orm"),
    import("elysia"),
    import("@alfred/http"),
    import("@alfred/assistant/connections/mcp"),
    import("@alfred/assistant/connections/mcp/test-support"),
    import("@alfred/assistant/connections"),
    import("../../src/connections/github-routes"),
    import("../../src/connections/vercel-routes"),
    import("../../src/connections/google-routes"),
  ]);

  return {
    auth,
    closeConnections,
    db,
    connectionActs,
    integrationCredentials,
    mcpConnections,
    user,
    eq,
    inArray,
    getMcpConnectionManager,
    mcpOAuthProviderForConnection,
    ensureConnection,
    openConnect,
    googleCallbackLocation,
    app: new Elysia({ normalize: "typebox" })
      .use(errorHandler)
      .use(mcpIntegrationRoutes)
      .use(githubIntegrationRoutes)
      .use(vercelIntegrationRoutes),
  };
}

let m: Awaited<ReturnType<typeof load>>;

const createdUserIds: string[] = [];

async function seedUser(t: TestContext): Promise<string> {
  const userId = `test-cact-route-${randomUUID()}`;
  const now = new Date();
  const identity = { id: userId, name: "Test User", email: `${userId}@example.test` };
  createdUserIds.push(userId);
  await m
    .db()
    .insert(m.user)
    .values({ ...identity, onboardedAt: now });

  t.mock.method(m.auth().api, "getSession", async () => ({
    session: {
      id: `session-${userId}`,
      createdAt: now,
      updatedAt: now,
      userId,
      expiresAt: new Date(Date.now() + 60_000),
      token: `token-${userId}`,
      ipAddress: null,
      userAgent: null,
    },
    user: { ...identity, createdAt: now, updatedAt: now, emailVerified: true, image: null },
  }));

  return userId;
}

function call(path: string, method: "GET" | "POST" | "DELETE" = "GET"): Promise<Response> {
  return m.app.handle(
    new Request(`http://localhost/api/integrations${path}`, {
      method,
      headers: { cookie: `better-auth.session_token=${randomUUID()}` },
    }),
  );
}

/** The signed `state` that a connect route put on its provider redirect. */
function stateOf(response: Response): string {
  const state = new URL(response.headers.get("location") ?? "").searchParams.get("state");
  assert.ok(state, "the connect route redirects with a state");

  return encodeURIComponent(state);
}

/** Answer each provider URL that holds `part`. Any other URL fails, as an unreachable host does. */
function stubFetch(t: TestContext, answers: Readonly<Record<string, unknown>>): void {
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);
    const hit = Object.entries(answers).find(([part]) => url.includes(part));

    if (!hit) throw new TypeError(`no stub for ${url}`);

    return Response.json(hit[1]);
  });
}

async function actsOf(userId: string) {
  const acts = await m
    .db()
    .select()
    .from(m.connectionActs)
    .where(m.eq(m.connectionActs.userId, userId))
    .orderBy(m.connectionActs.startedAt);

  return acts.map((act) => [
    act.kind,
    act.service,
    act.accountId ?? act.mcpConnectionId,
    act.outcome,
  ]);
}

async function credentialIdOf(userId: string): Promise<string> {
  const [row] = await m
    .db()
    .select({ id: m.integrationCredentials.id })
    .from(m.integrationCredentials)
    .where(m.eq(m.integrationCredentials.userId, userId));

  assert.ok(row, "the connect stored a credential");

  return row.id;
}

describe("connection acts at the routes", { skip: SKIP }, () => {
  before(async () => {
    m = await load();
  });

  after(async () => {
    if (createdUserIds.length > 0) {
      await m.db().delete(m.user).where(m.inArray(m.user.id, createdUserIds));
    }

    await m.closeConnections();
  });

  test("Vercel: a connect, a refusal, and a disconnect are one act each", async (t) => {
    const userId = await seedUser(t);
    stubFetch(t, { "api.vercel.com": { access_token: "vercel-token", team_id: "team_1" } });

    const connected = stateOf(await call("/vercel/connect"));
    assert.equal((await call(`/vercel/callback?code=c1&state=${connected}`)).status, 302);

    const refused = stateOf(await call("/vercel/connect"));
    await call(`/vercel/callback?error=access_denied&state=${refused}`);

    assert.equal((await call(`/vercel/${await credentialIdOf(userId)}`, "DELETE")).status, 200);

    assert.deepEqual(await actsOf(userId), [
      ["connect", "vercel", "team_1", "done"],
      ["connect", "vercel", null, "refused"],
      ["disconnect", "vercel", "team_1", "done"],
    ]);
  });

  test("GitHub: a connect also stores an MCP grant, but it is one act, and so is the disconnect", async (t) => {
    const userId = await seedUser(t);
    stubFetch(t, {
      "login/oauth/access_token": { access_token: "ghu_token", token_type: "bearer" },
      "/user/installations/42/repositories": { total_count: 1 },
      "api.github.com/user": { id: 7, login: "octo" },
    });

    const state = stateOf(await call("/github/connect"));
    await call(`/github/callback?code=c1&installation_id=42&state=${state}`);
    assert.equal((await call(`/github/${await credentialIdOf(userId)}`, "DELETE")).status, 200);

    assert.deepEqual(await actsOf(userId), [
      ["connect", "github", "7", "done"],
      ["disconnect", "github", "7", "done"],
    ]);
  });

  test("GitHub: a sign-in that goes on to the install screen stays one open act", async (t) => {
    const userId = await seedUser(t);
    stubFetch(t, {
      "login/oauth/access_token": { access_token: "ghu_token", token_type: "bearer" },
      "/user/installations": { total_count: 0, installations: [] },
      "api.github.com/user": { id: 7, login: "octo" },
    });

    const first = stateOf(await call("/github/connect"));
    const install = await call(`/github/callback?code=c1&state=${first}`);
    assert.deepEqual(await actsOf(userId), [["connect", "github", null, null]]);

    await call(`/github/callback?error=access_denied&state=${stateOf(install)}`);
    assert.deepEqual(await actsOf(userId), [["connect", "github", null, "refused"]]);
  });

  test("Google: the callback closes the act with the account", async (t) => {
    const userId = await seedUser(t);

    const connectionActId = await m.openConnect({
      userId,
      service: { kind: "google_account" },
    });

    await m.googleCallbackLocation(
      { state: "state", code: "code" },
      {
        complete: async () => ({ userId, connectionActId }),
        exchangeCode: async () => ({
          access_token: "ya29.token",
          refresh_token: "1//refresh",
          expires_in: 3600,
          token_type: "Bearer",
          accountId: "sub_a",
          accountEmail: "me@example.test",
          expiresAt: new Date(Date.now() + 3_600_000),
          scopes: [],
        }),
        connect: async () => "/",
      },
    );

    assert.deepEqual(await actsOf(userId), [["connect", "google", "sub_a", "done"]]);
  });

  test("Google: a grant for the wrong account is a failed act that names that account", async (t) => {
    const userId = await seedUser(t);

    const connectionActId = await m.openConnect({
      userId,
      service: { kind: "google_account" },
    });

    await m.googleCallbackLocation(
      { state: "state", code: "code" },
      {
        complete: async () => ({ userId, connectionActId, expectedAccountId: "sub_a" }),
        exchangeCode: async () => ({
          access_token: "ya29.token",
          refresh_token: "1//refresh",
          expires_in: 3600,
          token_type: "Bearer",
          accountId: "sub_b",
          accountEmail: "other@example.test",
          expiresAt: new Date(Date.now() + 3_600_000),
          scopes: [],
        }),
        connect: async () => assert.fail("another account writes nothing"),
      },
    );

    assert.deepEqual(await actsOf(userId), [["connect", "google", "sub_b", "failed"]]);
  });

  test("MCP: a disconnect, a connect after it, and a remove are acts, and a background consent is not", async (t) => {
    const userId = await seedUser(t);

    const connection = await m.ensureConnection({
      userId,
      label: "Example",
      instanceKey: "default",
      canonicalResource: "https://mcp.example.test/mcp",
      endpoint: new URL("https://mcp.example.test/mcp"),
      endpointAuthority: "caller",
    });

    // `state()` only mints the state, so it reads nothing from the authorization.
    const authorization = asTestDouble<
      Parameters<typeof m.mcpOAuthProviderForConnection>[0]["authorization"]
    >({});

    const source = { id: connection.id, userId, authorization };
    await m.mcpOAuthProviderForConnection(source).state();
    assert.deepEqual(await actsOf(userId), []);

    // The consent door passes the opener, so the same call opens an act.
    await m
      .mcpOAuthProviderForConnection({
        ...source,
        openConnect: () =>
          m.openConnect({ userId, service: { kind: "integration", slug: "sentry" } }),
      })
      .state();
    assert.deepEqual(await actsOf(userId), [["connect", "sentry", null, null]]);

    // The remote is not dialed. The manager only says that the client opened.
    t.mock.method(m.getMcpConnectionManager(), "reconnect", async () => {
      await m
        .db()
        .update(m.mcpConnections)
        .set({ status: "ready" })
        .where(m.eq(m.mcpConnections.id, connection.id));

      return { outcome: "connected" };
    });

    await call(`/mcp/connections/${connection.id}/disconnect`, "POST");
    await call(`/mcp/connections/${connection.id}/reconnect`, "POST");

    const reopened = [
      ["connect", "sentry", null, null],
      ["disconnect", "custom_mcp", connection.id, "done"],
      ["connect", "custom_mcp", connection.id, "done"],
    ];

    assert.deepEqual(await actsOf(userId), reopened);

    // The connection is open, so a reconnect only reopens it on its stored grant.
    await call(`/mcp/connections/${connection.id}/reconnect`, "POST");
    assert.deepEqual(await actsOf(userId), reopened);

    await call(`/mcp/connections/${connection.id}/disconnect`, "POST");
    const disconnected = [...reopened, ["disconnect", "custom_mcp", connection.id, "done"]];
    assert.deepEqual(await actsOf(userId), disconnected);

    // The disconnect already has its act, so the remove of the same connection adds none.
    await call(`/mcp/connections/${connection.id}`, "DELETE");
    assert.deepEqual(await actsOf(userId), disconnected);
  });
});
