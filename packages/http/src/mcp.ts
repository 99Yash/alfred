import {
  assertNever,
  BUILT_IN_MCP_CATALOG,
  builtInMCPConnectPath,
  Errors,
  isApiError,
  isBuiltInMCPProvider,
  mcpAddServerBodySchema,
  mcpConnectionToolTargetSchema,
  mcpHealthMappingReviewInputSchema,
  mcpHealthMappingStateSchema,
  mcpRecoveryDecisionBodySchema,
  mcpRecoveryOperationsPageQuerySchema,
  mcpRenameConnectionBodySchema,
  mcpToolPolicyReviewInputSchema,
  mcpToolPolicyStateSchema,
  mcpToolSearchInputSchema,
  type BuiltInMCPProvider,
  type ExternalToolRef,
  type McpConnectionAlert,
  type McpConnectionToolTarget,
  type McpHealthMappingState as McpHealthMappingWireState,
  type McpToolPolicy,
  type McpToolPolicyState,
} from "@alfred/contracts";
import type { McpConnection, McpToolPolicyRow } from "@alfred/db/schemas";
import { accountRepairTarget } from "@alfred/contracts/app-errors";
import {
  OAUTH_EXPECTED_ACCOUNT_PARAM,
  OAUTH_LOGIN_HINT_PARAM,
  type SameOriginPath,
} from "@alfred/contracts/oauth-return";
import { getGoogleMcpAccount } from "@alfred/integrations/google";
import { serverEnv } from "@alfred/env/server";
import { Elysia, t, type Context } from "elysia";
import { z } from "zod";
import {
  oauthHandshake,
  openConnect,
  recordMcpConnectionAct,
  settleConnect,
} from "@alfred/assistant/connections";
import {
  addUserMcpServer,
  boundedMcpErrorText,
  builtInProviderForEndpoint,
  ensureBuiltInConnection,
  getMcpConnectionManager,
  getMcpEndpointAuthorizer,
  inspectMcpToolLocal,
  listOwnedConnections,
  MCP_DEFAULT_REQUEST_TIMEOUT_MS,
  isAddUserMcpServerRefusal,
  isMcpAuthorizationChallenge,
  isMcpTransportFailure,
  mcpErrorCode,
  mcpConnectionRepair,
  McpOAuthAuthorizationRequiredError,
  mcpConnectionUsesOAuth,
  mcpConsentAsk,
  mcpOAuthClientConfiguration,
  mcpOAuthProviderForConnection,
  mcpServerSource,
  readMcpConnectionAlerts,
  readOwnedConnection,
  searchMcpToolsLocal,
  updateConnectionUnlessDisconnected,
  withMcpEndpointAuthorization,
  type McpConnectionManager,
  type McpConnectionSummary,
  type McpEndpointAuthorizer,
  type McpEndpointConnection,
  type McpEndpointNetworkPolicy,
  type McpOAuthProviderForConnectionInput,
} from "@alfred/assistant/connections/mcp";
import {
  clearMcpHealthMapping,
  clearMcpToolPolicy,
  listMcpRecoveryOperations,
  mcpUnresolvedInvocationGate,
  readMcpHealthMappingState,
  readMcpToolPolicyState,
  resolveMcpRecoveryOperation,
  retryMcpRecoveryOperation,
  reviewMcpHealthMapping,
  reviewMcpToolPolicy,
} from "@alfred/assistant/tool-runtime/mcp";
import { authMacro } from "./middleware/auth";
import { requireOnboarded } from "./middleware/onboarding";
import { returnToQuery, returnToSearch, returnToState, webUrl } from "./connections/return-to";

const callbackParamsSchema = z.object({ state: z.string().min(1) });

/** `McpOAuthProvider.state()` begins this handshake; the callback below completes it. */
const handshake = oauthHandshake("mcp");

const endpointAuthorizer = getMcpEndpointAuthorizer();

/** OAuth has no raw client, so it uses the client's default timeout. */
const OAUTH_NETWORK: McpEndpointNetworkPolicy = {
  requestTimeoutMs: MCP_DEFAULT_REQUEST_TIMEOUT_MS,
};

