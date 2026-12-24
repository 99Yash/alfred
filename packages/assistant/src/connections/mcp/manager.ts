/**
 * Builds live `McpRawClient`s from `mcp_connections` rows on demand: connect,
 * refresh the catalog, insert the revision, and promote it only while that generation is live.
 * Tests inject `clientFactory` and `persistence` to run offline.
 *
 * The only Effect module in Alfred (ADR-0114). Rules for an edit here:
 * - Each public method returns a `Promise`. No exported signature names an Effect type.
 * - An interrupt abandons a pending promise; the promise still runs. So code in a lifecycle
 *   fiber reaches persistence only through `lifecycleStore`, where each write is uninterruptible.
 *   The public methods run outside any fiber and call `#persistence` directly.
 * - A scope runs its finalizers in reverse order: fibers forked into it stop before the client closes.
 * - `Effect.forkIn` on a closed scope interrupts the new fiber at once.
 * - At the `Promise` boundary (`#settle`), an interrupt becomes `McpClientError("not_connected")`.
 */

import type { ExternalToolRef } from "@alfred/contracts";
import { logger } from "@alfred/logging";
import { Cause, Effect, Exit, Fiber, Scope } from "effect";
import {
  MCP_RECONNECT_MESSAGE,
  McpRawClient,
  type McpCallEnvelope,
  type McpCatalogSnapshot,
  type McpClientAuth,
  type McpPreparedToolCall,
} from "./client";
import { readApiKeyAuthForConnection } from "./api-key";
import {
  builtInBorrowsGoogleCredential,
  builtInClientPolicy,
  builtInProviderForEndpoint,
} from "./built-ins";
import { MCP_CONSENT_REQUIRED_MESSAGE, mcpConnectionUsesOAuth } from "./consent";
import { getMcpEndpointAuthorizer } from "./endpoint-authorization";
import {
  GOOGLE_RECONNECT_MESSAGE,
  googleCredentialTokenSession,
} from "./google-credential-session";
import {
  boundedMcpErrorText,
  isMcpAuthorizationChallenge,
  McpClientError,
  mcpErrorCode,
  type McpClientErrorCode,
} from "./errors";
import {
  compareAndSetCatalogRevision,
  deleteOwnedConnection,
  insertCatalogRevision,
  markConnectionGrantEnded,
  markConsentTeardown,
  readConnection,
  readOwnedConnection,
  renameOwnedConnection,
  updateConnection,
  updateConnectionUnlessDisconnected,
  type McpConnectionRemovalGate,
  type McpConnectionRemovalOutcome,
  type McpConnectionWithServer,
  type McpConnectionUpdate,
} from "./persistence";
import type { McpNegotiatedServer } from "./protocol";
import { McpOAuthAuthorizationRequiredError, mcpOAuthProviderForConnection } from "./oauth";
import { startMcpTraceSpan, type McpTraceContext } from "./trace";

export type McpClientFactory = (
  connection: McpConnectionWithServer,
) => McpRawClient | Promise<McpRawClient>;

export interface McpConnectionManagerPersistence {
  readConnection: typeof readConnection;
  readOwnedConnection: typeof readOwnedConnection;
  updateConnection: typeof updateConnection;
  updateConnectionUnlessDisconnected: typeof updateConnectionUnlessDisconnected;
  markConsentTeardown: typeof markConsentTeardown;
  renameOwnedConnection: typeof renameOwnedConnection;
  deleteOwnedConnection: typeof deleteOwnedConnection;
  insertCatalogRevision: typeof insertCatalogRevision;
  compareAndSetCatalogRevision: typeof compareAndSetCatalogRevision;
  markConnectionGrantEnded: typeof markConnectionGrantEnded;
}

export interface McpConnectionManagerOptions {
  clientFactory?: McpClientFactory;
  persistence?: McpConnectionManagerPersistence;
}

const DEFAULT_PERSISTENCE: McpConnectionManagerPersistence = {
  readConnection,
  readOwnedConnection,
  updateConnection,
  updateConnectionUnlessDisconnected,
  markConsentTeardown,
  renameOwnedConnection,
  deleteOwnedConnection,
  insertCatalogRevision,
  compareAndSetCatalogRevision,
  markConnectionGrantEnded,
};

/** Rename result, one per HTTP route branch. */
export type McpConnectionRenameOutcome =
  | { outcome: "renamed"; id: string; label: string }
  | { outcome: "not_found" }
  | { outcome: "built_in" };

/** Reconnect result, one per HTTP route branch. */
export type McpConnectionReconnectOutcome =
  | { outcome: "connected" }
  | { outcome: "auth_required" }
  | { outcome: "not_found" }
  | { outcome: "failed"; lastError: string };

const MAX_CATALOG_STABILIZATION_ATTEMPTS = 3;

/**
 * A disconnect also clears the revision pointer: catalog readers check the
 * pointer, not `status`. Unconditional, not compare-and-set.
 */
const DISCONNECTED_PATCH: McpConnectionUpdate = {
  status: "disconnected",
  currentCatalogRevisionId: null,
};

type McpManagerCloseIntent =
  | "shutdown"
  | "failure"
  | "disconnect"
  // Close only; the row is already deleted.
  | "removal"
  // Close only; the next generation writes the status.
  | "credential_replaced"
  // Close only; `markGrantEnded` already wrote `auth_required`.
  | "grant_ended"
  // A teardown before a new consent or a reconnect: not a disconnect.
  | "consent";

