/**
 * MCP OAuth: RFC 8707 resources, RFC 8414 discovery, RFC 7591 dynamic registration.
 * Start (`beginAuthorization`): discovery, client, state, PKCE verifier, then redirect.
 * Callback: `matchesState`, re-check the issuer, `finishAuthorization`, `saveTokens`.
 * Refresh happens only before delivery; the transport gets a token-only view, so it cannot replay `tools/call`.
 * Alfred owns the refresh: the SDK `auth()` refreshes on every call and reads a slow token endpoint as lost consent.
 */
import type { SameOriginPath } from "@alfred/contracts/oauth-return";
import { assertNever, parseOAuthScopeList } from "@alfred/contracts";
import { db, type DbSessionRunner, withDbSession } from "@alfred/db";
import {
  credentialBinding,
  credentialVault,
  MCP_OAUTH_SECRET_FIELDS,
  opensWithKeyRing,
  type CredentialBinding,
  type CredentialVault,
} from "@alfred/db/credential-vault";
import { sha256Hex } from "@alfred/db/hash";
import {
  mcpConnections,
  mcpOauthAuthorizationAttempts,
  mcpOauthCredentials,
  type McpConnection,
  type McpOauthAuthorizationAttempt,
  type McpOauthCredential,
  type NewMcpOauthCredential,
} from "@alfred/db/schemas";
import { serverEnv } from "@alfred/env/server";
import { logger } from "@alfred/logging";
import {
  auth,
  discoverOAuthServerInfo,
  OAuthError,
  OAuthErrorCode,
  refreshAuthorization,
  selectResourceURL,
  StreamableHTTPClientTransport,
  validateClientMetadataUrl,
  type AuthorizationServerMetadata,
  type AuthOptions,
  type AuthResult,
  type FetchLike,
  type OAuthClientInformationContext,
  type OAuthClientMetadata,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
  type OAuthProtectedResourceMetadata,
  type StoredOAuthClientInformation,
  type StoredOAuthTokens,
} from "@modelcontextprotocol/client";
import { and, eq, gt, lt } from "drizzle-orm";
import { z } from "zod";
import { oauthHandshake } from "@alfred/assistant/connections";
import {
  builtInClientUnavailableMessage,
  resolveBuiltInClient,
  type BuiltInClientResolution,
} from "./built-ins";
import { MCP_SIGN_IN_LIMIT_DAYS } from "./constants";
import type { McpAuthorizedOAuth, McpAuthorizedOAuthServer } from "./endpoint-authorization";
import { isMcpAuthorizationChallenge, McpClientError } from "./errors";
import { MCP_RECOVERY_QUIET_MS } from "./persistence";
import { hostedEndpointKey } from "../hosted-endpoint";

const oauthMetadataSchema = z.looseObject({
  issuer: z.url(),
  authorization_endpoint: z.url(),
  token_endpoint: z.url(),
  response_types_supported: z.array(z.string()),
  registration_endpoint: z.url().optional(),
  client_id_metadata_document_supported: z.boolean().optional(),
  authorization_response_iss_parameter_supported: z.boolean().optional(),
});

const protectedResourceMetadataSchema = z.looseObject({
  resource: z.string(),
  authorization_servers: z.array(z.url()).optional(),
});

const discoveryStateSchema = z.object({
  authorizationServerUrl: z.url(),
  resourceMetadataUrl: z.url().optional(),
  authorizationServerMetadata: oauthMetadataSchema.optional(),
  resourceMetadata: protectedResourceMetadataSchema.optional(),
});

const clientInformationSchema = z.looseObject({
  client_id: z.string().min(1),
  client_secret: z.string().optional(),
  issuer: z.url().optional(),
});

const oauthTokensSchema = z.object({
  access_token: z.string().min(1),
  token_type: z.string().min(1),
  refresh_token: z.string().optional(),
  id_token: z.string().optional(),
  expires_in: z.coerce.number().int().nonnegative().optional(),
  scope: z.string().optional(),
  issuer: z.url().optional(),
});

const MCP_OAUTH_FETCH_TIMEOUT_MS = 30_000;

const MCP_OAUTH_REFRESH_SKEW_MS = 60_000;

const MCP_OAUTH_ATTEMPT_TTL_MS = 10 * 60_000;

/**
 * The services' own codes for RFC 6749 `invalid_grant`: the refresh token can never be used again.
 * Source: Executor `oauth-protocol.ts` `isEndedGrant` at commit 4bb5882 (Supabase Auth, GitHub,
 * Slack, AWS Sign-In, and the OpenID Connect `login_required`). Some come with HTTP 200 or 401.
 */
const VENDOR_ENDED_GRANT_CODES: ReadonlySet<string> = new Set([
  "refresh_token_already_used",
  "refresh_token_not_found",
  "session_expired",
  "session_not_found",
  "bad_refresh_token",
  "invalid_refresh_token",
  "token_revoked",
  "TOKEN_EXPIRED",
  "USER_CREDENTIALS_CHANGED",
  "login_required",
]);

/**
 * Codes that refuse the OAuth client, not the grant: RFC 6749 `invalid_client` and
 * `unauthorized_client`, and the services' own codes from Executor `isClientRejection`
 * (GitHub `incorrect_client_credentials`, Salesforce `invalid_client_id`, Dropbox `invalid_client: …`).
 */
const REFUSED_CLIENT_ERROR_CODES: ReadonlySet<string> = new Set([
  OAuthErrorCode.InvalidClient,
  OAuthErrorCode.UnauthorizedClient,
  "incorrect_client_credentials",
  "invalid_client_id",
]);

function refusesClient(code: string): boolean {
  return (
    REFUSED_CLIENT_ERROR_CODES.has(code) || code.startsWith(`${OAuthErrorCode.InvalidClient}:`)
  );
}

/**
 * The source of the client that signs a refresh.
 * `registered`: an RFC 7591 registration that Alfred stored for this connection only.
 * `metadata_document`: Alfred's client ID metadata document URL, the same `client_id` for every server.
 * `static`: a built-in client from env, which every connection to that issuer shares.
 */
type McpOAuthClientKind = "registered" | "metadata_document" | "static";

/**
 * What a refused refresh means for the stored credential.
 * `ended_grant`: clear the tokens. `refused_registration`: clear the tokens and the registration.
 * `refused_shared_client`: keep both, because a fault in a shared client is not a fault in this grant.
 * `transient`: keep both.
 */
type RefreshRefusal =
  | "ended_grant"
  | "refused_registration"
  | "refused_shared_client"
  | "transient";

/**
 * Classify a token-endpoint error code from a refresh.
 * Only `invalid_grant` and the vendor aliases end the grant, as in Executor `renewalOutcome`.
 * Alfred differs on a refused client: it ends the grant when the client is this connection's own
 * registration. A new consent then registers a new client. Executor keeps the grant on every
 * refused client: a fault in a shared client must not make every user sign in again.
 * Any other code (`invalid_request`, `invalid_scope`, `access_denied`, `server_error`) is transient.
 * Alfred sends no `scope` on a refresh, so `invalid_scope` is a server fault, not a scope to drop.
 */