type McpOAuthCallbackProvider = Pick<
  ReturnType<typeof mcpOAuthProviderForConnection>,
  "matchesState" | "discoveryState" | "finishAuthorization"
>;

type McpOAuthCallbackConnection = Pick<McpConnection, "id" | "userId"> & {
  readonly server: McpEndpointConnection;
};

interface McpOAuthCallbackDependencies {
  endpointAuthorizer: McpEndpointAuthorizer;
  providerForConnection(input: McpOAuthProviderForConnectionInput): McpOAuthCallbackProvider;
  connectionManager: Pick<McpConnectionManager, "openWithNewGrant">;
}

/** The one callback phase where a transport failure can recover with stored tokens. */
class McpPostConsentHandshakeError extends Error {
  constructor(cause: unknown) {
    super("MCP connection handshake failed", { cause });
    this.name = "McpPostConsentHandshakeError";
  }
}

/** Keep one callback authorization capability alive through token exchange and reconnect. */
export async function completeMcpOAuthCallback(input: {
  connection: McpOAuthCallbackConnection;
  state: string;
  params: URLSearchParams;
  dependencies: McpOAuthCallbackDependencies;
}): Promise<void> {
  const { connection, dependencies } = input;

  return withMcpEndpointAuthorization(
    dependencies.endpointAuthorizer,
    connection.server,
    OAUTH_NETWORK,
    async (authorized) => {
      const provider = dependencies.providerForConnection({
        id: connection.id,
        userId: connection.userId,
        authorization: authorized.oauth,
      });

      if (!(await provider.matchesState(input.state))) {
        throw Errors.BadRequestError("Invalid or expired OAuth state");
      }

      if (!(await provider.discoveryState())) {
        throw Errors.BadRequestError("MCP OAuth discovery state is missing");
      }

      await provider.finishAuthorization(input.params);

      for (let attempt = 1; attempt <= 3; attempt += 1) {
        try {
          await dependencies.connectionManager.openWithNewGrant(connection.id);

          return;
        } catch (error) {
          if (!isMcpTransportFailure(error) || attempt === 3) {
            throw new McpPostConsentHandshakeError(error);
          }

          await updateConnectionUnlessDisconnected(connection.id, {
            status: "connecting",
            lastError: null,
            lastErrorCode: null,
          });
          await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
        }
      }
    },
  );
}

/**
 * One tile. `alert` is the alert of this row, if it has one, so the tile and the alert read one
 * repair and one reason.
 */
function connectionResult(connection: McpConnectionSummary, alert: McpConnectionAlert | undefined) {
  return {
    id: connection.id,
    label: connection.label,
    canonicalResource: connection.server.canonicalResource,
    endpointOrigin: connection.server.endpointOrigin,
    // Derived from the endpoint, never stored (ADR-0093).
    builtInProvider: builtInProviderForEndpoint(connection.server.endpointUrl) ?? null,
    status: connection.status,
    grantedScopes: connection.grantedScopes,
    requiredScopes: connection.requiredScopes,
    lastError: alert ? alert.lastError : connection.lastError,
    // Whether a reconnect can repair a failed row (ADR-0100 amendment 2026-12-12).
    repair: mcpConnectionRepair({
      ...connection,
      credentialUnopenable: alert?.credentialUnopenable ?? false,
    }),
    // Why the current catalog has no read side; the reads ask (ADR-0130 decision 9).
    readEndpointFault: connection.readEndpointFault,
    // The listed tools that the current catalog left out (ADR-0095 amendment 2026-12-12).
    refusedTools: connection.refusedTools,
    lastConnectedAt: connection.lastConnectedAt,
    updatedAt: connection.updatedAt,
    // Null until the first catalog revision exists.
    toolCount: connection.toolCount,
  };
}

/** Only browser-visible fields cross. The caller's contract parse validates the enum columns. */
function mcpToolPolicyResult(policy: McpToolPolicyRow): McpToolPolicy {
  return {
    riskTier: policy.riskTier,
    effectClass: policy.effectClass,
    retryContract: policy.retryContract,
    readClass: policy.readClass,
    outputKind: policy.outputKind,
    note: policy.reviewedNote,
    policyRevision: policy.policyRevision,
    reviewedAt: policy.reviewedAt?.toISOString() ?? null,
  };
}

