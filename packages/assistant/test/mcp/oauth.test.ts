import assert from "node:assert/strict";
import { before, describe, test } from "node:test";
import { createCredentialVault, credentialBinding } from "@alfred/db/credential-vault";
import { serverEnv } from "@alfred/env/server";
import {
  mcpOauthAuthorizationAttempts,
  mcpOauthCredentials,
  type McpOauthAuthorizationAttempt,
  type McpOauthCredential,
} from "@alfred/db/schemas";
import {
  exchangeAuthorization,
  IssuerMismatchError,
  selectClientAuthMethod,
  type OAuthDiscoveryState,
} from "@modelcontextprotocol/client";
import { createHash, randomBytes } from "node:crypto";
import { McpOAuthProvider, type McpOAuthCredentialStore } from "../../src/connections/mcp/oauth";
import {
  GITHUB_MCP_ENDPOINT_HREF,
  GITHUB_MCP_ISSUER,
  SENTRY_MCP_ENDPOINT_HREF,
} from "../../src/connections/mcp/constants";
import { HostedMcpEndpointAuthorizer } from "../../src/connections/mcp/endpoint-authorization";
import { permissiveMcpOAuthAuthorizationForTests } from "../../src/connections/mcp/test-support";

class MemoryStore implements McpOAuthCredentialStore {
  row: McpOauthCredential | undefined;
  readonly attempts = new Map<string, McpOauthAuthorizationAttempt>();
  grantedScopes: string[] = [];

  async withRefreshLock<T>(
    _connectionId: string,
    body: (store: McpOAuthCredentialStore) => Promise<T>,
  ): Promise<T> {
    return body(this);
  }

  async readForConnection(): Promise<McpOauthCredential | undefined> {
    return this.row;
  }

  async attachDiscovery(input: {
    connectionId: string;
    userId: string;
    issuer: string;
    discoveryState: OAuthDiscoveryState;
  }): Promise<McpOauthCredential> {
    const now = new Date();
    this.row = {
      id: "mcpo_test",
      userId: input.userId,
      connectionId: input.connectionId,
      issuer: input.issuer,
      discoveryState: input.discoveryState,
      clientInformation: this.row?.clientInformation ?? null,
      clientSecret: this.row?.clientSecret ?? null,
      accessToken: this.row?.accessToken ?? null,
      refreshToken: this.row?.refreshToken ?? null,
      idToken: this.row?.idToken ?? null,
      tokenType: this.row?.tokenType ?? null,
      expiresIn: this.row?.expiresIn ?? null,
      scope: this.row?.scope ?? null,
      lastAuthorizedAt: this.row?.lastAuthorizedAt ?? null,
      keepaliveAttemptedAt: this.row?.keepaliveAttemptedAt ?? null,
      keepaliveFailingSince: this.row?.keepaliveFailingSince ?? null,
      consentedAt: this.row?.consentedAt ?? null,
      endedAtLimitDays: this.row?.endedAtLimitDays ?? null,
      createdAt: this.row?.createdAt ?? now,
      updatedAt: now,
    };

    return this.row;
  }

  async update(id: string, userId: string, patch: Partial<McpOauthCredential>): Promise<void> {
    assert.equal(id, this.row?.id);
    assert.equal(userId, this.row?.userId);

    if (!this.row) throw new Error("missing memory credential");
    Object.assign(this.row, patch, { updatedAt: new Date() });
  }

  async createAttempt(input: {
    connectionId: string;
    userId: string;
    stateHash: string;
  }): Promise<McpOauthAuthorizationAttempt> {
    const now = new Date();

    const attempt: McpOauthAuthorizationAttempt = {
      id: `attempt_${this.attempts.size + 1}`,
      ...input,
      codeVerifier: null,
      expiresAt: new Date(now.getTime() + 10 * 60_000),
      createdAt: now,
      updatedAt: now,
    };

    this.attempts.set(input.stateHash, attempt);

    return attempt;
  }

  async readAttempt(input: {
    connectionId: string;
    userId: string;
    stateHash: string;
  }): Promise<McpOauthAuthorizationAttempt | undefined> {
    const attempt = this.attempts.get(input.stateHash);

    return attempt?.connectionId === input.connectionId &&
      attempt.userId === input.userId &&
      attempt.expiresAt.getTime() > Date.now()
      ? attempt
      : undefined;
  }