/** The intents that are an owner action on the connection. */
function isOwnerCloseIntent(intent: McpManagerCloseIntent): boolean {
  return intent === "disconnect" || intent === "consent" || intent === "removal";
}

/**
 * One live client for one connection. `scope` owns the client and every fiber
 * that works on it, so closing the scope interrupts them and then closes the client.
 * A fiber stops at its next step after an interrupt; durable writes finish first (`write`).
 */
interface McpManagerGeneration {
  readonly connectionId: string;
  readonly scope: Scope.Closeable;
  /** Null for a closing tombstone. */
  start: Fiber.Fiber<McpRawClient, unknown> | null;
  /** Set when the start publishes a catalog. */
  client: McpRawClient | null;
  refresh: Fiber.Fiber<void, unknown> | null;
  refreshDirty: boolean;
  /** Set once, by the first close. A closing generation admits no caller. */
  closing: Promise<void> | null;
  closeIntent: McpManagerCloseIntent | null;
  /** The fault of a failure close, as the row stores it. */
  closeFailure: { text: string; code: McpClientErrorCode | null } | null;
}

function newGeneration(connectionId: string): McpManagerGeneration {
  return {
    connectionId,
    scope: Scope.makeUnsafe(),
    start: null,
    client: null,
    refresh: null,
    refreshDirty: false,
    closing: null,
    closeIntent: null,
    closeFailure: null,
  };
}

/** A promise step. An interrupt abandons it at once. */
function step<A>(run: (signal: AbortSignal) => PromiseLike<A>): Effect.Effect<A, unknown> {
  return Effect.tryPromise({ try: run, catch: (error) => error });
}

/** A durable write. An interrupt waits for it, so a close never races a write it abandoned. */
function write<A>(run: () => PromiseLike<A>): Effect.Effect<A, unknown> {
  return Effect.uninterruptible(step(run));
}

function closeQuietly(client: McpRawClient): Effect.Effect<void> {
  // oxlint-disable-next-line alfred/no-swallowed-catch -- the scope release of a client that is going away; the fault that closed the scope is already reported
  return Effect.promise(() => client.close().catch(() => undefined));
}

function bothSignals(caller: AbortSignal | undefined, fiber: AbortSignal): AbortSignal {
  return caller ? AbortSignal.any([caller, fiber]) : fiber;
}

/**
 * The persistence port for lifecycle fibers (ADR-0114 D3). A read stops on an interrupt.
 * A write cannot be interrupted, so a close waits for a write that started. Code in a
 * lifecycle fiber reaches persistence only through this port. The client's OAuth callbacks
 * write outside it (ADR-0114 residual risk).
 */
function lifecycleStore(persistence: McpConnectionManagerPersistence) {
  return {
    readConnection: (connectionId: string) => step(() => persistence.readConnection(connectionId)),
    updateConnection: (connectionId: string, patch: McpConnectionUpdate) =>
      write(() => persistence.updateConnection(connectionId, patch)),
    markConsentTeardown: (connectionId: string) =>
      write(() => persistence.markConsentTeardown(connectionId)),
    insertCatalogRevision: (
      input: Parameters<McpConnectionManagerPersistence["insertCatalogRevision"]>[0],
    ) => write(() => persistence.insertCatalogRevision(input)),
    compareAndSetCatalogRevision: (
      input: Parameters<McpConnectionManagerPersistence["compareAndSetCatalogRevision"]>[0],
    ) => write(() => persistence.compareAndSetCatalogRevision(input)),
  };
}

/** A start failure that writes `auth_required`: the server asks for consent or rejects the stored grant. */
function needsConsent(err: unknown, connection: McpConnectionWithServer): boolean {
  return (
    err instanceof McpOAuthAuthorizationRequiredError ||
    ((connection.credentialId !== null ||
      builtInBorrowsGoogleCredential(connection.server.endpointUrl)) &&
      isMcpAuthorizationChallenge(err))
  );
}

/**
 * Who opens a client. `owner`: an owner add. `use`: every other open. Only `owner` opens a
 * `disconnected` row (SM-12). A consent, a reconnect, or a new grant first moves the row out of
 * `disconnected` and then opens as `use`, so a later Disconnect wins.
 */
type McpOpener = "owner" | "use";

/** A `use` open of a row that the owner disconnected. Nothing is written: the row stays as is. */
class McpConnectionDisconnectedError extends McpClientError {
  constructor(connectionId: string) {
    super(
      "not_connected",
      `MCP connection '${connectionId}' is disconnected. The owner must connect it again.`,
    );
    this.name = "McpConnectionDisconnectedError";
  }
}

/** The tile text of an adopted grant until its client opens. */
const ADOPTED_GRANT_PENDING_MESSAGE = "Alfred is opening this connection with a new sign-in.";

/** The `lastError` of a start that needs consent. A borrowed token names the Google reconnect. */
function consentMessage(err: unknown, connection: McpConnectionWithServer): string {
  if (builtInBorrowsGoogleCredential(connection.server.endpointUrl)) {
    return GOOGLE_RECONNECT_MESSAGE;
  }

  return err instanceof McpOAuthAuthorizationRequiredError
    ? MCP_CONSENT_REQUIRED_MESSAGE
    : boundedMcpErrorText(err);
}

class McpConnectionNotFoundError extends Error {
  constructor(connectionId: string) {
    super(`MCP connection '${connectionId}' does not exist`);
    this.name = "McpConnectionNotFoundError";
  }
}