function classifyRefreshRefusal(code: string, clientKind: McpOAuthClientKind): RefreshRefusal {
  if (code === OAuthErrorCode.InvalidGrant || VENDOR_ENDED_GRANT_CODES.has(code)) {
    return "ended_grant";
  }

  if (!refusesClient(code)) return "transient";

  return clientKind === "registered" ? "refused_registration" : "refused_shared_client";
}

/** The server stamps the start of a grant a moment before Alfred does, and refuses its last minute. */
const SIGN_IN_LIMIT_SLACK_MS = 2 * 60_000;

/**
 * The server's limit on a sign-in, in days, when this one has reached it. Null when the server
 * states no limit, the start is not known, or the limit has not passed: the cause is then unknown.
 */
function reachedSignInLimitDays(resource: URL, consentedAt: Date | null): number | null {
  const days = MCP_SIGN_IN_LIMIT_DAYS.get(hostedEndpointKey(resource));

  if (days === undefined || consentedAt === null) return null;
  const endsAt = consentedAt.getTime() + days * 24 * 60 * 60_000;

  return Date.now() >= endsAt - SIGN_IN_LIMIT_SLACK_MS ? days : null;
}

/**
 * One refresh per connection in this process. A server that rotates refresh tokens
 * (Railway does) rejects the second use of the old one, and that ends the grant.
 */
const refreshFlights = new Map<string, Promise<McpOAuthRefreshOutcome>>();

/**
 * `fresh`: a usable access token is stored. `dead`: only a new consent can help.
 * `grantAuthorizedAt` is the `lastAuthorizedAt` of the grant that the dead verdict judged, read
 * under the refresh lock. A later grant save changes it, so a write after the lock compares it.
 */
export type McpOAuthRefreshOutcome =
  | { readonly verdict: "fresh" }
  | { readonly verdict: "dead"; readonly grantAuthorizedAt: Date | null };

const FRESH: McpOAuthRefreshOutcome = { verdict: "fresh" };

/**
 * Why a refresh runs. `expiry`: the stored token is near its end. `rejected`: the server
 * answered 401 to `token`, the one the request sent (`undefined` if it sent none).
 * `keepalive`: no refresh since `staleBefore`. A grant that is not used can expire, so the
 * background pass uses it (the 2026-10-22 owner decision: refresh at intervals).
 */
type RefreshReason =
  | { kind: "expiry" }
  | { kind: "rejected"; token: string | undefined }
  | { kind: "keepalive"; staleBefore: Date };

/** `true` when the stored access token `stored` does not satisfy `reason`. */
function needsRefresh(
  reason: RefreshReason,
  credential: Pick<McpOauthCredential, "expiresIn" | "lastAuthorizedAt">,
  stored: string,
): boolean {
  switch (reason.kind) {
    case "expiry":
      return tokenExpiresSoon(credential);
    case "rejected":
      return stored === reason.token;
    case "keepalive":
      return (
        needsRefresh({ kind: "expiry" }, credential, stored) ||
        credential.lastAuthorizedAt === null ||
        credential.lastAuthorizedAt <= reason.staleBefore
      );
    default:
      return assertNever(reason, "MCP OAuth refresh reason");
  }
}

/** `GET /api/integrations/mcp/callback` completes this handshake with its own `oauthHandshake("mcp")`. */
const handshake = oauthHandshake("mcp");

type McpOAuthSecretField = (typeof MCP_OAUTH_SECRET_FIELDS)[number];

/** The binding of one sealed field of a credential row: its slot, the row id, and its owner (#1872). */
function bindingOf(
  field: McpOAuthSecretField,
  credential: Pick<McpOauthCredential, "id" | "userId">,
): CredentialBinding {
  return credentialBinding(mcpOauthCredentials[field], credential);
}

type OAuthCredentialPatch = Partial<
  Pick<
    NewMcpOauthCredential,
    | "discoveryState"
    | "clientInformation"
    | "clientSecret"
    | "accessToken"
    | "refreshToken"
    | "idToken"
    | "tokenType"
    | "expiresIn"
    | "scope"
    | "lastAuthorizedAt"
    | "consentedAt"
    | "endedAtLimitDays"
  >
>;

export interface McpOAuthCredentialStore {
  readForConnection(connectionId: string, userId: string): Promise<McpOauthCredential | undefined>;
  attachDiscovery(input: {
    connectionId: string;
    userId: string;
    issuer: string;
    discoveryState: OAuthDiscoveryState;
  }): Promise<McpOauthCredential>;
  update(id: string, userId: string, patch: OAuthCredentialPatch): Promise<void>;
  createAttempt(input: {
    connectionId: string;
    userId: string;
    stateHash: string;
  }): Promise<McpOauthAuthorizationAttempt>;
  readAttempt(input: {
    connectionId: string;
    userId: string;
    stateHash: string;
  }): Promise<McpOauthAuthorizationAttempt | undefined>;
  saveAttemptCodeVerifier(input: {
    stateHash: string;
    userId: string;
    codeVerifier: McpOauthAuthorizationAttempt["codeVerifier"];
  }): Promise<void>;
  deleteAttempt(stateHash: string, userId: string): Promise<void>;
  /**
   * Record the scopes of a saved grant. `newGrant`: an owner consent or an adopted grant, not a
   * refresh. It answers the scopes that the row waited for, and it moves the row to `connecting`,
   * so recovery opens the row if the process stops before the client opens (SM-47).
   */
  updateConnectionAuthorization(input: {
    connectionId: string;
    userId: string;
    grantedScopes: string[];
    newGrant: boolean;
  }): Promise<void>;
  /**
   * Serialize refreshes of one connection across processes. The body gets a store bound to
   * the lock's connection: a second pool connection per refresh can exhaust a small pool.
   */
  withRefreshLock<T>(
    connectionId: string,
    body: (store: McpOAuthCredentialStore) => Promise<T>,
  ): Promise<T>;
}

class DbMcpOAuthCredentialStore implements McpOAuthCredentialStore {
  readonly #db: () => DbSessionRunner;

  constructor(runner: () => DbSessionRunner = db) {
    this.#db = runner;
  }

  /** A session lock, not a transaction: the body waits on the token endpoint. */
  async withRefreshLock<T>(
    connectionId: string,
    body: (store: McpOAuthCredentialStore) => Promise<T>,
  ): Promise<T> {
    return withDbSession(async (session) => {
      const identity = `mcp-oauth-refresh:${connectionId}`;
      await session.client.query("select pg_advisory_lock(hashtextextended($1, 0))", [identity]);

      try {
        return await body(new DbMcpOAuthCredentialStore(() => session.db));
      } finally {
        await session.client.query("select pg_advisory_unlock(hashtextextended($1, 0))", [
          identity,
        ]);
      }
    });
  }

  async readForConnection(
    connectionId: string,
    userId: string,
  ): Promise<McpOauthCredential | undefined> {
    const [row] = await this.#db()
      .select({ credential: mcpOauthCredentials })
      .from(mcpConnections)
      .innerJoin(
        mcpOauthCredentials,
        and(
          eq(mcpOauthCredentials.id, mcpConnections.credentialId),
          eq(mcpOauthCredentials.connectionId, mcpConnections.id),
          eq(mcpOauthCredentials.userId, mcpConnections.userId),
        ),
      )
      .where(and(eq(mcpConnections.id, connectionId), eq(mcpConnections.userId, userId)))
      .limit(1);

    return row?.credential;
  }