/** The path owns the connection, so no review body or query field can name another one. */
function pathToolRef(connectionId: string, target: McpConnectionToolTarget): ExternalToolRef {
  return {
    kind: "mcp",
    connectionId,
    remoteName: target.remoteName,
    catalogRevision: target.catalogRevision,
  };
}

/** Only a missing connection is a 404. `not_found` and `catalog_stale` are typed 200 bodies. */
function mcpToolPolicyStateResult(
  state: Awaited<ReturnType<typeof readMcpToolPolicyState>>,
  ref: ExternalToolRef,
): McpToolPolicyState {
  switch (state.status) {
    case "reviewed":
      return mcpToolPolicyStateSchema.parse({
        status: "reviewed",
        ref,
        policy: mcpToolPolicyResult(state.policy),
        ruleTarget: state.ruleTarget,
      });
    case "drifted":
      return mcpToolPolicyStateSchema.parse({
        status: "drifted",
        ref,
        previous: mcpToolPolicyResult(state.previous),
        ruleTarget: state.ruleTarget,
      });
    case "unreviewed":
      return mcpToolPolicyStateSchema.parse({
        status: "unreviewed",
        ref,
        ruleTarget: state.ruleTarget,
      });
    case "catalog_stale":
      return mcpToolPolicyStateSchema.parse({ status: "catalog_stale", ref });
    case "not_found":
      return mcpToolPolicyStateSchema.parse({ status: "not_found", ref });
    case "connection_missing":
      throw Errors.NotFoundError("MCP connection not found");
    default:
      return assertNever(state, "MCP tool policy state");
  }
}

function mcpHealthMappingStateResult(
  state: Awaited<ReturnType<typeof readMcpHealthMappingState>>,
  ref: ExternalToolRef,
): McpHealthMappingWireState {
  switch (state.status) {
    case "reviewed":
      return mcpHealthMappingStateSchema.parse({ status: "reviewed", ref, mapping: state.mapping });
    case "drifted":
      return mcpHealthMappingStateSchema.parse({
        status: "drifted",
        ref,
        previous: state.previous,
      });
    case "invalid":
      return mcpHealthMappingStateSchema.parse({ status: "invalid", ref });
    case "unreviewed":
      return mcpHealthMappingStateSchema.parse({ status: "unreviewed", ref });
    case "catalog_stale":
      return mcpHealthMappingStateSchema.parse({ status: "catalog_stale", ref });
    case "not_found":
      return mcpHealthMappingStateSchema.parse({ status: "not_found", ref });
    case "not_read_only":
      return mcpHealthMappingStateSchema.parse({ status: "not_read_only", ref });
    case "connection_missing":
      throw Errors.NotFoundError("MCP connection not found");
    default:
      return assertNever(state, "MCP health mapping state");
  }
}

async function beginAuthorization(input: ConsentInput): Promise<URL | null> {
  const connection = await readOwnedConnection(input.connectionId, input.userId);

  if (!connection) throw Errors.NotFoundError("MCP connection not found");

  // `navigateToConsent` closed the client and left another status, so this is a later Disconnect.
  if (connection.status === "disconnected") {
    throw Errors.ConflictError("The MCP connection was disconnected");
  }

  // API-key and no-auth connections reopen through the manager below, without OAuth discovery.
  if (!mcpConnectionUsesOAuth(connection)) return null;

  const consent = mcpConsentAsk(connection, { forced: input.forceReauthorization === true });

  try {
    return await withMcpEndpointAuthorization(
      endpointAuthorizer,
      connection.server,
      OAUTH_NETWORK,
      async (authorized) => {
        const provider = mcpOAuthProviderForConnection({
          id: connection.id,
          userId: connection.userId,
          authorization: authorized.oauth,
          ...(input.returnTo === undefined ? {} : { returnTo: input.returnTo }),
          openConnect: async () => {
            const service = mcpServerSource({ ...connection.server, id: connection.serverId });

            return service ? openConnect({ userId: connection.userId, service }) : undefined;
          },
        });

        await provider.authorize({
          ...(consent.forceReauthorization ? { forceReauthorization: true } : {}),
          ...(consent.scope ? { scope: consent.scope } : {}),
        });

        return null;
      },
    );
  } catch (error) {
    // The SDK throws to ask for a consent screen. That is the normal path.
    if (error instanceof McpOAuthAuthorizationRequiredError) {
      await updateConnectionUnlessDisconnected(connection.id, {
        status: "auth_required",
        // A consent ask, not a fault, so it has no code.
        lastError: consent.pendingMessage,
        lastErrorCode: null,
      });

      return error.authorizationUrl;
    }

    // Record it here, not in the callback: the authorizer can refuse before the callback runs.
    await updateConnectionUnlessDisconnected(connection.id, {
      status: "failed",
      lastError: boundedMcpErrorText(error),
      lastErrorCode: mcpErrorCode(error),
    });
    throw error;
  }
}