/**
 * Pick the auth mode for a stored connection: a built-in that borrows the Google credential
 * first (ADR-0126), then API key, then OAuth, else `none`.
 * The client cannot import `@alfred/db`, so this is the only production resolver.
 */
async function resolveMcpClientAuth(connection: McpConnectionWithServer): Promise<McpClientAuth> {
  if (builtInBorrowsGoogleCredential(connection.server.endpointUrl)) {
    return { mode: "borrowed", session: googleCredentialTokenSession(connection.userId) };
  }

  const reader = await readApiKeyAuthForConnection(connection.id, connection.userId);

  if (reader !== undefined) return { mode: "api_key", reader };

  if (mcpConnectionUsesOAuth(connection)) {
    return {
      mode: "oauth",
      provider: (authorization) =>
        mcpOAuthProviderForConnection({
          id: connection.id,
          userId: connection.userId,
          authorization,
        }),
    };
  }

  return { mode: "none" };
}

/** Production factory. The transport gets only a token reader, so it cannot refresh and replay a call. */
function liveClientFactory(): McpClientFactory {
  const endpointAuthorizer = getMcpEndpointAuthorizer();

  return async (connection) => {
    const auth = await resolveMcpClientAuth(connection);

    return new McpRawClient({
      connectionId: connection.id,
      endpoint: connection.server,
      endpointAuthorizer,
      auth,
      // ADR-0094/0095 policy from the registry; the client does not read it itself.
      ...builtInClientPolicy(connection.server.endpointUrl),
      // A borrowed token: only a Google reconnect repairs it, so the row names that.
      ...(auth.mode === "borrowed"
        ? {
            onAuthorizationRequired: async () => {
              await updateConnectionUnlessDisconnected(connection.id, {
                status: "auth_required",
                lastError: GOOGLE_RECONNECT_MESSAGE,
                lastErrorCode: "authorization_required",
              });
            },
            onInsufficientScope: async (requiredScopes: string[]) => {
              const suffix =
                requiredScopes.length > 0 ? ` Required: ${requiredScopes.join(", ")}.` : "";

              await updateConnectionUnlessDisconnected(connection.id, {
                status: "auth_required",
                lastError: `${GOOGLE_RECONNECT_MESSAGE}${suffix}`,
                lastErrorCode: "insufficient_scope",
              });
            },
          }
        : {}),
      // OAuth only: an API-key connection has no consent screen to send back to.
      ...(auth.mode === "oauth"
        ? {
            onAuthorizationRequired: async () => {
              await updateConnectionUnlessDisconnected(connection.id, {
                status: "auth_required",
                lastError: MCP_RECONNECT_MESSAGE,
                lastErrorCode: "authorization_required",
              });
            },
            onInsufficientScope: async (requiredScopes: string[]) => {
              const suffix =
                requiredScopes.length > 0 ? ` Required: ${requiredScopes.join(", ")}.` : "";

              await updateConnectionUnlessDisconnected(connection.id, {
                status: "auth_required",
                requiredScopes,
                lastError: `Reconnect this MCP server to grant additional permissions.${suffix}`,
                lastErrorCode: "insufficient_scope",
              });
            },
          }
        : {}),
    });
  };
}

export class McpConnectionManager {
  readonly #generations = new Map<string, McpManagerGeneration>();
  readonly #activeRevisionIds = new Map<string, string>();
  readonly #clientFactory: McpClientFactory;
  readonly #persistence: McpConnectionManagerPersistence;
  readonly #store: ReturnType<typeof lifecycleStore>;
  /** Ids being deleted. Admission refuses them; a successful delete closes the live generation. */
  readonly #removals = new Set<string>();
  #shuttingDown = false;

  constructor(options: McpConnectionManagerOptions = {}) {
    this.#clientFactory = options.clientFactory ?? liveClientFactory();
    this.#persistence = options.persistence ?? DEFAULT_PERSISTENCE;
    this.#store = lifecycleStore(this.#persistence);
  }

  /**
   * A connected client with a published catalog, cached per connection. On failure, mark the row
   * `failed`. It never opens a `disconnected` row: only {@link openForOwner} does (SM-12).
   */
  async getReadyClient(connectionId: string, trace?: McpTraceContext): Promise<McpRawClient> {
    return this.#getReadyClientRetrying(connectionId, "use", trace);
  }

  /** {@link getReadyClient} for an owner add. It opens a `disconnected` row too. */
  async openForOwner(connectionId: string): Promise<McpRawClient> {
    return this.#getReadyClientRetrying(connectionId, "owner");
  }

  /**
   * Open on a grant that was stored now. A client on the grant before it must not stay (ADR-0093
   * rule 3), so drop that client first. The grant store moved the row to `connecting`, so a
   * `disconnected` row here is a later Disconnect, and it wins.
   */
  async openWithNewGrant(connectionId: string): Promise<McpRawClient> {
    await this.invalidateLiveClient(connectionId);

    return this.getReadyClient(connectionId);
  }

  /**
   * Open a row that recovery claimed. The row is not `ready`, so a client that is already open does
   * not match it, and a cached client writes no status. Drop it. A start that runs now stays.
   */
  async reopenForRecovery(connectionId: string): Promise<McpRawClient> {
    if (this.#generations.get(connectionId)?.client) await this.invalidateLiveClient(connectionId);

    return this.getReadyClient(connectionId);
  }

  async #getReadyClientRetrying(
    connectionId: string,
    opener: McpOpener,
    trace?: McpTraceContext,
  ): Promise<McpRawClient> {
    try {
      return await this.#getReadyClient(connectionId, opener, trace);
    } catch (err) {
      // The start renewed a rejected token. One more start uses it.
      if (!(err instanceof McpClientError) || err.code !== "token_rejected") throw err;

      return this.#getReadyClient(connectionId, opener, trace);
    }
  }