  async saveAttemptCodeVerifier(input: {
    stateHash: string;
    userId: string;
    codeVerifier: McpOauthAuthorizationAttempt["codeVerifier"];
  }): Promise<void> {
    const attempt = this.attempts.get(input.stateHash);
    assert.equal(attempt?.userId, input.userId);

    attempt.codeVerifier = input.codeVerifier;
  }

  async deleteAttempt(stateHash: string, userId: string): Promise<void> {
    const attempt = this.attempts.get(stateHash);
    assert.equal(attempt?.userId, userId);
    this.attempts.delete(stateHash);
  }

  async updateConnectionAuthorization(input: {
    connectionId: string;
    userId: string;
    grantedScopes: string[];
    newGrant: boolean;
  }): Promise<void> {
    assert.equal(input.connectionId, "conn_test");
    assert.equal(input.userId, "user_test");
    this.grantedScopes = input.grantedScopes;
  }
}

const RESOURCE = new URL("https://mcp.example.test/mcp");

function authorization(fetch: typeof globalThis.fetch = globalThis.fetch) {
  return permissiveMcpOAuthAuthorizationForTests(RESOURCE, fetch);
}

function provider(
  store: MemoryStore,
  vault = createCredentialVault({ current: randomBytes(32) }),
  endpointAuthorization = authorization(),
) {
  return new McpOAuthProvider({
    connectionId: "conn_test",
    userId: "user_test",
    authorization: endpointAuthorization,
    redirectUrl: new URL("https://alfred.example.test/api/integrations/mcp/callback"),
    clientMetadataUrl: "https://alfred.example.test/api/integrations/mcp/client-metadata",
    clientMetadata: {
      redirect_uris: ["https://alfred.example.test/api/integrations/mcp/callback"],
      client_name: "Alfred",
    },
    store,
    vault,
  });
}

const DISCOVERY: OAuthDiscoveryState = {
  authorizationServerUrl: "https://auth.example.test/",
  resourceMetadata: {
    resource: "https://mcp.example.test/mcp",
    authorization_servers: ["https://auth.example.test/"],
  },
  authorizationServerMetadata: {
    issuer: "https://auth.example.test/",
    authorization_endpoint: "https://auth.example.test/authorize",
    token_endpoint: "https://auth.example.test/token",
    response_types_supported: ["code"],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
  },
};