  async attachDiscovery(input: {
    connectionId: string;
    userId: string;
    issuer: string;
    discoveryState: OAuthDiscoveryState;
  }): Promise<McpOauthCredential> {
    return this.#db().transaction(async (tx) => {
      const [owned] = await tx
        .select({ id: mcpConnections.id })
        .from(mcpConnections)
        .where(
          and(eq(mcpConnections.id, input.connectionId), eq(mcpConnections.userId, input.userId)),
        )
        .limit(1);

      if (!owned) throw new Error("MCP OAuth connection does not belong to this user");

      const [existing] = await tx
        .select({ issuer: mcpOauthCredentials.issuer })
        .from(mcpOauthCredentials)
        .where(eq(mcpOauthCredentials.connectionId, input.connectionId))
        .limit(1);

      if (existing && existing.issuer !== input.issuer) {
        throw new Error("MCP OAuth authorization server changed for this connection");
      }

      const [credential] = await tx
        .insert(mcpOauthCredentials)
        .values({
          userId: input.userId,
          connectionId: input.connectionId,
          issuer: input.issuer,
          discoveryState: input.discoveryState,
        })
        .onConflictDoUpdate({
          target: mcpOauthCredentials.connectionId,
          set: {
            discoveryState: input.discoveryState,
            updatedAt: new Date(),
          },
        })
        .returning();

      if (!credential) throw new Error("MCP OAuth discovery upsert returned no row");

      await tx
        .update(mcpConnections)
        .set({
          credentialId: credential.id,
          // One credential per connection (CHECK): OAuth drops the API key here.
          apiKeyCredentialId: null,
          authServerIdentity: input.issuer,
          updatedAt: new Date(),
        })
        .where(
          and(eq(mcpConnections.id, input.connectionId), eq(mcpConnections.userId, input.userId)),
        );

      return credential;
    });
  }

  async update(id: string, userId: string, patch: OAuthCredentialPatch): Promise<void> {
    await this.#db()
      .update(mcpOauthCredentials)
      .set({ ...patch, updatedAt: new Date() })
      .where(and(eq(mcpOauthCredentials.id, id), eq(mcpOauthCredentials.userId, userId)));
  }

  async createAttempt(input: {
    connectionId: string;
    userId: string;
    stateHash: string;
  }): Promise<McpOauthAuthorizationAttempt> {
    return this.#db().transaction(async (tx) => {
      const now = new Date();
      await tx
        .delete(mcpOauthAuthorizationAttempts)
        .where(
          and(
            eq(mcpOauthAuthorizationAttempts.connectionId, input.connectionId),
            lt(mcpOauthAuthorizationAttempts.expiresAt, now),
          ),
        );

      const [attempt] = await tx
        .insert(mcpOauthAuthorizationAttempts)
        .values({
          ...input,
          expiresAt: new Date(now.getTime() + MCP_OAUTH_ATTEMPT_TTL_MS),
        })
        .returning();

      if (!attempt) throw new Error("MCP OAuth attempt insert returned no row");

      return attempt;
    });
  }

  async readAttempt(input: {
    connectionId: string;
    userId: string;
    stateHash: string;
  }): Promise<McpOauthAuthorizationAttempt | undefined> {
    const [attempt] = await this.#db()
      .select()
      .from(mcpOauthAuthorizationAttempts)
      .where(
        and(
          eq(mcpOauthAuthorizationAttempts.connectionId, input.connectionId),
          eq(mcpOauthAuthorizationAttempts.userId, input.userId),
          eq(mcpOauthAuthorizationAttempts.stateHash, input.stateHash),
          gt(mcpOauthAuthorizationAttempts.expiresAt, new Date()),
        ),
      )
      .limit(1);

    return attempt;
  }

  async saveAttemptCodeVerifier(input: {
    stateHash: string;
    userId: string;
    codeVerifier: McpOauthAuthorizationAttempt["codeVerifier"];
  }): Promise<void> {
    await this.#db()
      .update(mcpOauthAuthorizationAttempts)
      .set({ codeVerifier: input.codeVerifier, updatedAt: new Date() })
      .where(
        and(
          eq(mcpOauthAuthorizationAttempts.stateHash, input.stateHash),
          eq(mcpOauthAuthorizationAttempts.userId, input.userId),
        ),
      );
  }

  async deleteAttempt(stateHashValue: string, userId: string): Promise<void> {
    await this.#db()
      .delete(mcpOauthAuthorizationAttempts)
      .where(
        and(
          eq(mcpOauthAuthorizationAttempts.stateHash, stateHashValue),
          eq(mcpOauthAuthorizationAttempts.userId, userId),
        ),
      );
  }

  async updateConnectionAuthorization(input: {
    connectionId: string;
    userId: string;
    grantedScopes: string[];
    newGrant: boolean;
  }): Promise<void> {
    await this.#db()
      .update(mcpConnections)
      .set({
        grantedScopes: input.grantedScopes,
        ...(input.newGrant
          ? {
              status: "connecting" as const,
              recoveryDueAt: new Date(Date.now() + MCP_RECOVERY_QUIET_MS),
              requiredScopes: [],
            }
          : {}),
        lastError: null,
        lastErrorCode: null,
        updatedAt: new Date(),
      })
      .where(
        and(eq(mcpConnections.id, input.connectionId), eq(mcpConnections.userId, input.userId)),
      );
  }
}

const DEFAULT_STORE = new DbMcpOAuthCredentialStore();

/**
 * Remove the tokens of a grant that its owner detached. Under the refresh lock, so a refresh that
 * runs now cannot write the old grant back. The client registration and discovery stay.
 */
export async function clearMcpOAuthGrant(
  input: { readonly connectionId: string; readonly userId: string },
  store: McpOAuthCredentialStore = DEFAULT_STORE,
): Promise<void> {
  await store.withRefreshLock(input.connectionId, async (locked) => {
    const credential = await locked.readForConnection(input.connectionId, input.userId);

    if (!credential) return;

    await locked.update(credential.id, input.userId, {
      accessToken: null,
      refreshToken: null,
      idToken: null,
    });
  });
}

function canonicalIssuer(value: string): string {
  return new URL(value).href;
}

function parseAuthorizationServerMetadata(
  value: unknown,
  server: McpAuthorizedOAuthServer,
): AuthorizationServerMetadata {
  const parsed = oauthMetadataSchema.parse(value);
  const issuer = server.validateEndpoint(parsed.issuer);

  if (issuer.href !== server.issuer) {
    throw new Error("MCP OAuth metadata issuer changed the authorization server");
  }

  const authorizationEndpoint = server.validateEndpoint(parsed.authorization_endpoint);
  const tokenEndpoint = server.validateTokenEndpoint(parsed.token_endpoint);

  const registrationEndpoint = parsed.registration_endpoint
    ? server.validateRegistrationEndpoint(parsed.registration_endpoint)
    : undefined;

  return {
    // Keep the issuer string exactly as published. RFC 8414 and RFC 9207 compare
    // it as a string, and `URL` adds a trailing `/`, which broke Sentry's `iss` check.
    issuer: parsed.issuer,
    authorization_endpoint: authorizationEndpoint.href,
    token_endpoint: tokenEndpoint.href,
    response_types_supported: parsed.response_types_supported,
    ...(registrationEndpoint ? { registration_endpoint: registrationEndpoint.href } : {}),
    ...(parsed.client_id_metadata_document_supported !== undefined
      ? {
          client_id_metadata_document_supported: parsed.client_id_metadata_document_supported,
        }
      : {}),
    ...(parsed.authorization_response_iss_parameter_supported !== undefined
      ? {
          authorization_response_iss_parameter_supported:
            parsed.authorization_response_iss_parameter_supported,
        }
      : {}),
  };
}