  async #getReadyClient(
    connectionId: string,
    opener: McpOpener,
    trace?: McpTraceContext,
  ): Promise<McpRawClient> {
    this.#assertAdmission(connectionId);
    await this.#waitForCatalogRefresh(connectionId);
    this.#assertAdmission(connectionId);
    const current = this.#generations.get(connectionId);

    if (current?.client) return current.client;

    if (current?.start) {
      try {
        return await this.#settle(connectionId, Fiber.await(current.start));
      } catch (err) {
        // A `use` start refused the disconnected row. The owner's open starts again.
        if (opener !== "owner" || !(err instanceof McpConnectionDisconnectedError)) throw err;
      }
    }

    const generation = newGeneration(connectionId);
    this.#generations.set(connectionId, generation);
    generation.start = Effect.runFork(this.#startClient(generation, opener, trace));

    return this.#settle(connectionId, Fiber.await(generation.start));
  }

  #startClient(
    generation: McpManagerGeneration,
    opener: McpOpener,
    trace?: McpTraceContext,
  ): Effect.Effect<McpRawClient, unknown> {
    const { connectionId } = generation;

    return Effect.gen({ self: this }, function* () {
      const connection = yield* this.#store.readConnection(connectionId);

      if (!connection) return yield* Effect.fail(new McpConnectionNotFoundError(connectionId));

      // Before the client exists, so the refusal writes no row state.
      if (connection.status === "disconnected" && opener !== "owner") {
        return yield* Effect.fail(new McpConnectionDisconnectedError(connectionId));
      }

      const client = yield* Effect.acquireRelease(
        step(async () => this.#clientFactory(connection)),
        closeQuietly,
      ).pipe(Scope.provide(generation.scope));

      return yield* this.#openClient(generation, client, trace).pipe(
        Effect.catch((err) => this.#settleFailedStart(generation, connection, err)),
      );
    }).pipe(
      // Every failed start leaves the map, so the next caller starts again (ADR-0114 D5).
      // An interrupt is a close, and the close removes the generation itself.
      Effect.onExit((exit) =>
        Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)
          ? Effect.void
          : Scope.close(generation.scope, Exit.void).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  if (this.#generations.get(connectionId) === generation) {
                    this.#generations.delete(connectionId);
                  }
                }),
              ),
            ),
      ),
    );
  }

  #openClient(
    generation: McpManagerGeneration,
    client: McpRawClient,
    trace?: McpTraceContext,
  ): Effect.Effect<McpRawClient, unknown> {
    const { connectionId } = generation;

    return Effect.gen({ self: this }, function* () {
      yield* this.#store.updateConnection(connectionId, {
        status: "connecting",
        lastError: null,
        lastErrorCode: null,
      });

      const connectSpan = startMcpTraceSpan({
        name: "runtime.mcp.connect",
        ...(trace ? { parent: trace } : {}),
        metadata: { connectionId },
      });

      yield* step(() => client.connect(connectSpan.context)).pipe(
        Effect.onExit((exit) =>
          Effect.sync(() =>
            connectSpan.end(
              Exit.isSuccess(exit) ? { status: "connected" } : { status: "error", level: "ERROR" },
            ),
          ),
        ),
      );

      for (let attempt = 1; attempt <= MAX_CATALOG_STABILIZATION_ATTEMPTS; attempt += 1) {
        yield* this.#prepareAndPersistStable(generation, client, undefined, connectSpan.context);

        if (client.catalog) break;

        if (attempt === MAX_CATALOG_STABILIZATION_ATTEMPTS) {
          return yield* Effect.fail(
            new McpClientError(
              "catalog_stale",
              "The MCP catalog kept changing while the connection was starting",
            ),
          );
        }
      }

      generation.client = client;
      // Registered only now: the start loop above already handles an earlier invalidation.
      client.onCatalogInvalidated(() => this.#scheduleCatalogRefresh(generation, client));

      return client;
    });
  }

  /** Close the client, write the row state for this failure, and fail with the original error. */
  #settleFailedStart(
    generation: McpManagerGeneration,
    connection: McpConnectionWithServer,
    err: unknown,
  ): Effect.Effect<never, unknown> {
    const { connectionId } = generation;

    return Effect.gen({ self: this }, function* () {
      if (needsConsent(err, connection)) {
        yield* Scope.close(generation.scope, Exit.void);
        yield* this.#store.updateConnection(connectionId, {
          status: "auth_required",
          lastError: consentMessage(err, connection),
          lastErrorCode: mcpErrorCode(err),
        });
      } else if (err instanceof McpClientError && err.code === "token_rejected") {
        // A renewed token is not a failure: keep the status and the catalog. Record the error, so
        // the tile shows it after a second rejection in a row, until recovery opens the row.
        // The next start writes `lastError: null` again.
        yield* Scope.close(generation.scope, Exit.void);
        yield* this.#store.updateConnection(connectionId, {
          lastError: boundedMcpErrorText(err),
          lastErrorCode: mcpErrorCode(err),
        });
      } else {
        const expectedCurrentRevisionId =
          this.#activeRevisionIds.get(connectionId) ?? connection.currentCatalogRevisionId;

        this.#activeRevisionIds.delete(connectionId);
        yield* Scope.close(generation.scope, Exit.void);
        // Not `toMessage`: the SDK error holds the whole response body.
        yield* this.#store.compareAndSetCatalogRevision({
          connectionId,
          expectedCurrentRevisionId,
          nextRevisionId: null,
          patch: {
            status: "failed",
            lastError: boundedMcpErrorText(err),
            lastErrorCode: mcpErrorCode(err),
          },
        });
      }

      return yield* Effect.fail(err);
    });
  }

  /** Refresh and publish the catalog. An unchanged catalog only updates `lastConnectedAt`. */
  async refreshCatalog(connectionId: string, trace?: McpTraceContext): Promise<McpCatalogSnapshot> {
    const client = await this.getReadyClient(connectionId, trace);
    const generation = this.#requireReadyGeneration(connectionId, client);

    return this.#runInGeneration(
      generation,
      this.#prepareAndPersistStable(generation, client, undefined, trace).pipe(
        Effect.map((prepared) => prepared.catalog),
      ),
    );
  }

  async prepareToolCall(
    connectionId: string,
    signal?: AbortSignal,
    trace?: McpTraceContext,
  ): Promise<McpPreparedToolCall> {
    const client = await this.getReadyClient(connectionId, trace);
    const generation = this.#requireReadyGeneration(connectionId, client);

    return this.#runInGeneration(
      generation,
      this.#prepareAndPersistStable(generation, client, signal, trace),
    );
  }

  /** Send a validated call. The broker owns the ledger. */
  async callTool(
    ref: ExternalToolRef,
    args: unknown,
    options: { signal?: AbortSignal } = {},
  ): Promise<McpCallEnvelope> {
    const prepared = await this.prepareToolCall(ref.connectionId, options.signal);

    return prepared.call(ref, args, options);
  }

  /** Close and forget a connection's live client; mark the row disconnected. */
  async disconnect(connectionId: string, userId: string): Promise<boolean> {
    return this.#closeOwned(connectionId, userId, "disconnect");
  }

  /**
   * Close the live client before a new consent or a reconnect. This is not a disconnect: the row
   * stays recoverable, or asks for the consent if it holds no grant (SM-47). A Disconnect that
   * comes during the close wins, so the caller must open with {@link getReadyClient}, which
   * refuses a `disconnected` row.
   */
  async closeForConsent(connectionId: string, userId: string): Promise<boolean> {
    return this.#closeOwned(connectionId, userId, "consent");
  }

  async #closeOwned(
    connectionId: string,
    userId: string,
    intent: "disconnect" | "consent",
  ): Promise<boolean> {
    const owned = await this.#persistence.readOwnedConnection(connectionId, userId);

    if (!owned) return false;
    const generation = this.#generations.get(connectionId) ?? this.#tombstone(connectionId);
    await this.#closeGeneration(generation, intent);

    return true;
  }

  /**
   * Reopen the connection. On failure, restore the old status and revision
   * pointer and record `lastError`, so a failed reconnect never loses a working catalog.
   * A consent ask is the exception: the start wrote `auth_required`, and the card offers consent.
   * A Disconnect that comes during the reconnect wins.
   */
  async reconnect(connectionId: string, userId: string): Promise<McpConnectionReconnectOutcome> {
    const before = await this.#persistence.readOwnedConnection(connectionId, userId);

    if (!before) return { outcome: "not_found" };
    await this.closeForConsent(connectionId, userId);

    try {
      await this.getReadyClient(connectionId);
    } catch (error) {
      if (needsConsent(error, before)) return { outcome: "auth_required" };

      const lastError = boundedMcpErrorText(error);

      await this.#persistence.updateConnectionUnlessDisconnected(connectionId, {
        status: before.status,
        currentCatalogRevisionId: before.currentCatalogRevisionId,
        lastError,
        lastErrorCode: mcpErrorCode(error),
      });

      return { outcome: "failed", lastError };
    }

    return { outcome: "connected" };
  }

  /**
   * Store a grant that another owner connect got for this connection, then open the client on it.
   * The GitHub App connect is the one caller (ADR-0093 amendment 2026-11-12). That connect is the
   * owner's connect for both halves, so this opens a `disconnected` row too.
   * When `store` fails, write `failed` with a CAS on a null pointer: a row with a working catalog
   * keeps it, as after a failed reconnect.
   * After `store`, the row is `connecting`, which the recovery pass reopens if
   * the process stops before the open. The old client closes with no status write, so the row
   * keeps its catalog pointer until the new open publishes or fails. A failed open writes its own
   * state. Never throws for a failed open or store: the outcome names it.
   */
  async adoptGrant(
    connectionId: string,
    userId: string,
    store: () => Promise<void>,
  ): Promise<McpConnectionReconnectOutcome> {
    const owned = await this.#persistence.readOwnedConnection(connectionId, userId);

    if (!owned) return { outcome: "not_found" };

    try {
      await store();
    } catch (err) {
      const lastError = boundedMcpErrorText(err);

      await this.#persistence.compareAndSetCatalogRevision({
        connectionId,
        expectedCurrentRevisionId: null,
        nextRevisionId: null,
        patch: { status: "failed", lastError, lastErrorCode: mcpErrorCode(err) },
      });

      return { outcome: "failed", lastError };
    }

    await this.#persistence.updateConnection(connectionId, {
      status: "connecting",
      lastError: ADOPTED_GRANT_PENDING_MESSAGE,
      lastErrorCode: null,
    });

    try {
      await this.openWithNewGrant(connectionId);
    } catch (error) {
      if (needsConsent(error, owned)) return { outcome: "auth_required" };

      return { outcome: "failed", lastError: boundedMcpErrorText(error) };
    }

    return { outcome: "connected" };
  }

  /** Rename an owned connection. Built-ins are refused: `ensureBuiltInConnection` resets their label. */
  async rename(
    connectionId: string,
    userId: string,
    label: string,
  ): Promise<McpConnectionRenameOutcome> {
    const owned = await this.#persistence.readOwnedConnection(connectionId, userId);

    if (!owned) return { outcome: "not_found" };

    if (builtInProviderForEndpoint(owned.server.endpointUrl) !== undefined) {
      return { outcome: "built_in" };
    }

    const renamed = await this.#persistence.renameOwnedConnection({
      connectionId,
      userId,
      label,
    });

    if (!renamed) return { outcome: "not_found" };

    return { outcome: "renamed", id: renamed.id, label: renamed.label };
  }

  /**
   * Delete an owned connection. Raise the fence before the delete; close the
   * client only if a row was removed. Skip `gate` only with an explicit `"none"`.
   */
  async remove(
    connectionId: string,
    userId: string,
    gate: McpConnectionRemovalGate | "none",
  ): Promise<McpConnectionRemovalOutcome> {
    this.#removals.add(connectionId);

    try {
      const outcome = await this.#persistence.deleteOwnedConnection({
        connectionId,
        userId,
        gate,
      });

      if (outcome !== "removed") return outcome;

      const generation = this.#generations.get(connectionId) ?? this.#tombstone(connectionId);
      await this.#closeGeneration(generation, "removal");

      return "removed";
    } finally {
      this.#removals.delete(connectionId);
    }
  }

  /**
   * Drop the cached client so the next call reads the new credential.
   * The cached key reader still holds the old key. Never overrides a disconnect or failure.
   */
  async invalidateLiveClient(connectionId: string): Promise<void> {
    const generation = this.#generations.get(connectionId);

    if (!generation) return;

    await this.#closeGeneration(generation, "credential_replaced");
  }

  /**
   * Move the row to `auth_required` because its grant ended outside a call (the OAuth keep-alive).
   * Compare-and-set: it applies only while the row is `ready` or `stale`, still holds
   * `credentialId`, and the credential's `lastAuthorizedAt` is still `grantAuthorizedAt`, the
   * stamp of the grant that the verdict judged. So a disconnect, a reconnect, or a newer grant
   * that came first wins. When it applies, close the live generation, so this process stops
   * serving the old client. Returns true when applied.
   */
  async markGrantEnded(
    connectionId: string,
    input: { credentialId: string; grantAuthorizedAt: Date | null; lastError: string },
  ): Promise<boolean> {
    // Read before the write: a generation that starts after the write is not the old grant's client.
    const generation = this.#generations.get(connectionId);

    const applied = await this.#persistence.markConnectionGrantEnded({
      connectionId,
      credentialId: input.credentialId,
      grantAuthorizedAt: input.grantAuthorizedAt,
      lastError: input.lastError,
    });

    if (applied && generation) await this.#closeGeneration(generation, "grant_ended");

    return applied;
  }

  /** Drop all live clients, for shutdown. Rows are untouched. */
  async closeAll(): Promise<void> {
    this.#shuttingDown = true;
    await Promise.all(
      [...this.#generations.values()].map((generation) =>
        this.#closeGeneration(generation, "shutdown"),
      ),
    );
  }

  /** Run `effect` as a child of the generation. A close interrupts it; the caller gets `not_connected`. */
  #runInGeneration<A>(
    generation: McpManagerGeneration,
    effect: Effect.Effect<A, unknown>,
  ): Promise<A> {
    return this.#settle(
      generation.connectionId,
      Effect.forkIn(effect, generation.scope).pipe(Effect.flatMap(Fiber.await)),
    );
  }

  /** Turn a fiber outcome back into a Promise result. An interrupt means the generation closed. */
  async #settle<A>(
    connectionId: string,
    outcome: Effect.Effect<Exit.Exit<A, unknown>>,
  ): Promise<A> {
    const exit = await Effect.runPromise(outcome);

    if (Exit.isSuccess(exit)) return exit.value;

    if (Cause.hasInterruptsOnly(exit.cause)) throw this.#notConnected(connectionId);

    throw Cause.squash(exit.cause);
  }

  #insertCatalog(
    connectionId: string,
    snapshot: McpCatalogSnapshot,
  ): Effect.Effect<string, unknown> {
    return this.#store
      .insertCatalogRevision({
        connectionId,
        revisionHash: snapshot.revision,
        descriptors: snapshot.tools,
        readEndpointTools: snapshot.readEndpointTools,
        refusedTools: snapshot.refusedTools,
      })
      .pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            if (!snapshot.refusedTools) return;

            logger.warn(
              { event: "mcp_tools_refused", connectionId, refusedTools: snapshot.refusedTools },
              "Left MCP tools out of the catalog; the other tools stay usable",
            );
          }),
        ),
        Effect.map((revision) => revision.id),
      );
  }

  #activateCatalog(
    connectionId: string,
    expectedCurrentRevisionId: string | null,
    revisionId: string,
    negotiated: McpNegotiatedServer | null,
    readEndpointFault: string | undefined,
  ): Effect.Effect<boolean, unknown> {
    const logDroppedReadSide = Effect.sync(() => {
      if (readEndpointFault === undefined) return;

      logger.warn(
        { event: "mcp_read_endpoint_dropped", connectionId, fault: readEndpointFault },
        "Dropped the MCP read endpoint for this catalog; its reads need approval",
      );
    });

    const activate = this.#store
      .compareAndSetCatalogRevision({
        connectionId,
        expectedCurrentRevisionId,
        nextRevisionId: revisionId,
        // The cause of a dropped read side lives with the catalog that it belongs to, so this
        // activation sets or clears it (ADR-0130 decision 9). The client bounded the text.
        readEndpointFault: readEndpointFault ?? null,
        patch: {
          status: "ready",
          lastConnectedAt: new Date(),
          lastError: null,
          lastErrorCode: null,
          ...(negotiated
            ? {
                negotiatedProtocolVersion: negotiated.protocolVersion,
                serverIdentity: {
                  protocolVersion: negotiated.protocolVersion,
                  serverName: negotiated.serverName,
                  serverVersion: negotiated.serverVersion,
                  hasTools: negotiated.hasTools,
                  toolsListChanged: negotiated.toolsListChanged,
                },
              }
            : {}),
        },
      })
      .pipe(Effect.map((activated) => activated !== undefined));

    return Effect.andThen(logDroppedReadSide, activate);
  }

  /** Publish only a snapshot still live after the transaction; a list-change event forces one more loop. */
  #prepareAndPersistStable(
    generation: McpManagerGeneration,
    client: McpRawClient,
    signal: AbortSignal | undefined,
    trace: McpTraceContext | undefined,
  ): Effect.Effect<McpPreparedToolCall, unknown> {
    const { connectionId } = generation;

    return Effect.suspend(() => {
      const span = startMcpTraceSpan({
        name: "runtime.mcp.catalog_refresh",
        ...(trace ? { parent: trace } : {}),
        metadata: { connectionId },
      });

      return this.#prepareAndPersistStableInner(generation, client, signal, span.context).pipe(
        Effect.onExit((exit) =>
          Effect.sync(() =>
            Exit.isSuccess(exit)
              ? span.end({
                  status: "ready",
                  metadata: {
                    catalogRevision: exit.value.catalog.revision,
                    toolCount: exit.value.catalog.tools.length,
                  },
                })
              : span.end({ status: "error", level: "ERROR" }),
          ),
        ),
      );
    });
  }

  #prepareAndPersistStableInner(
    generation: McpManagerGeneration,
    client: McpRawClient,
    signal: AbortSignal | undefined,
    trace: McpTraceContext,
  ): Effect.Effect<McpPreparedToolCall, unknown> {
    const { connectionId } = generation;

    return Effect.gen({ self: this }, function* () {
      for (let attempt = 1; attempt <= MAX_CATALOG_STABILIZATION_ATTEMPTS; attempt += 1) {
        const durableBefore = yield* this.#store.readConnection(connectionId);

        if (!durableBefore) return yield* Effect.fail(new McpConnectionNotFoundError(connectionId));
        let priorCatalog = client.catalog;
        const activeRevisionId = this.#activeRevisionIds.get(connectionId);

        if (
          priorCatalog &&
          (activeRevisionId === undefined ||
            durableBefore.currentCatalogRevisionId !== activeRevisionId)
        ) {
          client.invalidateCatalogAuthority();
          priorCatalog = null;
        }

        const prepared = yield* step((fiberSignal) =>
          client.prepareToolCall(bothSignals(signal, fiberSignal), trace),
        ).pipe(
          Effect.catchIf(
            (err) =>
              err instanceof McpClientError &&
              err.code === "catalog_stale" &&
              attempt < MAX_CATALOG_STABILIZATION_ATTEMPTS,
            () => Effect.succeed(null),
          ),
        );

        if (!prepared) continue;
        const snapshot = prepared.catalog;

        if (
          snapshot === priorCatalog &&
          activeRevisionId !== undefined &&
          durableBefore.currentCatalogRevisionId === activeRevisionId
        ) {
          return prepared;
        }

        const revisionId = yield* this.#insertCatalog(connectionId, snapshot);

        if (client.catalog !== snapshot) continue;

        const activated = yield* this.#activateCatalog(
          connectionId,
          durableBefore.currentCatalogRevisionId,
          revisionId,
          client.negotiatedServer,
          snapshot.readEndpointFault,
        );

        if (!activated) {
          client.invalidateCatalogAuthority();
          continue;
        }

        this.#activeRevisionIds.set(connectionId, revisionId);

        if (client.catalog === snapshot) return prepared;

        // An event beat pointer activation. Remove the stale entry before the retry.
        yield* this.#store.compareAndSetCatalogRevision({
          connectionId,
          expectedCurrentRevisionId: revisionId,
          nextRevisionId: null,
          patch: { status: "stale" },
        });
        this.#activeRevisionIds.delete(connectionId);
      }

      return yield* Effect.fail(
        new McpClientError(
          "catalog_stale",
          `The MCP catalog changed during ${MAX_CATALOG_STABILIZATION_ATTEMPTS} consecutive refresh attempts`,
        ),
      );
    });
  }

  /**
   * Coalesce list-change bursts into one durable invalidate → refresh cycle.
   * The refresh fiber lives in the generation scope; a refresh failure closes the generation.
   */
  #scheduleCatalogRefresh(generation: McpManagerGeneration, client: McpRawClient): void {
    if (generation.closing) return;
    generation.refreshDirty = true;

    if (generation.refresh) return;

    const refresh = Effect.runFork(
      Effect.forkIn(this.#drainCatalogRefreshes(generation, client), generation.scope).pipe(
        Effect.flatMap(Fiber.join),
      ),
    );

    generation.refresh = refresh;
    refresh.addObserver((exit) => {
      generation.refresh = null;

      // An event after the drain loop's last check set the flag, but saw a refresh still running.
      if (Exit.isSuccess(exit)) {
        if (generation.refreshDirty) this.#scheduleCatalogRefresh(generation, client);

        return;
      }

      // An interrupt is a close; a failure during a close is not a refresh failure.
      if (Cause.hasInterruptsOnly(exit.cause) || generation.closing) return;
      void this.#closeGeneration(generation, "failure", Cause.squash(exit.cause)).catch(
        (err: unknown) => {
          // The close writes the `failed` status. When it fails, the row keeps its old status.
          logger.warn(
            { err, connectionId: generation.connectionId },
            "[mcp.manager] close after a failed catalog refresh failed",
          );
        },
      );
    });
  }

  #drainCatalogRefreshes(
    generation: McpManagerGeneration,
    client: McpRawClient,
  ): Effect.Effect<void, unknown> {
    const { connectionId } = generation;

    return Effect.gen({ self: this }, function* () {
      while (generation.refreshDirty) {
        generation.refreshDirty = false;
        // Fail closed: do not serve the invalidated revision while fetching.
        const expectedCurrentRevisionId = this.#activeRevisionIds.get(connectionId) ?? null;
        yield* this.#store.compareAndSetCatalogRevision({
          connectionId,
          expectedCurrentRevisionId,
          nextRevisionId: null,
          patch: { status: "stale", lastError: null, lastErrorCode: null },
        });
        this.#activeRevisionIds.delete(connectionId);
        yield* this.#prepareAndPersistStable(generation, client, undefined, undefined);
      }
    });
  }

  async #waitForCatalogRefresh(connectionId: string): Promise<void> {
    for (;;) {
      const refresh = this.#generations.get(connectionId)?.refresh;

      if (!refresh) return;
      await Effect.runPromise(Fiber.await(refresh));
    }
  }

  #assertAdmission(connectionId: string): void {
    if (
      this.#shuttingDown ||
      this.#removals.has(connectionId) ||
      this.#generations.get(connectionId)?.closing
    ) {
      throw this.#notConnected(connectionId);
    }
  }

  #notConnected(connectionId: string): McpClientError {
    return new McpClientError(
      "not_connected",
      `MCP connection '${connectionId}' is closing or the manager is shut down`,
    );
  }

  #requireReadyGeneration(connectionId: string, client: McpRawClient): McpManagerGeneration {
    const generation = this.#generations.get(connectionId);

    if (!generation || generation.closing || generation.client !== client) {
      throw this.#notConnected(connectionId);
    }

    return generation;
  }

  /** A closing placeholder with no client: admission refuses the id until its close finishes. */
  #tombstone(connectionId: string): McpManagerGeneration {
    const tombstone = newGeneration(connectionId);
    this.#generations.set(connectionId, tombstone);

    return tombstone;
  }

  #closeGeneration(
    generation: McpManagerGeneration,
    intent: McpManagerCloseIntent,
    failure?: unknown,
  ): Promise<void> {
    // The latest owner action wins, and a removal is final. `failure` replaces only an intent that
    // is not an owner action. The other intents apply only when none is set.
    const current = generation.closeIntent;

    if (
      current === null ||
      (isOwnerCloseIntent(intent) && current !== "removal") ||
      (intent === "failure" && !isOwnerCloseIntent(current))
    ) {
      generation.closeIntent = intent;
    }

    if (failure !== undefined) {
      generation.closeFailure = { text: boundedMcpErrorText(failure), code: mcpErrorCode(failure) };
    }

    return (generation.closing ??= Effect.runPromise(
      Effect.gen({ self: this }, function* () {
        const { connectionId } = generation;

        // The start and every fiber in the scope stop at their next step; the scope then closes the client.
        if (generation.start) yield* Fiber.interrupt(generation.start);
        yield* Scope.close(generation.scope, Exit.void);
        this.#activeRevisionIds.delete(connectionId);

        // The owner can act during the write, so write again until the row holds the last intent.
        // No step runs between the last check and the delete below.
        let written: McpManagerCloseIntent | null = null;

        while (written !== generation.closeIntent) {
          written = generation.closeIntent;
          yield* this.#writeCloseState(generation, written);
        }

        if (this.#generations.get(connectionId) === generation) {
          this.#generations.delete(connectionId);
        }
      }),
    ));
  }

  /** The row state of one close intent. The other intents write nothing. */
  #writeCloseState(
    generation: McpManagerGeneration,
    intent: McpManagerCloseIntent | null,
  ): Effect.Effect<unknown, unknown> {
    const { connectionId, closeFailure } = generation;

    switch (intent) {
      case "disconnect":
        return this.#store.updateConnection(connectionId, DISCONNECTED_PATCH);
      case "consent":
        return this.#store.markConsentTeardown(connectionId);
      case "failure":
        return this.#store.compareAndSetCatalogRevision({
          connectionId,
          expectedCurrentRevisionId: null,
          nextRevisionId: null,
          patch: {
            status: "failed",
            lastError: closeFailure?.text ?? "The MCP catalog refresh failed",
            lastErrorCode: closeFailure?.code ?? null,
          },
        });
      case "shutdown":
      case "removal":
      case "credential_replaced":
      case "grant_ended":
      case null:
        return Effect.void;
    }
  }
}