/**
 * A built-in that its integration connects has no consent door of its own. Send the browser to
 * that integration's connect route, which also opens this row (owner rule 2026-11-13).
 *
 * A Google Workspace server borrows the oldest Google row (ADR-0126), so the consent opens on
 * that account and the callback refuses another one (ADR-0138 amendment 2026-12-07, decisions 1
 * and 5). With no Google row, nothing is borrowed, and the consent connects a first account.
 */
async function redirectToOwnerConnect(
  set: Context["set"],
  userId: string,
  provider: BuiltInMCPProvider,
  returnTo?: SameOriginPath,
): Promise<null> {
  const query = new URLSearchParams(returnToSearch(returnTo));

  if (BUILT_IN_MCP_CATALOG[provider].connectedBy === "google") {
    const borrowed = await getGoogleMcpAccount(userId);

    if (borrowed) {
      const { address, accountId } = accountRepairTarget({ provider: "google", ...borrowed });
      query.set(OAUTH_LOGIN_HINT_PARAM, address);
      query.set(OAUTH_EXPECTED_ACCOUNT_PARAM, accountId);
    }
  }

  const search = query.size > 0 ? `?${query.toString()}` : "";

  set.status = 302;
  // An API route, so it goes on the API origin (`BETTER_AUTH_URL`).
  set.headers["Location"] =
    `${serverEnv().BETTER_AUTH_URL.replace(/\/$/, "")}${builtInMCPConnectPath(provider)}${search}`;

  return null;
}

/** The built-in of an owned row when its integration owns its lifecycle, or `undefined`. */
async function integrationConnectedBuiltIn(
  connectionId: string,
  userId: string,
): Promise<BuiltInMCPProvider | undefined> {
  const owned = await readOwnedConnection(connectionId, userId);
  const provider = owned ? builtInProviderForEndpoint(owned.server.endpointUrl) : undefined;

  return provider !== undefined && BUILT_IN_MCP_CATALOG[provider].connectedBy !== null
    ? provider
    : undefined;
}

/**
 * These are browser navigations, so send errors back to the card. The row carries the reason.
 * A success with a return path goes to that path.
 */
function redirectToIntegrations(set: Context["set"], returnTo?: SameOriginPath): null {
  set.status = 302;
  set.headers["Location"] = webUrl(returnTo ?? "/integrations");

  return null;
}

interface ConsentInput {
  connectionId: string;
  userId: string;
  forceReauthorization?: boolean;
  /** The web path to end on, such as the chat thread of a repair offer. */
  returnTo?: SameOriginPath;
}

/**
 * The user connects a disconnected connection, and it opens with no consent screen. A connection
 * that was not disconnected only reopens on its stored grant, so that is not an act.
 */
async function recordReopen(
  before: NonNullable<Awaited<ReturnType<typeof readOwnedConnection>>>,
  startedAt: Date,
): Promise<void> {
  if (before.status !== "disconnected") return;

  await recordMcpConnectionAct({ kind: "connect", connection: before, startedAt }, "own");
}

/**
 * The one consent door: close the live client, then redirect to the consent screen or open the
 * client. The close is in here so that no route can omit it (ADR-0093 rule 3).
 */