/** The metadata names another protected resource than the connection's endpoint. */
class McpOAuthResourceMovedError extends Error {
  constructor(published: string, expected: string) {
    super(
      `MCP OAuth resource metadata changed the protected resource (${published}, expected ${expected})`,
    );
    this.name = "McpOAuthResourceMovedError";
  }
}

function parseProtectedResourceMetadata(
  value: unknown,
  authorization: McpAuthorizedOAuth,
  server: McpAuthorizedOAuthServer,
): OAuthProtectedResourceMetadata {
  const parsed = protectedResourceMetadataSchema.parse(value);
  const resource = authorization.validateResourceEndpoint(parsed.resource);

  if (resource.href !== authorization.resource.href) {
    throw new McpOAuthResourceMovedError(resource.href, authorization.resource.href);
  }

  const authorizationServers = parsed.authorization_servers?.map((candidate) =>
    authorization.validateDiscoveryEndpoint(candidate),
  );

  if (
    authorizationServers &&
    !authorizationServers.some((candidate) => candidate.href === server.issuer)
  ) {
    throw new Error("MCP OAuth resource metadata does not authorize the selected server");
  }

  return {
    resource: resource.href,
    ...(authorizationServers
      ? { authorization_servers: authorizationServers.map((candidate) => candidate.href) }
      : {}),
  };
}

function parseDiscoveryState(
  value: unknown,
  authorization: McpAuthorizedOAuth,
  expectedIssuer?: string,
): OAuthDiscoveryState {
  const parsed = discoveryStateSchema.parse(value);

  const authorizationServerUrl = authorization.validateDiscoveryEndpoint(
    parsed.authorizationServerUrl,
  );

  const server = authorization.authorizeServer(authorizationServerUrl);

  if (expectedIssuer && canonicalIssuer(expectedIssuer) !== server.issuer) {
    throw new Error("MCP OAuth credential issuer changed the authorization server");
  }

  const resourceMetadataUrl = parsed.resourceMetadataUrl
    ? authorization.validateResourceEndpoint(parsed.resourceMetadataUrl)
    : undefined;

  return {
    authorizationServerUrl: authorizationServerUrl.href,
    ...(resourceMetadataUrl ? { resourceMetadataUrl: resourceMetadataUrl.href } : {}),
    ...(parsed.authorizationServerMetadata
      ? {
          authorizationServerMetadata: parseAuthorizationServerMetadata(
            parsed.authorizationServerMetadata,
            server,
          ),
        }
      : {}),
    ...(parsed.resourceMetadata
      ? {
          resourceMetadata: parseProtectedResourceMetadata(
            parsed.resourceMetadata,
            authorization,
            server,
          ),
        }
      : {}),
  };
}

export class McpOAuthAuthorizationRequiredError extends Error {
  readonly authorizationUrl: URL;

  constructor(authorizationUrl: URL) {
    super("MCP authorization requires user consent");
    this.name = "McpOAuthAuthorizationRequiredError";
    this.authorizationUrl = new URL(authorizationUrl.href);
  }
}

/** A consent or authorization failure needs user action, not an automatic retry. */
export function needsMcpReauthorization(error: unknown): boolean {
  return (
    error instanceof McpOAuthAuthorizationRequiredError ||
    isMcpAuthorizationChallenge(error) ||
    (error instanceof McpClientError &&
      (error.code === "insufficient_scope" || error.code === "authorization_required"))
  );
}

export interface McpOAuthProviderOptions {
  connectionId: string;
  userId: string;
  authorization: McpAuthorizedOAuth;
  redirectUrl: URL;
  clientMetadataUrl?: string;
  clientMetadata: OAuthClientMetadata;
  /** The web path the callback returns to. The signed state carries it. */
  returnTo?: SameOriginPath;
  /**
   * Opens the user's connect when a consent starts, and gives its `connection_acts` id. Only the
   * consent door passes it. A background call that finds a dead grant is not an act of the user.
   */
  openConnect?: () => Promise<string | undefined>;
  store?: McpOAuthCredentialStore;
  vault?: CredentialVault;
}

export interface McpOAuthRequestOptions {
  timeoutMs?: number;
}

export type McpOAuthAuthorizeOptions = Pick<AuthOptions, "forceReauthorization" | "scope"> &
  McpOAuthRequestOptions;

/** OAuth authority bound to one endpoint authorization generation. */
export interface McpBoundOAuthSession {
  authorize(options?: McpOAuthAuthorizeOptions): Promise<AuthResult>;
  refreshIfNeeded(options?: McpOAuthRequestOptions): Promise<void>;
  /**
   * After a 401: refresh once unless another flow already replaced `rejectedAccessToken`,
   * the token the rejected request sent. `true` when a different token is now stored.
   */
  renewRejectedToken(
    rejectedAccessToken: string | undefined,
    options?: McpOAuthRequestOptions,
  ): Promise<boolean>;
  finishAuthorization(
    callbackParams: URLSearchParams,
    options?: McpOAuthRequestOptions,
  ): Promise<void>;
  accessToken(): Promise<string | undefined>;
}

export type McpOAuthSessionFactory = (authorization: McpAuthorizedOAuth) => McpBoundOAuthSession;

/** SDK OAuth provider over the sealed credential row. The transport never sees it, only the token. */
export class McpOAuthProvider implements OAuthClientProvider, McpBoundOAuthSession {
  readonly #options: McpOAuthProviderOptions;
  readonly #connectionId: string;
  readonly #userId: string;
  readonly #store: McpOAuthCredentialStore;
  readonly #vault: CredentialVault;
  readonly #authorization: McpAuthorizedOAuth;
  readonly #authorizationFlights = new Map<string, Promise<AuthResult>>();
  #attemptStateHash: string | null = null;
  readonly redirectUrl: URL;
  readonly clientMetadataUrl?: string;
  readonly clientMetadata: OAuthClientMetadata;

  constructor(options: McpOAuthProviderOptions) {
    this.#options = options;
    this.#connectionId = options.connectionId;
    this.#userId = options.userId;
    this.#store = options.store ?? DEFAULT_STORE;
    this.#vault = options.vault ?? credentialVault();
    this.#authorization = options.authorization;
    this.redirectUrl = new URL(options.redirectUrl.href);
    // Registration body only. The SDK reads the auth method from `clientInformation()`.
    this.clientMetadata = options.clientMetadata;

    if (options.clientMetadataUrl) {
      validateClientMetadataUrl(options.clientMetadataUrl);
      this.clientMetadataUrl = options.clientMetadataUrl;
    }
  }