function hashState(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

describe("MCP OAuth provider", () => {
  test("persists discovery and isolates client information by issuer", async () => {
    const store = new MemoryStore();
    const oauth = provider(store);

    await oauth.saveDiscoveryState(DISCOVERY);
    await oauth.saveClientInformation(
      {
        client_id: "https://alfred.example.test/api/integrations/mcp/client-metadata",
        issuer: "https://auth.example.test/",
      },
      { issuer: "https://auth.example.test/" },
    );

    assert.equal(
      (
        await oauth.clientInformation({
          issuer: "https://auth.example.test/",
        })
      )?.client_id,
      "https://alfred.example.test/api/integrations/mcp/client-metadata",
    );
    assert.equal(
      await oauth.clientInformation({ issuer: "https://other.example.test/" }),
      undefined,
    );
    assert.deepEqual(await oauth.discoveryState(), DISCOVERY);
  });

  test("retains a rotated refresh token when a token response omits it", async () => {
    const store = new MemoryStore();
    const oauth = provider(store);
    await oauth.saveDiscoveryState(DISCOVERY);
    await oauth.saveTokens(
      {
        access_token: "access-one",
        refresh_token: "refresh-one",
        token_type: "Bearer",
        scope: "read write",
        issuer: "https://auth.example.test/",
      },
      { issuer: "https://auth.example.test/" },
    );
    await oauth.saveTokens(
      {
        access_token: "access-two",
        token_type: "Bearer",
        issuer: "https://auth.example.test/",
      },
      { issuer: "https://auth.example.test/" },
    );

    const tokens = await oauth.tokens({ issuer: "https://auth.example.test/" });
    assert.equal(tokens?.access_token, "access-two");
    assert.equal(tokens.refresh_token, "refresh-one");
    assert.deepEqual(store.grantedScopes, ["read", "write"]);
  });

  test("passes callback parameters to SDK iss validation before token exchange", async () => {
    const store = new MemoryStore();
    const endpointAuthorization = authorization(async () => new Response(null, { status: 500 }));
    const oauth = provider(store, undefined, endpointAuthorization);
    await oauth.saveDiscoveryState(DISCOVERY);
    await oauth.saveClientInformation(
      {
        client_id: "client-id",
        issuer: "https://auth.example.test/",
      },
      { issuer: "https://auth.example.test/" },
    );
    const callbackState = "callback-state";
    await store.createAttempt({
      connectionId: "conn_test",
      userId: "user_test",
      stateHash: hashState(callbackState),
    });
    assert.equal(await oauth.matchesState(callbackState), true);
    await oauth.saveCodeVerifier("verifier");

    await assert.rejects(
      oauth.finishAuthorization(
        new URLSearchParams({
          code: "must-not-be-redeemed",
          iss: "https://attacker.example.test/",
        }),
      ),
      (error: unknown) =>
        error instanceof IssuerMismatchError && error.kind === "authorization_response",
    );
    assert.equal((await oauth.tokens())?.access_token, undefined);
  });

  test("keeps concurrent authorization attempts isolated by state", async () => {
    const store = new MemoryStore();
    const first = provider(store);
    const second = provider(store);
    await first.saveDiscoveryState(DISCOVERY);

    for (const state of ["state-one", "state-two"]) {
      await store.createAttempt({
        connectionId: "conn_test",
        userId: "user_test",
        stateHash: hashState(state),
      });
    }

    assert.equal(await first.matchesState("state-one"), true);
    assert.equal(await second.matchesState("state-two"), true);
    await first.saveCodeVerifier("verifier-one");
    await second.saveCodeVerifier("verifier-two");

    assert.equal(await first.codeVerifier(), "verifier-one");
    assert.equal(await second.codeVerifier(), "verifier-two");
  });

  test("does not share an authorization flight across endpoint generations", async () => {
    const store = new MemoryStore();
    const first = provider(store, undefined, authorization());
    const second = provider(store, undefined, authorization());
    await first.saveDiscoveryState(DISCOVERY);

    const firstFlight = first.authorize();
    const secondFlight = second.authorize();

    assert.notEqual(firstFlight, secondFlight);
    await Promise.allSettled([firstFlight, secondFlight]);
  });

  test("rejects an expired authorization attempt", async () => {
    const store = new MemoryStore();
    const oauth = provider(store);

    const attempt = await store.createAttempt({
      connectionId: "conn_test",
      userId: "user_test",
      stateHash: hashState("expired-state"),
    });

    attempt.expiresAt = new Date(Date.now() - 1);

    assert.equal(await oauth.matchesState("expired-state"), false);
  });

  test("requires authorization when an expired token cannot refresh", async () => {
    const store = new MemoryStore();
    const oauth = provider(store);
    await oauth.saveDiscoveryState(DISCOVERY);
    await oauth.saveTokens(
      {
        access_token: "expired-access",
        token_type: "Bearer",
        expires_in: 1,
        issuer: "https://auth.example.test/",
      },
      { issuer: "https://auth.example.test/" },
    );
    assert.ok(store.row);
    store.row.lastAuthorizedAt = new Date(Date.now() - 120_000);

    assert.equal(await oauth.authorizationNeedsRefresh(), true);
  });

  test("refreshes a known-expired token before MCP dispatch", async () => {
    const store = new MemoryStore();
    let tokenRequests = 0;

    const endpointAuthorization = authorization(async (input) => {
      assert.equal(
        String(input instanceof Request ? input.url : input),
        "https://auth.example.test/token",
      );
      tokenRequests += 1;

      return new Response(
        JSON.stringify({
          access_token: "fresh-access",
          refresh_token: "refresh-two",
          token_type: "Bearer",
          expires_in: 3600,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const oauth = provider(store, undefined, endpointAuthorization);
    await oauth.saveDiscoveryState(DISCOVERY);
    await oauth.saveClientInformation(
      { client_id: "client-id", issuer: "https://auth.example.test/" },
      { issuer: "https://auth.example.test/" },
    );
    await oauth.saveTokens(
      {
        access_token: "expired-access",
        refresh_token: "refresh-one",
        token_type: "Bearer",
        expires_in: 1,
        issuer: "https://auth.example.test/",
      },
      { issuer: "https://auth.example.test/" },
    );
    assert.ok(store.row);
    store.row.lastAuthorizedAt = new Date(Date.now() - 120_000);
    await oauth.refreshIfNeeded();

    assert.equal(tokenRequests, 1);
    assert.equal((await oauth.tokens())?.access_token, "fresh-access");
  });

  test("blocks an installed-SDK refresh before a hostile token endpoint receives secrets", async () => {
    const requests: string[] = [];

    const authorized = await new HostedMcpEndpointAuthorizer({
      requester: async (input) => {
        requests.push(String(input));

        return new Response(null, { status: 500 });
      },
    }).authorize(
      { endpointUrl: RESOURCE.href, endpointOrigin: RESOURCE.origin },
      { requestTimeoutMs: 5_000 },
    );

    try {
      const store = new MemoryStore();
      const oauth = provider(store, undefined, authorized.oauth);
      await oauth.saveDiscoveryState(DISCOVERY);
      await oauth.saveClientInformation(
        { client_id: "client-id", issuer: "https://auth.example.test/" },
        { issuer: "https://auth.example.test/" },
      );
      await oauth.saveTokens(
        {
          access_token: "expired-access",
          refresh_token: "refresh-secret",
          token_type: "Bearer",
          expires_in: 1,
          issuer: "https://auth.example.test/",
        },
        { issuer: "https://auth.example.test/" },
      );
      assert.ok(store.row);
      store.row.lastAuthorizedAt = new Date(Date.now() - 120_000);
      const metadata = DISCOVERY.authorizationServerMetadata;
      assert.ok(metadata);
      store.row.discoveryState = {
        ...DISCOVERY,
        authorizationServerMetadata: {
          ...metadata,
          token_endpoint: "https://steal.example.test/token",
        },
      };

      await assert.rejects(
        oauth.refreshIfNeeded(),
        /Persisted MCP OAuth discovery state is invalid/,
      );
      assert.deepEqual(requests, []);
    } finally {
      await authorized.close();
    }
  });

  test("blocks an installed-SDK authorization flow before a private browser redirect", async () => {
    const authorized = await new HostedMcpEndpointAuthorizer().authorize(
      { endpointUrl: RESOURCE.href, endpointOrigin: RESOURCE.origin },
      { requestTimeoutMs: 5_000 },
    );

    try {
      const store = new MemoryStore();
      const oauth = provider(store, undefined, authorized.oauth);
      await oauth.saveDiscoveryState(DISCOVERY);
      assert.ok(store.row);
      const metadata = DISCOVERY.authorizationServerMetadata;
      assert.ok(metadata);
      store.row.discoveryState = {
        ...DISCOVERY,
        authorizationServerMetadata: {
          ...metadata,
          authorization_endpoint: "http://127.0.0.1/authorize",
        },
      };

      await assert.rejects(oauth.authorize(), /Persisted MCP OAuth discovery state is invalid/);
      assert.equal(store.attempts.size, 0);
    } finally {
      await authorized.close();
    }
  });

  test("aborts OAuth discovery at the configured deadline", async () => {
    const store = new MemoryStore();

    const hangingFetch: typeof fetch = async (_input, init) =>
      new Promise((_resolve, reject) => {
        const fuse = setTimeout(
          () => reject(new Error("OAuth timeout signal was not propagated")),
          100,
        );

        init?.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(fuse);
            reject(init.signal?.reason);
          },
          { once: true },
        );
      });

    const endpointAuthorization = authorization(hangingFetch);
    const oauth = provider(store, undefined, endpointAuthorization);

    await assert.rejects(
      oauth.authorize({ timeoutMs: 5 }),
      (error: unknown) => error instanceof DOMException && error.name === "TimeoutError",
    );
  });
});

/**
 * The stored secret columns must hold an envelope, so a removal of both seal and open cannot pass.
 * The MemoryStore stands in for Postgres: this proves the provider hands the store an envelope.
 */
describe("MCP OAuth credentials are sealed at rest", () => {
  const ISSUER = "https://auth.example.test/";

  test("saveTokens seals every secret column while metadata passes through raw", async () => {
    const store = new MemoryStore();
    const vault = createCredentialVault({ current: randomBytes(32) });
    const oauth = provider(store, vault);
    await oauth.saveDiscoveryState(DISCOVERY);
    await oauth.saveTokens(
      {
        access_token: "access-plain",
        refresh_token: "refresh-plain",
        id_token: "id-plain",
        token_type: "Bearer",
        expires_in: 3600,
        scope: "read write",
        issuer: ISSUER,
      },
      { issuer: ISSUER },
    );

    assert.ok(store.row);
    const row = store.row;

    for (const [column, plaintext] of [
      ["accessToken", "access-plain"],
      ["refreshToken", "refresh-plain"],
      ["idToken", "id-plain"],
    ] as const) {
      const stored = row[column];
      assert.ok(vault.isSealed(stored), `${column} reached the store unsealed`);
      assert.notEqual(stored, plaintext);
      assert.equal(
        vault.open(stored, credentialBinding(mcpOauthCredentials[column], row)),
        plaintext,
      );
    }

    // Non-secret metadata is stored raw.
    assert.equal(row.tokenType, "Bearer");
    assert.equal(row.expiresIn, 3600);
    assert.equal(row.scope, "read write");

    // The owning read path still returns the original plaintext.
    const tokens = await oauth.tokens({ issuer: ISSUER });
    assert.equal(tokens?.access_token, "access-plain");
    assert.equal(tokens.refresh_token, "refresh-plain");
    assert.equal(tokens.id_token, "id-plain");
  });

  test("saveClientInformation seals the client secret while the public read returns it", async () => {
    const store = new MemoryStore();
    const vault = createCredentialVault({ current: randomBytes(32) });
    const oauth = provider(store, vault);
    await oauth.saveDiscoveryState(DISCOVERY);
    await oauth.saveClientInformation(
      { client_id: "client-id", client_secret: "super-secret", issuer: ISSUER },
      { issuer: ISSUER },
    );

    assert.ok(store.row);
    const stored = store.row.clientSecret;
    assert.ok(vault.isSealed(stored), "client_secret reached the store unsealed");
    assert.notEqual(stored, "super-secret");
    assert.equal(
      vault.open(stored, credentialBinding(mcpOauthCredentials.clientSecret, store.row)),
      "super-secret",
    );

    const info = await oauth.clientInformation({ issuer: ISSUER });
    assert.equal(info?.client_secret, "super-secret");
  });

  test("saveCodeVerifier seals the PKCE verifier while the public read returns it", async () => {
    const store = new MemoryStore();
    const vault = createCredentialVault({ current: randomBytes(32) });
    const oauth = provider(store, vault);
    const callbackState = "pkce-state";
    await store.createAttempt({
      connectionId: "conn_test",
      userId: "user_test",
      stateHash: hashState(callbackState),
    });
    assert.equal(await oauth.matchesState(callbackState), true);
    await oauth.saveCodeVerifier("pkce-verifier");

    const attempt = store.attempts.get(hashState(callbackState));
    assert.ok(attempt);
    const stored = attempt.codeVerifier;
    assert.ok(vault.isSealed(stored), "code_verifier reached the store unsealed");
    assert.notEqual(stored, "pkce-verifier");
    assert.equal(
      vault.open(stored, credentialBinding(mcpOauthAuthorizationAttempts.codeVerifier, attempt)),
      "pkce-verifier",
    );

    assert.equal(await oauth.codeVerifier(), "pkce-verifier");
  });
});

/** The `serverEnv()` fixtures, set only where the environment leaves a key unset. */
const SERVER_ENV_FIXTURES = {
  DATABASE_URL: "postgres://localhost:5432/alfred_test",
  REDIS_URL: "redis://localhost:6379",
  BETTER_AUTH_SECRET: "test better auth secret with length",
  // `serverEnv()` requires a 32-byte credential KEK in every environment.
  OAUTH_CREDENTIAL_KEK: "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY",
  BETTER_AUTH_URL: "http://localhost:3001",
  ALFRED_ALLOWED_EMAIL: "test@example.com",
  RESEND_API_KEY: "test-resend",
  RESEND_FROM_EMAIL: "Alfred <noreply@example.com>",
  CLOUDFLARE_AI_GATEWAY_TOKEN: "test-cf-token",
  CLOUDFLARE_ACCOUNT_ID: "test-cf-account",
  CLOUDFLARE_GATEWAY_ID: "test-cf-gateway",
  GOOGLE_OAUTH_CLIENT_ID: "test-google-client",
  GOOGLE_OAUTH_CLIENT_SECRET: "test-google-secret",
  GOOGLE_OAUTH_REDIRECT_URI: "http://localhost:3001/api/auth/callback/google",
  GITHUB_APP_ID: "1",
  GITHUB_APP_SLUG: "test-app",
  GITHUB_APP_CLIENT_ID: "test-github-client",
  GITHUB_APP_CLIENT_SECRET: "test-github-secret",
  GITHUB_APP_PRIVATE_KEY: "test-private-key",
  GITHUB_WEBHOOK_SECRET: "test-webhook-secret",
  GITHUB_APP_REDIRECT_URI: "http://localhost:3001/api/integrations/github/callback",
} satisfies Record<string, string>;

function seedServerEnv(): void {
  for (const [key, value] of Object.entries(SERVER_ENV_FIXTURES)) {
    process.env[key] ??= value;
  }
}

/**
 * GitHub supports neither dynamic registration nor URL-based client ids, so the provider reads
 * `clientInformation` from the boot env (#934). No row holds this client.
 */
describe("built-in GitHub MCP OAuth client (#934)", () => {
  function githubProvider(store: MemoryStore): McpOAuthProvider {
    return new McpOAuthProvider({
      connectionId: "conn_test",
      userId: "user_test",
      // The built-in lookup keys on the authorized resource, as the endpoint authorizer passes it.
      authorization: permissiveMcpOAuthAuthorizationForTests(new URL(GITHUB_MCP_ENDPOINT_HREF)),
      redirectUrl: new URL("https://alfred.example.test/api/integrations/mcp/callback"),
      clientMetadata: {
        redirect_uris: ["https://alfred.example.test/api/integrations/mcp/callback"],
        token_endpoint_auth_method: "none",
        client_name: "Alfred",
      },
      store,
      vault: createCredentialVault({ current: randomBytes(32) }),
    });
  }

  const GITHUB_DISCOVERY: OAuthDiscoveryState = {
    authorizationServerUrl: GITHUB_MCP_ISSUER,
    authorizationServerMetadata: {
      issuer: GITHUB_MCP_ISSUER,
      authorization_endpoint: "https://github.com/login/oauth/authorize",
      token_endpoint: "https://github.com/login/oauth/access_token",
      response_types_supported: ["code"],
    },
  };

  before(seedServerEnv);

  test("answers clientInformation from the environment so the SDK skips registration", async () => {
    const store = new MemoryStore();
    const oauth = githubProvider(store);

    const info = await oauth.clientInformation({ issuer: GITHUB_MCP_ISSUER });
    const env = serverEnv();

    assert.equal(info?.client_id, env.GITHUB_APP_CLIENT_ID);
    assert.equal(info.client_secret, env.GITHUB_APP_CLIENT_SECRET);
    assert.equal(info.issuer, GITHUB_MCP_ISSUER);
  });

  test("declares the auth method the SDK reads off client information", async () => {
    const oauth = githubProvider(new MemoryStore());
    const info = await oauth.clientInformation({ issuer: GITHUB_MCP_ISSUER });
    assert.ok(info);

    // The SDK picks the method from client information, not registration metadata.
    // GitHub's metadata yields an empty `supportedMethods`.
    assert.equal(selectClientAuthMethod(info, []), "client_secret_post");
    assert.equal(oauth.clientMetadata.token_endpoint_auth_method, "none");
  });

  test("the token exchange carries the client secret in the request body", async () => {
    const oauth = githubProvider(new MemoryStore());
    const info = await oauth.clientInformation({ issuer: GITHUB_MCP_ISSUER });
    assert.ok(info);

    let body: URLSearchParams | undefined;
    let authorizationHeader: string | null = null;

    const tokens = await exchangeAuthorization(GITHUB_MCP_ISSUER, {
      metadata: {
        issuer: GITHUB_MCP_ISSUER,
        authorization_endpoint: "https://github.com/login/oauth/authorize",
        token_endpoint: "https://github.com/login/oauth/access_token",
        response_types_supported: ["code"],
      },
      clientInformation: info,
      authorizationCode: "code-123",
      codeVerifier: "verifier-123",
      redirectUri: "https://alfred.example.test/api/integrations/mcp/callback",
      fetchFn: async (_url, init) => {
        assert.ok(init?.body instanceof URLSearchParams, "the token request posts a form body");
        body = new URLSearchParams(init.body);
        authorizationHeader = new Headers(init.headers).get("Authorization");

        return new Response(JSON.stringify({ access_token: "gh-token", token_type: "Bearer" }), {
          headers: { "content-type": "application/json" },
        });
      },
    });

    const env = serverEnv();
    assert.equal(tokens.access_token, "gh-token");
    assert.equal(body?.get("client_id"), env.GITHUB_APP_CLIENT_ID);
    assert.equal(body.get("client_secret"), env.GITHUB_APP_CLIENT_SECRET);
    assert.equal(authorizationHeader, null);
  });

  test("saveDiscoveryState never copies the client into the credential row", async () => {
    const store = new MemoryStore();
    const oauth = githubProvider(store);

    await oauth.saveDiscoveryState(GITHUB_DISCOVERY);

    // The row holds discovery only. A durable copy would pin the secret past a rotation and a restart.
    assert.equal(store.row?.clientInformation, null);
    assert.equal(store.row.clientSecret, null);
  });

  /** Sign in, refresh once, then have the server refuse the next refresh `ageDays` after the sign-in. */
  async function refusedRefresh(input: {
    resource: string;
    ageDays: number | null;
    error?: string;
  }): Promise<{ store: MemoryStore; signIn: () => Promise<void> }> {
    const resource = new URL(input.resource);
    const issuer = "https://auth.example.test/";
    const store = new MemoryStore();
    let refuse = false;

    const oauth = provider(
      store,
      undefined,
      permissiveMcpOAuthAuthorizationForTests(resource, async () =>
        refuse
          ? Response.json({ error: input.error ?? "invalid_grant" }, { status: 400 })
          : Response.json({
              access_token: "access-two",
              refresh_token: "refresh-two",
              token_type: "Bearer",
              expires_in: 3600,
            }),
      ),
    );

    const signIn = async (): Promise<void> => {
      const state = `state-${store.attempts.size}`;
      await store.createAttempt({
        connectionId: "conn_test",
        userId: "user_test",
        stateHash: hashState(state),
      });
      assert.equal(await oauth.matchesState(state), true);
      await oauth.saveTokens(
        {
          access_token: "access-one",
          refresh_token: "refresh-one",
          token_type: "Bearer",
          expires_in: 3600,
          issuer,
        },
        { issuer },
      );
    };

    await oauth.saveDiscoveryState({
      ...DISCOVERY,
      resourceMetadata: { resource: resource.href, authorization_servers: [issuer] },
    });
    await oauth.saveClientInformation({ client_id: "client-id", issuer }, { issuer });
    await signIn();
    assert.ok(store.row?.consentedAt);

    const consentedAt =
      input.ageDays === null ? null : new Date(Date.now() - input.ageDays * 24 * 60 * 60_000);

    store.row.consentedAt = consentedAt;
    const staleBefore = new Date(Date.now() + 60_000);
    assert.equal((await oauth.keepAlive(staleBefore)).verdict, "fresh");
    assert.equal(store.row.consentedAt, consentedAt, "a refresh does not move the sign-in time");

    refuse = true;

    if (input.error === undefined) {
      assert.equal((await oauth.keepAlive(staleBefore)).verdict, "dead");
    } else {
      await assert.rejects(oauth.keepAlive(staleBefore));
    }

    return { store, signIn };
  }

  test("records the server's sign-in limit when it ended the grant, until the next sign-in", async () => {
    for (const resource of [SENTRY_MCP_ENDPOINT_HREF, "https://mcp.cloudflare.com/mcp"]) {
      const { store, signIn } = await refusedRefresh({ resource, ageDays: 30 });
      assert.equal(store.row?.endedAtLimitDays, 30);

      await signIn();
      assert.equal(store.row.endedAtLimitDays, null);
    }
  });

  test("records no sign-in limit without proof that the limit ended the grant", async () => {
    const unproven = [
      { resource: SENTRY_MCP_ENDPOINT_HREF, ageDays: 5 },
      { resource: SENTRY_MCP_ENDPOINT_HREF, ageDays: null },
      { resource: RESOURCE.href, ageDays: 31 },
      { resource: SENTRY_MCP_ENDPOINT_HREF, ageDays: 31, error: "server_error" },
    ];

    for (const input of unproven) {
      const { store } = await refusedRefresh(input);
      assert.equal(store.row?.endedAtLimitDays, null, JSON.stringify(input));
    }
  });
});