async function navigateToConsent(set: Context["set"], input: ConsentInput): Promise<null> {
  const manager = getMcpConnectionManager();

  try {
    const startedAt = new Date();
    // Read it before the close, which moves the status.
    const before = await readOwnedConnection(input.connectionId, input.userId);

    if (!before || !(await manager.closeForConsent(input.connectionId, input.userId))) {
      throw Errors.NotFoundError("MCP connection not found");
    }

    const authorizationUrl = await beginAuthorization(input);

    if (authorizationUrl) {
      set.status = 302;
      set.headers["Location"] = authorizationUrl.href;

      return null;
    }

    await manager.getReadyClient(input.connectionId);
    await recordReopen(before, startedAt);
  } catch (error) {
    // A missing row has no card to show the reason, so it stays a 404.
    if (isApiError(error, "NOT_FOUND")) throw error;

    return redirectToIntegrations(set);
  }

  return redirectToIntegrations(set, input.returnTo);
}

/** MCP connections: built-ins and owner-added URLs share one consent flow. */
export const mcpIntegrationRoutes = new Elysia({
  prefix: "/api/integrations/mcp",
  normalize: "typebox",
})
  .use(authMacro)
  .use(requireOnboarded)
  .guard({ auth: true, requireOnboarded: true }, (app) =>
    app
      .get("/connections", async ({ user }) => {
        const [connections, alerts] = await Promise.all([
          listOwnedConnections(user.id),
          readMcpConnectionAlerts(user.id),
        ]);

        // The alert read runs the vault test. A `disconnected` row has no alert, but only a
        // `failed` row can read as other than `reconnect`, so the gap changes no repair.
        const alertsById = new Map(alerts.map((alert) => [alert.connectionId, alert]));

        return {
          connections: connections.map((connection) =>
            connectionResult(connection, alertsById.get(connection.id)),
          ),
        };
      })
      // Add a server by URL. `auth_required` returns the id to send to `/connections/:id/authorize`.
      .post(
        "/connections",
        async ({ body, request, user }) => {
          try {
            const result = await addUserMcpServer({
              userId: user.id,
              endpointUrl: body.endpointUrl,
              // The probe writes nothing, so a closed tab may abort it.
              signal: request.signal,
              ...(body.label !== undefined ? { label: body.label } : {}),
              ...(body.auth !== undefined ? { auth: body.auth } : {}),
            });

            return { outcome: result.outcome, connectionId: result.connectionId };
          } catch (error) {
            // A bad URL is a 400. Our own failures stay a 500.
            if (!isAddUserMcpServerRefusal(error)) throw error;

            throw Errors.BadRequestError(boundedMcpErrorText(error));
          }
        },
        { body: mcpAddServerBodySchema },
      )
      // Read only: it never repairs a row.
      .get(
        "/recovery",
        async ({ query, user }) =>
          listMcpRecoveryOperations({
            userId: user.id,
            ...(query.cursor ? { cursor: query.cursor } : {}),
          }),
        { query: mcpRecoveryOperationsPageQuerySchema },
      )
      .post(
        "/recovery/:invocationId/resolve",
        async ({ body, params, user }) =>
          resolveMcpRecoveryOperation({
            userId: user.id,
            invocationId: params.invocationId,
            decision: body.decision,
          }),
        {
          params: t.Object({ invocationId: t.String({ minLength: 1 }) }),
          body: mcpRecoveryDecisionBodySchema,
        },
      )
      // No request signal: a closed tab must not abort a write that may already be delivered.
      .post(
        "/recovery/:invocationId/successor",
        async ({ params, user }) =>
          retryMcpRecoveryOperation({
            userId: user.id,
            invocationId: params.invocationId,
          }),
        {
          params: t.Object({ invocationId: t.String({ minLength: 1 }) }),
          body: t.Undefined(),
        },
      )
      // One route for every built-in in `BUILT_IN_MCP_CATALOG`.
      .get(
        "/built-ins/:provider/connect",
        async ({ params, user, set }) => {
          // A card cannot produce an unknown provider, so it is a 404, not a redirect.
          if (!isBuiltInMCPProvider(params.provider)) {
            throw Errors.NotFoundError("Unknown built-in MCP provider");
          }

          if (BUILT_IN_MCP_CATALOG[params.provider].connectedBy !== null) {
            return redirectToOwnerConnect(set, user.id, params.provider);
          }

          let connectionId: string;

          try {
            // Inside the try: it can fail, and a navigation must not show a 500 page.
            connectionId = (await ensureBuiltInConnection(user.id, params.provider)).id;
          } catch {
            return redirectToIntegrations(set);
          }

          return navigateToConsent(set, { connectionId, userId: user.id });
        },
        { params: t.Object({ provider: t.String({ minLength: 1 }) }) },
      )
      // Consent for a stored connection. It does not force a consent screen; `reconsent` does.
      .get(
        "/connections/:id/authorize",
        async ({ params, query, user, set }) => {
          const { returnTo } = returnToState(query.returnTo);
          const connectedBy = await integrationConnectedBuiltIn(params.id, user.id);

          if (connectedBy) return redirectToOwnerConnect(set, user.id, connectedBy, returnTo);

          return navigateToConsent(set, {
            connectionId: params.id,
            userId: user.id,
            ...(returnTo === undefined ? {} : { returnTo }),
          });
        },
        {
          params: t.Object({ id: t.String({ minLength: 1 }) }),
          query: t.Object(returnToQuery),
        },
      )
      .get(
        "/connections/:id/reconsent",
        async ({ params, user, set }) => {
          const connectedBy = await integrationConnectedBuiltIn(params.id, user.id);

          if (connectedBy) return redirectToOwnerConnect(set, user.id, connectedBy);

          return navigateToConsent(set, {
            connectionId: params.id,
            userId: user.id,
            forceReauthorization: true,
          });
        },
        { params: t.Object({ id: t.String({ minLength: 1 }) }) },
      )
      .post(
        "/connections/:id/reconnect",
        async ({ params, user }) => {
          const startedAt = new Date();
          const before = await readOwnedConnection(params.id, user.id);

          if (!before) throw Errors.NotFoundError("MCP connection not found");

          // The manager keeps the published catalog if the remote is down between close and open.
          const reconnected = await getMcpConnectionManager().reconnect(params.id, user.id);

          switch (reconnected.outcome) {
            case "connected":
              await recordReopen(before, startedAt);

              return { status: "connected" as const };
            // Not a failure: the row is `auth_required` and the card now offers consent.
            case "auth_required":
              return { status: "auth_required" as const };
            case "not_found":
              throw Errors.NotFoundError("MCP connection not found");
            case "failed":
              throw Errors.BadRequestError(reconnected.lastError);
            default:
              return assertNever(reconnected, "MCP reconnect outcome");
          }
        },
        { params: t.Object({ id: t.String({ minLength: 1 }) }) },
      )
      .post(
        "/connections/:id/disconnect",
        async ({ params, user }) => {
          // Its integration's disconnect ends it too, so a second control would split one connection.
          const connectedBy = await integrationConnectedBuiltIn(params.id, user.id);

          if (connectedBy) {
            throw Errors.BadRequestError(
              `Disconnect ${BUILT_IN_MCP_CATALOG[connectedBy].label} on its account card`,
            );
          }

          const owned = await readOwnedConnection(params.id, user.id);

          if (!owned || !(await getMcpConnectionManager().disconnect(params.id, user.id))) {
            throw Errors.NotFoundError("MCP connection not found");
          }

          // A retry disconnects again, so an error here does not lose the act.
          await recordMcpConnectionAct({ kind: "disconnect", connection: owned }, "own");

          return { status: "disconnected" as const };
        },
        { params: t.Object({ id: t.String({ minLength: 1 }) }) },
      )
      // A built-in is a 400: its label resets on the next connect.
      .patch(
        "/connections/:id",
        async ({ body, params, user }) => {
          const renamed = await getMcpConnectionManager().rename(params.id, user.id, body.label);

          if (renamed.outcome === "built_in") {
            throw Errors.BadRequestError("A built-in MCP connection cannot be renamed");
          }

          if (renamed.outcome === "not_found") {
            throw Errors.NotFoundError("MCP connection not found");
          }

          return { id: renamed.id, label: renamed.label };
        },
        {
          params: t.Object({ id: t.String({ minLength: 1 }) }),
          body: mcpRenameConnectionBodySchema,
        },
      )
      // Refused while an invocation is unresolved: resolve it first, then remove.
      .delete(
        "/connections/:id",
        async ({ params, user }) => {
          const outcome = await getMcpConnectionManager().remove(
            params.id,
            user.id,
            mcpUnresolvedInvocationGate,
          );

          if (outcome === "blocked") {
            throw Errors.ConflictError(
              "Resolve the pending MCP operation before removing this connection",
            );
          }

          if (outcome === "not_found") {
            throw Errors.NotFoundError("MCP connection not found");
          }

          return { id: params.id, ok: true as const };
        },
        { params: t.Object({ id: t.String({ minLength: 1 }) }) },
      )
      // Reads the stored catalog only; never dials the remote. The query omits `connectionId`.
      // The `cursor` still names a connection; `searchMcpToolsLocal` refuses one off the path.
      .get(
        "/connections/:id/tools",
        async ({ params, query, user }) => {
          return searchMcpToolsLocal({ userId: user.id, ...query, connectionId: params.id });
        },
        {
          params: t.Object({ id: t.String({ minLength: 1 }) }),
          query: mcpToolSearchInputSchema.omit({ connectionId: true, namespace: true }),
        },
      )
      // A stale `catalogRevision` answers `catalog_stale` (ADR-0094).
      .get(
        "/connections/:id/tools/inspect",
        async ({ params, query, user }) => {
          return inspectMcpToolLocal({ userId: user.id, ref: pathToolRef(params.id, query) });
        },
        {
          params: t.Object({ id: t.String({ minLength: 1 }) }),
          query: mcpConnectionToolTargetSchema,
        },
      )
      // Policy review (ADR-0088 / ADR-0096). The connection always comes from the path.
      .get(
        "/connections/:id/tools/policy",
        async ({ params, query, user }) => {
          const ref = pathToolRef(params.id, query);

          return mcpToolPolicyStateResult(
            await readMcpToolPolicyState({ userId: user.id, ref }),
            ref,
          );
        },
        {
          params: t.Object({ id: t.String({ minLength: 1 }) }),
          query: mcpConnectionToolTargetSchema,
        },
      )
      .put(
        "/connections/:id/tools/policy",
        async ({ body, params, user }) => {
          const ref = pathToolRef(params.id, body);

          const state = await reviewMcpToolPolicy({
            userId: user.id,
            ref,
            riskTier: body.riskTier,
            effectClass: body.effectClass,
            retryContract: body.retryContract,
            readClass: body.readClass,
            outputKind: body.outputKind,
            note: body.note,
          });

          if (state.status === "catalog_stale") {
            throw Errors.ConflictError(
              "The MCP catalog changed; refresh and review the tool again",
            );
          }

          if (state.status === "not_found") {
            throw Errors.NotFoundError("MCP tool not found in the current catalog");
          }

          return mcpToolPolicyStateResult(state, ref);
        },
        {
          params: t.Object({ id: t.String({ minLength: 1 }) }),
          body: mcpToolPolicyReviewInputSchema,
        },
      )
      .delete(
        "/connections/:id/tools/policy",
        async ({ body, params, user }) => {
          const ref = pathToolRef(params.id, body);

          const state = await clearMcpToolPolicy({ userId: user.id, ref });

          if (state.status === "catalog_stale") {
            throw Errors.ConflictError(
              "The MCP catalog changed; refresh and clear the review again",
            );
          }

          if (state.status === "not_found") {
            throw Errors.NotFoundError("MCP tool not found in the current catalog");
          }

          return mcpToolPolicyStateResult(state, ref);
        },
        {
          params: t.Object({ id: t.String({ minLength: 1 }) }),
          body: mcpConnectionToolTargetSchema,
        },
      )
      // Health mapping. Same server-derived hash and revision lock as policy review.
      .get(
        "/connections/:id/tools/health-mapping",
        async ({ params, query, user }) => {
          const ref = pathToolRef(params.id, query);

          return mcpHealthMappingStateResult(
            await readMcpHealthMappingState({ userId: user.id, ref }),
            ref,
          );
        },
        {
          params: t.Object({ id: t.String({ minLength: 1 }) }),
          query: mcpConnectionToolTargetSchema,
        },
      )
      .put(
        "/connections/:id/tools/health-mapping",
        async ({ body, params, user }) => {
          const ref = pathToolRef(params.id, body);

          const state = await reviewMcpHealthMapping({
            userId: user.id,
            ref,
            readOnly: body.readOnly,
            definition: body.definition,
            note: body.note,
          });

          if (state.status === "catalog_stale") {
            throw Errors.ConflictError(
              "The MCP catalog changed; refresh and review the health mapping again",
            );
          }

          if (state.status === "not_found") {
            throw Errors.NotFoundError("MCP tool not found in the current catalog");
          }

          if (state.status === "not_read_only") {
            throw Errors.BadRequestError("MCP health mappings require a read-only descriptor");
          }

          return mcpHealthMappingStateResult(state, ref);
        },
        {
          params: t.Object({ id: t.String({ minLength: 1 }) }),
          body: mcpHealthMappingReviewInputSchema,
        },
      )
      .delete(
        "/connections/:id/tools/health-mapping",
        async ({ body, params, user }) => {
          const ref = pathToolRef(params.id, body);

          const state = await clearMcpHealthMapping({ userId: user.id, ref });

          if (state.status === "catalog_stale") {
            throw Errors.ConflictError(
              "The MCP catalog changed; refresh and clear the health mapping again",
            );
          }

          if (state.status === "not_found") {
            throw Errors.NotFoundError("MCP tool not found in the current catalog");
          }

          return mcpHealthMappingStateResult(state, ref);
        },
        {
          params: t.Object({ id: t.String({ minLength: 1 }) }),
          body: mcpConnectionToolTargetSchema,
        },
      ),
  )
  // The Client ID Metadata Document, not the RFC 7591 body. There is none on an `http://` base.
  .get("/client-metadata", () => {
    const { clientMetadataDocument } = mcpOAuthClientConfiguration();

    if (!clientMetadataDocument) {
      throw Errors.NotFoundError("MCP client metadata is served over HTTPS only");
    }

    return clientMetadataDocument;
  })
  .get("/callback", async ({ request, set }) => {
    const params = new URL(request.url).searchParams;
    const parsed = callbackParamsSchema.safeParse({ state: params.get("state") });

    if (!parsed.success) throw Errors.BadRequestError("Missing or invalid OAuth state");

    const { userId, connectionId, returnTo, connectionActId } = await handshake.complete(
      parsed.data.state,
    );

    return settleConnect({ id: connectionActId, userId }, async () => {
      const connection = await readOwnedConnection(connectionId, userId);

      if (!connection) throw Errors.BadRequestError("MCP connection no longer exists");

      const account = {
        account: { kind: "mcp_connection", connectionId: connection.id },
        accountLabel: connection.label,
      } as const;

      try {
        await completeMcpOAuthCallback({
          connection,
          state: parsed.data.state,
          // URLSearchParams lets the SDK validate `iss` before it reads errors or redeems the code.
          params,
          dependencies: {
            endpointAuthorizer,
            providerForConnection: mcpOAuthProviderForConnection,
            connectionManager: getMcpConnectionManager(),
          },
        });
      } catch (error) {
        if (
          !(error instanceof McpOAuthAuthorizationRequiredError) &&
          !(error instanceof McpPostConsentHandshakeError && isMcpAuthorizationChallenge(error))
        ) {
          await updateConnectionUnlessDisconnected(connection.id, {
            status:
              error instanceof McpPostConsentHandshakeError && isMcpTransportFailure(error)
                ? "connecting"
                : "failed",
            lastError: boundedMcpErrorText(error),
            lastErrorCode: mcpErrorCode(error),
          });
        }

        // The provider made the grant before the handshake with the server failed.
        return {
          end: {
            outcome:
              error instanceof McpPostConsentHandshakeError
                ? "done"
                : params.has("error")
                  ? "refused"
                  : "failed",
            ...account,
          },
          value: redirectToIntegrations(set),
        };
      }

      return {
        end: { outcome: "done", ...account },
        value: redirectToIntegrations(set, returnTo),
      };
    });
  });