  async state(): Promise<string> {
    const { returnTo } = this.#options;
    const connectionActId = await this.#options.openConnect?.();

    const state = await handshake.begin({
      userId: this.#userId,
      connectionId: this.#connectionId,
      ...(returnTo === undefined ? {} : { returnTo }),
      ...(connectionActId === undefined ? {} : { connectionActId }),
    });

    this.#attemptStateHash = sha256Hex(state);
    await this.#store.createAttempt({
      connectionId: this.#connectionId,
      userId: this.#userId,
      stateHash: this.#attemptStateHash,
    });

    return state;
  }

  async clientInformation(
    ctx?: OAuthClientInformationContext,
  ): Promise<StoredOAuthClientInformation | undefined> {
    return (await this.#resolveClient(ctx))?.information;
  }

  /**
   * The client for `ctx.issuer` and its source. The SDK also stores a metadata-document client,
   * so a stored `client_id` equal to `clientMetadataUrl` is not this connection's registration.
   */
  async #resolveClient(
    ctx?: OAuthClientInformationContext,
  ): Promise<{ kind: McpOAuthClientKind; information: StoredOAuthClientInformation } | undefined> {
    const credential = await this.#credentialForIssuer(ctx?.issuer);

    if (credential?.clientInformation) {
      const parsed = clientInformationSchema.safeParse(credential.clientInformation);

      if (!parsed.success) throw new Error("Persisted MCP OAuth client information is invalid");

      const secret = credential.clientSecret
        ? this.#vault.open(credential.clientSecret, bindingOf("clientSecret", credential))
        : undefined;

      return {
        kind: parsed.data.client_id === this.clientMetadataUrl ? "metadata_document" : "registered",
        information: {
          ...parsed.data,
          issuer: credential.issuer,
          ...(secret ? { client_secret: secret } : {}),
        },
      };
    }

    // A static client from env skips dynamic registration and is never stored.
    // `token_endpoint_auth_method` goes here: `selectClientAuthMethod` reads it from this object.
    const resolution = this.#staticBuiltInClient(ctx?.issuer ?? credential?.issuer);

    // Throw, never return `undefined`: the SDK would then register against the refused issuer.
    if (resolution.kind === "unavailable") {
      throw new Error(builtInClientUnavailableMessage(resolution));
    }

    if (resolution.kind === "static") {
      const { client } = resolution;

      return {
        kind: "static",
        information: {
          client_id: client.clientId,
          issuer: client.issuer,
          client_secret: client.clientSecret,
          token_endpoint_auth_method: "client_secret_post",
        },
      };
    }

    return undefined;
  }

  async saveClientInformation(
    value: StoredOAuthClientInformation,
    ctx?: OAuthClientInformationContext,
  ): Promise<void> {
    const parsed = clientInformationSchema.parse(value);
    const issuer = new URL(ctx?.issuer ?? parsed.issuer ?? "").href;
    const credential = await this.#requireCredential(issuer);
    const { client_secret: clientSecret, ...publicInformation } = parsed;
    await this.#store.update(credential.id, this.#userId, {
      clientInformation: { ...publicInformation, issuer },
      clientSecret: clientSecret
        ? this.#vault.seal(clientSecret, bindingOf("clientSecret", credential))
        : null,
    });
  }

  async tokens(ctx?: OAuthClientInformationContext): Promise<StoredOAuthTokens | undefined> {
    const credential = await this.#credentialForIssuer(ctx?.issuer);

    if (!credential?.accessToken || !credential.tokenType) return undefined;

    return {
      access_token: this.#vault.open(credential.accessToken, bindingOf("accessToken", credential)),
      token_type: credential.tokenType,
      issuer: credential.issuer,
      ...(credential.refreshToken
        ? {
            refresh_token: this.#vault.open(
              credential.refreshToken,
              bindingOf("refreshToken", credential),
            ),
          }
        : {}),
      ...(credential.idToken
        ? { id_token: this.#vault.open(credential.idToken, bindingOf("idToken", credential)) }
        : {}),
      ...(credential.expiresIn !== null ? { expires_in: credential.expiresIn } : {}),
      ...(credential.scope ? { scope: credential.scope } : {}),
    };
  }

  async saveTokens(value: StoredOAuthTokens, ctx?: OAuthClientInformationContext): Promise<void> {
    await this.#writeTokens(value, ctx, "keep_omitted");
  }

  /**
   * `keep_omitted`: a field that the response omits keeps its stored value. RFC 6749 permits a
   * refresh response to omit the refresh token. `replace`: the response is a whole new grant, so
   * an omitted field is cleared. An old refresh token must not pair with a new access token.
   *
   * A kept field is left out of the update. The row is read with no lock, so a write of the
   * value that was read would put back an old envelope over a re-seal pass that ran between
   * the read and the write (#1872).
   */
  async #writeTokens(
    value: StoredOAuthTokens,
    ctx: OAuthClientInformationContext | undefined,
    omitted: "keep_omitted" | "replace",
  ): Promise<void> {
    const parsed = oauthTokensSchema.parse(value);
    const issuer = new URL(ctx?.issuer ?? parsed.issuer ?? "").href;
    const credential = await this.#requireCredential(issuer);
    const vault = this.#vault;
    const prior = omitted === "keep_omitted" ? credential : null;
    const scope = parsed.scope ?? prior?.scope ?? null;
    const cleared = omitted === "replace" ? null : undefined;

    const refreshToken = parsed.refresh_token
      ? vault.seal(parsed.refresh_token, bindingOf("refreshToken", credential))
      : cleared;

    const idToken = parsed.id_token
      ? vault.seal(parsed.id_token, bindingOf("idToken", credential))
      : cleared;

    const newGrant = omitted === "replace" || this.#attemptStateHash !== null;
    const now = new Date();

    await this.#store.update(credential.id, this.#userId, {
      accessToken: vault.seal(parsed.access_token, bindingOf("accessToken", credential)),
      ...(refreshToken === undefined ? {} : { refreshToken }),
      ...(idToken === undefined ? {} : { idToken }),
      tokenType: parsed.token_type,
      expiresIn: parsed.expires_in ?? null,
      scope,
      lastAuthorizedAt: now,
      ...(newGrant ? { consentedAt: now, endedAtLimitDays: null } : {}),
    });
    await this.#store.updateConnectionAuthorization({
      connectionId: this.#connectionId,
      userId: this.#userId,
      grantedScopes: parseOAuthScopeList(scope),
      newGrant,
    });

    if (this.#attemptStateHash) {
      await this.#store.deleteAttempt(this.#attemptStateHash, this.#userId);
      this.#attemptStateHash = null;
    }
  }

  async redirectToAuthorization(authorizationUrl: URL): Promise<never> {
    const discovery = await this.discoveryState();

    if (!discovery) throw new Error("MCP OAuth discovery state is missing");
    const server = this.#authorization.authorizeServer(discovery.authorizationServerUrl);
    throw new McpOAuthAuthorizationRequiredError(server.validateEndpoint(authorizationUrl));
  }

  async saveCodeVerifier(codeVerifier: string): Promise<void> {
    const attemptStateHash = this.#requireAttemptStateHash();

    // The verifier is sealed to the attempt row, so read its id first (#1872).
    const attempt = await this.#store.readAttempt({
      connectionId: this.#connectionId,
      userId: this.#userId,
      stateHash: attemptStateHash,
    });

    if (!attempt) throw new Error("MCP OAuth authorization attempt is missing");

    await this.#store.saveAttemptCodeVerifier({
      stateHash: attemptStateHash,
      userId: this.#userId,
      codeVerifier: this.#vault.seal(
        codeVerifier,
        credentialBinding(mcpOauthAuthorizationAttempts.codeVerifier, attempt),
      ),
    });
  }

  async codeVerifier(): Promise<string> {
    const attemptStateHash = this.#requireAttemptStateHash();

    const attempt = await this.#store.readAttempt({
      connectionId: this.#connectionId,
      userId: this.#userId,
      stateHash: attemptStateHash,
    });

    if (!attempt?.codeVerifier) throw new Error("MCP OAuth PKCE verifier is missing");

    return this.#vault.open(
      attempt.codeVerifier,
      credentialBinding(mcpOauthAuthorizationAttempts.codeVerifier, attempt),
    );
  }

  async saveDiscoveryState(state: OAuthDiscoveryState): Promise<void> {
    const parsed = parseDiscoveryState(state, this.#authorization);

    const issuer = canonicalIssuer(
      parsed.authorizationServerMetadata?.issuer ?? parsed.authorizationServerUrl,
    );

    await this.#store.attachDiscovery({
      connectionId: this.#connectionId,
      userId: this.#userId,
      issuer,
      discoveryState: parsed,
    });
  }

  async discoveryState(): Promise<OAuthDiscoveryState | undefined> {
    const credential = await this.#readCredential();

    if (!credential?.discoveryState) return undefined;

    try {
      return parseDiscoveryState(credential.discoveryState, this.#authorization, credential.issuer);
    } catch (err) {
      // An endpoint move (`/mcp` to `/mcp/readonly`) leaves a cache that blocks every
      // reconnect. Drop only that copy: the SDK fetches it again and `saveDiscoveryState`
      // re-runs every check, and `attachDiscovery` still refuses another issuer.
      if (err instanceof McpOAuthResourceMovedError) {
        logger.warn(
          {
            err,
            event: "mcp_oauth_discovery_stale",
            connectionId: this.#connectionId,
          },
          "Dropped MCP OAuth discovery state cached for a moved resource",
        );
        await this.#store.update(credential.id, this.#userId, { discoveryState: null });

        return undefined;
      }

      // Anything else is an issuer change or a refused endpoint. Fail closed, before any request.
      // `boundedMcpErrorText` renders the cause chain, so the cause stays out of this message.
      throw new Error("Persisted MCP OAuth discovery state is invalid", { cause: err });
    }
  }

  async matchesState(state: string): Promise<boolean> {
    const candidate = sha256Hex(state);

    const attempt = await this.#store.readAttempt({
      connectionId: this.#connectionId,
      userId: this.#userId,
      stateHash: candidate,
    });

    if (!attempt) return false;
    this.#attemptStateHash = candidate;

    return true;
  }

  async invalidateCredentials(
    scope: "all" | "client" | "tokens" | "verifier" | "discovery",
  ): Promise<void> {
    const credential = await this.#readCredential();

    if (!credential) return;

    const patches = {
      all: {
        accessToken: null,
        refreshToken: null,
        idToken: null,
        clientInformation: null,
        clientSecret: null,
        discoveryState: null,
      },
      client: { clientInformation: null, clientSecret: null },
      tokens: { accessToken: null, refreshToken: null, idToken: null },
      verifier: {},
      discovery: { discoveryState: null },
    } satisfies Record<typeof scope, OAuthCredentialPatch>;

    await this.#store.update(credential.id, this.#userId, patches[scope]);

    if ((scope === "all" || scope === "verifier") && this.#attemptStateHash) {
      await this.#store.deleteAttempt(this.#attemptStateHash, this.#userId);
      this.#attemptStateHash = null;
    }
  }

  async authorizationNeedsRefresh(now = Date.now()): Promise<boolean> {
    const credential = await this.#readCredential();

    return credential?.accessToken ? tokenExpiresSoon(credential, now) : false;
  }

  /**
   * Use a stored token while it is valid and refresh it when it is not. Only a missing
   * or dead grant reaches the SDK, which starts a new consent.
   */
  async authorize(options: McpOAuthAuthorizeOptions = {}): Promise<AuthResult> {
    // `scope` alone does not skip this: `mcpConsentAsk` forces consent when it exceeds the grant.
    if (!options.forceReauthorization) {
      const credential = await this.#readCredential();

      if (credential?.accessToken && !tokenExpiresSoon(credential)) return "AUTHORIZED";

      if (
        credential?.refreshToken &&
        (await this.#refreshShared({ kind: "expiry" }, options)).verdict === "fresh"
      ) {
        return "AUTHORIZED";
      }
    }

    return this.#authorizeWithSdk(options);
  }

  /** Discovery, registration, and consent through this generation's guarded fetch. */
  #authorizeWithSdk(options: McpOAuthAuthorizeOptions): Promise<AuthResult> {
    const fetchFn = timeoutBoundFetch(
      this.#authorization.fetch,
      options.timeoutMs ?? MCP_OAUTH_FETCH_TIMEOUT_MS,
    );

    const flightKey = [
      this.#authorization.resource.href,
      options.forceReauthorization ? "force" : "normal",
      options.scope ?? "",
    ].join(":");

    const existing = this.#authorizationFlights.get(flightKey);

    if (existing) return existing;

    const flight = auth(this, {
      serverUrl: this.#authorization.resource,
      fetchFn,
      ...(options.forceReauthorization ? { forceReauthorization: true } : {}),
      ...(options.scope ? { scope: options.scope } : {}),
    }).finally(() => {
      if (this.#authorizationFlights.get(flightKey) === flight) {
        this.#authorizationFlights.delete(flightKey);
      }
    });

    this.#authorizationFlights.set(flightKey, flight);

    return flight;
  }

  /** Refresh before a known expiry, while the call is still pre-delivery. */
  async refreshIfNeeded(options: McpOAuthRequestOptions = {}): Promise<void> {
    if (!(await this.authorizationNeedsRefresh())) return;
    await this.authorize(options);
  }

  /**
   * Refresh a grant that has not been refreshed since `staleBefore`, so that a grant that is not
   * used does not expire. A transient failure throws and keeps the refresh token.
   */
  keepAlive(
    staleBefore: Date,
    options: McpOAuthRequestOptions = {},
  ): Promise<McpOAuthRefreshOutcome> {
    return this.#refreshShared({ kind: "keepalive", staleBefore }, options);
  }

  async renewRejectedToken(
    rejectedAccessToken: string | undefined,
    options: McpOAuthRequestOptions = {},
  ): Promise<boolean> {
    const reason = { kind: "rejected", token: rejectedAccessToken } as const;

    return (await this.#refreshShared(reason, options)).verdict === "fresh";
  }

  /**
   * Store a grant that another flow got from this connection's own static client, with no
   * consent screen here. The GitHub App install is the one caller. Under the refresh lock,
   * so a keep-alive with the old refresh token cannot clear the new grant afterwards.
   * It replaces every token field, nulls included. A grant with no refresh token is still
   * usable: `authorize` accepts a stored access token that does not expire.
   * Throws when the resolved client is not the static client with `clientId`.
   */
  async adoptGrant(
    grant: { readonly clientId: string; readonly tokens: StoredOAuthTokens },
    options: McpOAuthRequestOptions = {},
  ): Promise<void> {
    await this.#store.withRefreshLock(this.#connectionId, (store) =>
      new McpOAuthProvider({ ...this.#options, store, vault: this.#vault }).#adoptLocked(
        grant,
        options,
      ),
    );
  }

  async #adoptLocked(
    grant: { readonly clientId: string; readonly tokens: StoredOAuthTokens },
    options: McpOAuthRequestOptions,
  ): Promise<void> {
    const fetchFn = timeoutBoundFetch(
      this.#authorization.fetch,
      options.timeoutMs ?? MCP_OAUTH_FETCH_TIMEOUT_MS,
    );

    const discovery = await this.#refreshDiscovery(fetchFn);

    const issuer =
      discovery.authorizationServerMetadata?.issuer ?? discovery.authorizationServerUrl;

    const client = await this.#resolveClient({ issuer });

    // A stored registration or another client could not refresh this grant.
    if (client?.kind !== "static" || client.information.client_id !== grant.clientId) {
      throw new Error("The adopted grant is not from this connection's static OAuth client");
    }

    // A whole new grant: a refresh or ID token that it omits must not survive from the old one.
    await this.#writeTokens({ ...grant.tokens, issuer }, { issuer }, "replace");
  }

  /**
   * Join the flight for this connection, or start one. A caller's abort does not stop it.
   * A 401 waits for a running expiry check, then compares the stored token with the one rejected.
   */
  async #refreshShared(
    reason: RefreshReason,
    options: McpOAuthRequestOptions,
  ): Promise<McpOAuthRefreshOutcome> {
    const existing = refreshFlights.get(this.#connectionId);

    if (existing && reason.kind !== "rejected") return existing;

    // oxlint-disable-next-line alfred/no-swallowed-catch -- this caller only waits for the other flight to settle; that flight's own caller gets and reports its failure
    if (existing) await existing.catch(() => undefined);

    const flight = this.#store
      .withRefreshLock(this.#connectionId, (store) =>
        new McpOAuthProvider({ ...this.#options, store, vault: this.#vault }).#refreshLocked(
          reason,
          options,
        ),
      )
      .finally(() => {
        if (refreshFlights.get(this.#connectionId) === flight) {
          refreshFlights.delete(this.#connectionId);
        }
      });

    refreshFlights.set(this.#connectionId, flight);

    return flight;
  }

  /**
   * Runs on a provider bound to the lock's store. Re-read under the lock: another process
   * may have refreshed while this one waited.
   * An ended grant clears the tokens, and other failures keep them, as in Executor.
   * One difference: a refused client ends the grant when it is this connection's own registration.
   * `classifyRefreshRefusal` holds the rule.
   */
  async #refreshLocked(
    reason: RefreshReason,
    options: McpOAuthRequestOptions,
  ): Promise<McpOAuthRefreshOutcome> {
    const credential = await this.#readCredential();

    const stored = credential?.accessToken
      ? this.#vault.open(credential.accessToken, bindingOf("accessToken", credential))
      : undefined;

    if (credential && stored !== undefined && !needsRefresh(reason, credential, stored)) {
      return FRESH;
    }

    const dead: McpOAuthRefreshOutcome = {
      verdict: "dead",
      grantAuthorizedAt: credential?.lastAuthorizedAt ?? null,
    };

    if (!credential?.refreshToken) return dead;

    const fetchFn = timeoutBoundFetch(
      this.#authorization.fetch,
      options.timeoutMs ?? MCP_OAUTH_FETCH_TIMEOUT_MS,
    );

    const discovery = await this.#refreshDiscovery(fetchFn);
    const metadata = discovery.authorizationServerMetadata;
    const issuer = metadata?.issuer ?? discovery.authorizationServerUrl;
    const client = await this.#resolveClient({ issuer });

    // No registered client: only the SDK consent flow can register one. Drop the tokens it
    // cannot use, or the SDK `auth()` would refresh them outside both locks.
    if (!client) {
      await this.#store.update(credential.id, this.#userId, {
        accessToken: null,
        refreshToken: null,
        idToken: null,
      });

      return dead;
    }

    const resource = await selectResourceURL(
      this.#authorization.resource,
      this,
      discovery.resourceMetadata,
    );

    let tokens: StoredOAuthTokens;

    try {
      tokens = await refreshAuthorization(discovery.authorizationServerUrl, {
        ...(metadata ? { metadata } : {}),
        clientInformation: client.information,
        refreshToken: this.#vault.open(
          credential.refreshToken,
          bindingOf("refreshToken", credential),
        ),
        ...(resource ? { resource } : {}),
        fetchFn,
      });
    } catch (error) {
      if (!(error instanceof OAuthError)) throw this.#refreshUnavailable(error);

      const refusal = classifyRefreshRefusal(error.code, client.kind);

      switch (refusal) {
        case "transient":
          throw this.#refreshUnavailable(error);
        case "refused_shared_client":
          throw this.#refreshUnavailable(error, { code: error.code, clientKind: client.kind });
        case "ended_grant":
        case "refused_registration":
          break;
        default:
          return assertNever(refusal, "MCP OAuth refresh refusal");
      }

      logger.warn(
        {
          event: "mcp_oauth_refresh_dead",
          connectionId: this.#connectionId,
          code: error.code,
          refusal,
        },
        "MCP OAuth refresh grant is dead; the connection needs a new consent",
      );
      // A refused registration cannot sign a refresh: drop it, or the next consent reuses it.
      await this.#store.update(credential.id, this.#userId, {
        accessToken: null,
        refreshToken: null,
        idToken: null,
        ...(refusal === "refused_registration"
          ? { clientInformation: null, clientSecret: null }
          : {
              endedAtLimitDays: reachedSignInLimitDays(
                this.#authorization.resource,
                credential.consentedAt,
              ),
            }),
      });

      return dead;
    }

    await this.saveTokens({ ...tokens, issuer }, { issuer });

    return FRESH;
  }

  /**
   * The validated discovery for a refresh. `discoveryState()` drops a cache for a moved
   * resource; discover again here, or every later refresh fails the same way.
   * `saveDiscoveryState` re-runs every endpoint check, and `attachDiscovery` refuses another issuer.
   */
  async #refreshDiscovery(fetchFn: FetchLike): Promise<OAuthDiscoveryState> {
    const cached = await this.discoveryState();

    if (cached) return cached;

    let discovered: Awaited<ReturnType<typeof discoverOAuthServerInfo>>;

    try {
      discovered = await discoverOAuthServerInfo(this.#authorization.resource, { fetchFn });
    } catch (error) {
      throw this.#refreshUnavailable(error);
    }

    await this.saveDiscoveryState({
      authorizationServerUrl: String(discovered.authorizationServerUrl),
      ...(discovered.resourceMetadata ? { resourceMetadata: discovered.resourceMetadata } : {}),
      ...(discovered.authorizationServerMetadata
        ? { authorizationServerMetadata: discovered.authorizationServerMetadata }
        : {}),
    });

    const restored = await this.discoveryState();

    if (!restored) throw new Error("MCP OAuth discovery state is missing");

    return restored;
  }

  /**
   * A transient refresh failure: keep the refresh token and fail before delivery.
   * `refusedClient` marks a refused shared client, which gets its own log event.
   */
  #refreshUnavailable(
    error: unknown,
    refusedClient?: { code: string; clientKind: McpOAuthClientKind },
  ): McpClientError {
    if (refusedClient) {
      logger.warn(
        {
          err: error,
          event: "mcp_oauth_refresh_client_refused",
          connectionId: this.#connectionId,
          ...refusedClient,
        },
        "MCP OAuth token endpoint refused a shared client; the grant and the client stay",
      );
    } else {
      logger.warn(
        { err: error, event: "mcp_oauth_refresh_transient", connectionId: this.#connectionId },
        "MCP OAuth refresh failed; the refresh token stays for the next attempt",
      );
    }

    return new McpClientError(
      "authorization_unavailable",
      "The MCP authorization server did not renew the access token. Try again shortly.",
      { cause: error },
    );
  }

  /** Complete the callback with the generation that ran discovery. */
  async finishAuthorization(
    callbackParams: URLSearchParams,
    options: McpOAuthRequestOptions = {},
  ): Promise<void> {
    const transport = new StreamableHTTPClientTransport(this.#authorization.resource, {
      authProvider: this,
      onInsufficientScope: "throw",
      fetch: timeoutBoundFetch(
        this.#authorization.fetch,
        options.timeoutMs ?? MCP_OAUTH_FETCH_TIMEOUT_MS,
      ),
    });

    await transport.finishAuth(callbackParams);
  }

  async accessToken(): Promise<string | undefined> {
    return (await this.tokens())?.access_token;
  }

  /**
   * The row for this connection. A secret that does not open with the key ring at this row (a
   * key dropped too early, or a value copied from another row) is a dead grant: clear it here,
   * so every caller sees no grant and the SDK starts a new consent.
   */
  async #readCredential(): Promise<McpOauthCredential | undefined> {
    const credential = await this.#store.readForConnection(this.#connectionId, this.#userId);

    if (!credential) return undefined;

    const unopenable = MCP_OAUTH_SECRET_FIELDS.filter(
      (field) => !opensWithKeyRing(this.#vault, credential[field], bindingOf(field, credential)),
    );

    if (unopenable.length === 0) return credential;

    const patch = {
      accessToken: null,
      refreshToken: null,
      idToken: null,
      ...(unopenable.includes("clientSecret")
        ? { clientInformation: null, clientSecret: null }
        : {}),
    } satisfies OAuthCredentialPatch;

    logger.error(
      { event: "mcp_oauth_credential_unopenable", connectionId: this.#connectionId, unopenable },
      "MCP OAuth secrets do not open with the credential key ring at this row; the connection needs a new consent",
    );
    await this.#store.update(credential.id, this.#userId, patch);

    return { ...credential, ...patch };
  }

  async #credentialForIssuer(issuer?: string): Promise<McpOauthCredential | undefined> {
    const credential = await this.#readCredential();

    if (!credential || !issuer) return credential;

    return credential.issuer === new URL(issuer).href ? credential : undefined;
  }

  async #requireCredential(issuer?: string): Promise<McpOauthCredential> {
    const credential = await this.#credentialForIssuer(issuer);

    if (!credential) throw new Error("MCP OAuth discovery state is missing");

    return credential;
  }

  #requireAttemptStateHash(): string {
    if (!this.#attemptStateHash) throw new Error("MCP OAuth authorization attempt is missing");

    return this.#attemptStateHash;
  }

  #staticBuiltInClient(issuerHint?: string): BuiltInClientResolution {
    // The endpoint is already validated. `redirectUrl` is the one in `redirect_uris`.
    return resolveBuiltInClient({
      endpoint: this.#authorization.resource,
      redirectUrl: this.redirectUrl,
      issuerHint,
    });
  }
}

export type McpOAuthClientConfiguration = {
  redirectUrl: URL;
  clientMetadata: OAuthClientMetadata;
} & (
  | {
      /** The `client_id` URL. HTTPS only, and always paired with its document. */
      clientMetadataUrl: string;
      /**
       * The document served at `clientMetadataUrl`. Unlike the RFC 7591 body,
       * it must carry `client_id` set to its own URL; without it Sentry 500s and Linear 400s.
       * Kept inline: a named alias breaks Elysia's inferred route type (TS2883).
       */
      clientMetadataDocument: OAuthClientMetadata & { readonly client_id: string };
    }
  | { clientMetadataUrl?: undefined; clientMetadataDocument?: undefined }
);

export function mcpOAuthClientConfiguration(): McpOAuthClientConfiguration {
  const env = serverEnv();
  const apiBase = new URL(env.BETTER_AUTH_URL);
  const redirectUrl = new URL("/api/integrations/mcp/callback", apiBase);
  const candidateMetadataUrl = new URL("/api/integrations/mcp/client-metadata", apiBase);

  // Omit `client_uri`: `CORS_ORIGIN` is not a validated `https:` URL, as RFC 7591 requires.
  const clientUri = validatedHttpUrl(env.CORS_ORIGIN);

  const clientMetadata: OAuthClientMetadata = {
    redirect_uris: [redirectUrl.href],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    application_type: "web",
    client_name: "Alfred",
    ...(clientUri ? { client_uri: clientUri } : {}),
  };

  return {
    redirectUrl,
    clientMetadata,
    ...(candidateMetadataUrl.protocol === "https:"
      ? {
          clientMetadataUrl: candidateMetadataUrl.href,
          clientMetadataDocument: {
            ...clientMetadata,
            client_id: candidateMetadataUrl.href,
          },
        }
      : {}),
  };
}

function validatedHttpUrl(candidate: string): string | undefined {
  try {
    const url = new URL(candidate);

    return url.protocol === "http:" || url.protocol === "https:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

export type McpOAuthProviderForConnectionInput = Pick<McpConnection, "id" | "userId"> & {
  authorization: McpAuthorizedOAuth;
} & Pick<McpOAuthProviderOptions, "returnTo" | "openConnect">;

export function mcpOAuthProviderForConnection(
  input: McpOAuthProviderForConnectionInput,
): McpOAuthProvider {
  const config = mcpOAuthClientConfiguration();

  return new McpOAuthProvider({
    connectionId: input.id,
    userId: input.userId,
    authorization: input.authorization,
    ...(input.returnTo === undefined ? {} : { returnTo: input.returnTo }),
    ...(input.openConnect === undefined ? {} : { openConnect: input.openConnect }),
    redirectUrl: config.redirectUrl,
    clientMetadata: config.clientMetadata,
    // Omit the key: `exactOptionalPropertyTypes` rejects an explicit `undefined`.
    ...(config.clientMetadataUrl !== undefined
      ? { clientMetadataUrl: config.clientMetadataUrl }
      : {}),
  });
}

/** A token with no `expires_in` never expires by the clock; the server's 401 is the only signal. */
function tokenExpiresSoon(
  credential: Pick<McpOauthCredential, "expiresIn" | "lastAuthorizedAt">,
  now = Date.now(),
): boolean {
  if (credential.expiresIn === null || credential.lastAuthorizedAt === null) return false;

  const expiresAt = credential.lastAuthorizedAt.getTime() + credential.expiresIn * 1_000;

  return expiresAt <= now + MCP_OAUTH_REFRESH_SKEW_MS;
}

function timeoutBoundFetch(fetchFn: FetchLike, timeoutMs: number): FetchLike {
  return (input, init) => {
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;

    return fetchFn(input, { ...init, signal });
  };
}
