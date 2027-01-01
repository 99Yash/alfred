/**
 * Row access for MCP servers, connections, and catalog revisions. No network I/O.
 * The invocation ledger lives in `tool-runtime/mcp`; never import it here.
 */

import { BUILT_IN_MCP_CATALOG, summarizeBody, type McpRefusedTool } from "@alfred/contracts";
import { db, rowsFromExecute, type DbTransaction } from "@alfred/db";
import { requireRow, runAtomic, type DbRunner } from "@alfred/db/helpers";
import {
  integrationCredentials,
  mcpCatalogRevisions,
  mcpConnections,
  mcpOauthCredentials,
  mcpOauthAuthorizationAttempts,
  mcpServers,
  type McpCatalogRevision,
  type McpConnection,
  type McpOauthCredential,
  type McpServer,
  type NewMcpConnection,
  type NewMcpServer,
} from "@alfred/db/schemas";
import type { Tool } from "@modelcontextprotocol/client";
import {
  and,
  asc,
  countDistinct,
  desc,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  notExists,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { z } from "zod";
import { recordMcpConnectionAct } from "../connection-acts";
import { MCP_DISCOVERY_SCAN_BUDGET } from "./discovery-policy";
import { compareMcpToolNames, projectCatalogRevision } from "./hash";

import { BUILT_IN_REGISTRY, type BuiltInProvider } from "./built-ins";
import { MCP_CONSENT_REQUIRED_MESSAGE } from "./consent";
import type { McpClientErrorCode } from "./errors";

// ===========================================================================
// Connections
// ===========================================================================

/**
 * The error of a connection: both columns or neither. A patch that writes `lastError` also writes
 * its code, so a new error never keeps the code of an older one.
 */
type McpConnectionErrorUpdate =
  | { lastError?: never; lastErrorCode?: never }
  | { lastError: string | null; lastErrorCode: McpClientErrorCode | null };

/** The columns other than the error that a caller may mutate after creation. */
type McpConnectionFieldUpdate = Partial<
  Pick<
    NewMcpConnection,
    | "label"
    | "status"
    | "negotiatedProtocolVersion"
    | "serverIdentity"
    | "currentCatalogRevisionId"
    | "lastConnectedAt"
    | "authServerIdentity"
    | "grantedScopes"
    | "requiredScopes"
  >
>;

/** Columns a caller may mutate on a connection after creation. */
export type McpConnectionUpdate = McpConnectionFieldUpdate & McpConnectionErrorUpdate;

type McpServerDefinition = Pick<McpServer, "canonicalResource" | "endpointUrl" | "endpointOrigin">;

export type McpConnectionWithServer = McpConnection & {
  readonly server: McpServerDefinition;
};

/**
 * A connection plus its current tool count, `null` before the first revision, and the tools that
 * revision left out (empty before the first revision).
 */
export type McpConnectionSummary = McpConnectionWithServer & {
  readonly toolCount: McpCatalogRevision["toolCount"] | null;
  readonly refusedTools: McpCatalogRevision["refusedTools"];
};

/** `instanceKey` is the idempotency key: same key, same row; new key, a second instance. */
export type EnsureMcpConnectionInput = Pick<NewMcpConnection, "userId" | "label" | "instanceKey"> &
  Pick<NewMcpServer, "canonicalResource"> & {
    endpoint: URL;
    /** `"caller"` refuses to retarget a stored endpoint. `"registry"` retargets it to the pinned URL. */
    endpointAuthority?: "caller" | "registry";
    initialState?: Partial<Pick<NewMcpConnection, "authServerIdentity" | "status">>;
  };

const connectionWithServerSelection = {
  connection: mcpConnections,
  server: {
    canonicalResource: mcpServers.canonicalResource,
    endpointUrl: mcpServers.endpointUrl,
    endpointOrigin: mcpServers.endpointOrigin,
  },
};

function joinConnection(input: {
  connection: McpConnection;
  server: McpServerDefinition;
}): McpConnectionWithServer {
  return { ...input.connection, server: input.server };
}

/** How long after a status write the recovery pass leaves a row alone. */
export const MCP_RECOVERY_QUIET_MS = 2 * 60_000;

/** The recovery schedule moves with the status, and with nothing else. */
function withRecoverySchedule<T extends Pick<McpConnectionFieldUpdate, "status">>(patch: T) {
  return patch.status === undefined
    ? patch
    : { ...patch, recoveryDueAt: new Date(Date.now() + MCP_RECOVERY_QUIET_MS) };
}

/** The row holds a grant that a client can open with: an OAuth access token or an API key. */
function holdsStoredGrant(runner: DbRunner) {
  return or(
    exists(
      runner
        .select({ id: mcpOauthCredentials.id })
        .from(mcpOauthCredentials)
        .where(
          and(
            eq(mcpOauthCredentials.id, mcpConnections.credentialId),
            isNotNull(mcpOauthCredentials.accessToken),
            isNotNull(mcpOauthCredentials.tokenType),
          ),
        ),
    ),
    isNotNull(mcpConnections.apiKeyCredentialId),
  );
}

/**
 * A row that recovery may open. It holds a stored grant, it is due, no consent is in progress,
 * and one of these is true:
 * - it is `connecting` or `failed`;
 * - it is `auth_required` and an authorization attempt expired on it. The owner started a consent
 *   and did not finish it, so the grant from before still applies (ADR-0093 amendment 2026-12-24).
 * Any other `auth_required` row waits for the owner, and so does a `disconnected` row.
 */
function recoverable(now: Date, runner: DbRunner) {
  const attempts = (live?: SQL) =>
    runner
      .select({ id: mcpOauthAuthorizationAttempts.id })
      .from(mcpOauthAuthorizationAttempts)
      .where(and(eq(mcpOauthAuthorizationAttempts.connectionId, mcpConnections.id), live));

  return and(
    holdsStoredGrant(runner),
    or(isNull(mcpConnections.recoveryDueAt), lte(mcpConnections.recoveryDueAt, now)),
    notExists(attempts(gt(mcpOauthAuthorizationAttempts.expiresAt, now))),
    or(
      inArray(mcpConnections.status, ["connecting", "failed"]),
      and(eq(mcpConnections.status, "auth_required"), exists(attempts())),
    ),
  );
}

/** One page of {@link recoverable} rows, the longest due first. */
export async function listRecoverableConnectionIds(
  now: Date,
  limit: number,
  runner: DbRunner = db(),
): Promise<string[]> {
  const rows = await runner
    .select({ id: mcpConnections.id })
    .from(mcpConnections)
    .where(recoverable(now, runner))
    .orderBy(sql`${mcpConnections.recoveryDueAt} asc nulls first`, asc(mcpConnections.id))
    .limit(limit);

  return rows.map((row) => row.id);
}

/**
 * Take one row for a probe, only if it is still recoverable: the owner can act after the page read.
 * It moves the schedule first, so a probe that writes nothing still goes to the back. It uses up an
 * abandoned consent: the row becomes `connecting`, which stays recoverable after a process stop,
 * and the expired attempts go, so a later `auth_required` waits for the owner.
 */
export async function claimRecoverableConnection(
  id: string,
  now: Date,
  runner: DbRunner = db(),
): Promise<boolean> {
  return runAtomic(runner, async (tx) => {
    const claimed = await tx
      .update(mcpConnections)
      .set({
        ...withRecoverySchedule({ status: "connecting" }),
        lastError: null,
        lastErrorCode: null,
      })
      .where(and(eq(mcpConnections.id, id), recoverable(now, tx)))
      .returning({ id: mcpConnections.id });

    if (claimed.length === 0) return false;

    await tx
      .delete(mcpOauthAuthorizationAttempts)
      .where(
        and(
          eq(mcpOauthAuthorizationAttempts.connectionId, id),
          lte(mcpOauthAuthorizationAttempts.expiresAt, now),
        ),
      );

    return true;
  });
}

/**
 * The row state after a consent door closed the client (SM-47). With a stored grant the row is
 * `connecting`, which recovery can open. Without one, only the owner can continue, so the row is
 * `auth_required` and the card offers the consent. An older error does not survive.
 */
export async function markConsentTeardown(id: string, runner: DbRunner = db()): Promise<void> {
  const grant = holdsStoredGrant(runner);

  await runner
    .update(mcpConnections)
    .set({
      ...withRecoverySchedule({ status: "connecting" }),
      status: sql`case when ${grant} then 'connecting' else 'auth_required' end`,
      lastError: sql`case when ${grant} then null else ${MCP_CONSENT_REQUIRED_MESSAGE} end`,
      lastErrorCode: null,
      currentCatalogRevisionId: null,
    })
    .where(eq(mcpConnections.id, id));
}

/** A keep-alive page row. The inner join on the grant makes `credentialId` non-null. */
export type McpOAuthKeepAliveCandidate = McpConnectionWithServer & {
  readonly credentialId: McpOauthCredential["id"];
};

/** The grant row that one keep-alive bookkeeping write targets. */
export interface McpOAuthKeepAliveTarget {
  readonly connectionId: McpConnection["id"];
  readonly credentialId: McpOauthCredential["id"];
}

/**
 * One keep-alive page: `ready` and `stale` connections whose grant has a refresh token and no
 * refresh since `staleBefore`. Other statuses are skipped: the recovery pass opens `connecting` and
 * `failed` rows, and `auth_required` and `disconnected` wait for the owner. A row attempted since `attemptedBefore` is skipped. The
 * least recently attempted row comes first, so failing rows cannot block the others.
 */
export async function listOAuthConnectionsToKeepAlive(
  input: { staleBefore: Date; attemptedBefore: Date; limit: number },
  runner: DbRunner = db(),
): Promise<McpOAuthKeepAliveCandidate[]> {
  const rows = await runner
    .select({ ...connectionWithServerSelection, credentialId: mcpOauthCredentials.id })
    .from(mcpConnections)
    .innerJoin(mcpServers, eq(mcpConnections.serverId, mcpServers.id))
    .innerJoin(
      mcpOauthCredentials,
      and(
        eq(mcpOauthCredentials.id, mcpConnections.credentialId),
        eq(mcpOauthCredentials.connectionId, mcpConnections.id),
        eq(mcpOauthCredentials.userId, mcpConnections.userId),
      ),
    )
    .where(
      and(
        inArray(mcpConnections.status, ["ready", "stale"]),
        isNotNull(mcpOauthCredentials.refreshToken),
        or(
          isNull(mcpOauthCredentials.lastAuthorizedAt),
          lt(mcpOauthCredentials.lastAuthorizedAt, input.staleBefore),
        ),
        or(
          isNull(mcpOauthCredentials.keepaliveAttemptedAt),
          lt(mcpOauthCredentials.keepaliveAttemptedAt, input.attemptedBefore),
        ),
      ),
    )
    .orderBy(
      sql`${mcpOauthCredentials.keepaliveAttemptedAt} asc nulls first`,
      sql`${mcpOauthCredentials.lastAuthorizedAt} asc nulls first`,
      asc(mcpConnections.id),
    )
    .limit(input.limit);

  return rows.map(({ credentialId, ...row }) => ({ ...joinConnection(row), credentialId }));
}

function keepAliveTargetWhere(target: McpOAuthKeepAliveTarget) {
  return and(
    eq(mcpOauthCredentials.id, target.credentialId),
    eq(mcpOauthCredentials.connectionId, target.connectionId),
  );
}

/** Record a keep-alive attempt before it starts, so a crash also moves the row back. No token changes. */
export async function markKeepAliveAttempted(
  target: McpOAuthKeepAliveTarget,
  at: Date,
  runner: DbRunner = db(),
): Promise<void> {
  await runner
    .update(mcpOauthCredentials)
    .set({ keepaliveAttemptedAt: at })
    .where(keepAliveTargetWhere(target));
}

/** A keep-alive refresh worked: close the failure run. No token changes. */
export async function closeKeepAliveFailureRun(
  target: McpOAuthKeepAliveTarget,
  runner: DbRunner = db(),
): Promise<void> {
  await runner
    .update(mcpOauthCredentials)
    .set({ keepaliveFailingSince: null })
    .where(keepAliveTargetWhere(target));
}

/**
 * A keep-alive refresh failed: open a failure run at `at`, or keep the open one. A run that
 * started at or before `lastAuthorizedAt` is closed, because a later refresh worked.
 * Returns the start of the open run and the `lastAuthorizedAt` of the grant that the run is
 * about, or `undefined` when the grant row is gone. No token changes.
 */
export async function openKeepAliveFailureRun(
  target: McpOAuthKeepAliveTarget,
  at: Date,
  runner: DbRunner = db(),
): Promise<{ failingSince: Date; grantAuthorizedAt: Date | null } | undefined> {
  const failingSince = mcpOauthCredentials.keepaliveFailingSince;
  const lastAuthorizedAt = mcpOauthCredentials.lastAuthorizedAt;

  const [row] = await runner
    .update(mcpOauthCredentials)
    .set({
      keepaliveFailingSince: sql`case
        when ${failingSince} is null
          or (${lastAuthorizedAt} is not null and ${failingSince} <= ${lastAuthorizedAt})
        then ${at.toISOString()}::timestamptz
        else ${failingSince}
      end`,
    })
    .where(keepAliveTargetWhere(target))
    .returning({ keepaliveFailingSince: failingSince, lastAuthorizedAt });

  if (!row?.keepaliveFailingSince) return undefined;

  return { failingSince: row.keepaliveFailingSince, grantAuthorizedAt: row.lastAuthorizedAt };
}

/**
 * Compare-and-set to `auth_required` when the stored grant has ended. It applies only while the
 * row is `ready` or `stale`, still points at `credentialId`, and that credential still holds the
 * grant that the verdict read: its `lastAuthorizedAt` equals `grantAuthorizedAt`. A grant save
 * stamps a new `lastAuthorizedAt`. So a disconnect, a reconnect, or a newer grant (a consent or a
 * GitHub App adopt) that came first wins. Returns true when the row changed.
 */
export async function markConnectionGrantEnded(
  input: {
    connectionId: string;
    credentialId: string;
    grantAuthorizedAt: Date | null;
    lastError: string;
  },
  runner: DbRunner = db(),
): Promise<boolean> {
  const sameGrant = and(
    eq(mcpOauthCredentials.id, input.credentialId),
    input.grantAuthorizedAt === null
      ? isNull(mcpOauthCredentials.lastAuthorizedAt)
      : eq(mcpOauthCredentials.lastAuthorizedAt, input.grantAuthorizedAt),
  );

  const rows = await runner
    .update(mcpConnections)
    // The verdict is not a client error, so it has no code.
    .set({ status: "auth_required", lastError: input.lastError, lastErrorCode: null })
    .where(
      and(
        eq(mcpConnections.id, input.connectionId),
        inArray(mcpConnections.status, ["ready", "stale"]),
        eq(mcpConnections.credentialId, input.credentialId),
        exists(
          runner.select({ id: mcpOauthCredentials.id }).from(mcpOauthCredentials).where(sameGrant),
        ),
      ),
    )
    .returning({ id: mcpConnections.id });

  return rows.length > 0;
}

export async function readConnection(
  id: string,
  runner: DbRunner = db(),
): Promise<McpConnectionWithServer | undefined> {
  const [row] = await runner
    .select(connectionWithServerSelection)
    .from(mcpConnections)
    .innerJoin(mcpServers, eq(mcpConnections.serverId, mcpServers.id))
    .where(eq(mcpConnections.id, id))
    .limit(1);

  return row ? joinConnection(row) : undefined;
}

async function readServerByResource(
  userId: string,
  canonicalResource: string,
  runner: DbRunner = db(),
): Promise<McpServer | undefined> {
  const [row] = await runner
    .select()
    .from(mcpServers)
    .where(and(eq(mcpServers.userId, userId), eq(mcpServers.canonicalResource, canonicalResource)))
    .limit(1);

  return row;
}

async function ensureServerDefinition(
  input: Pick<
    EnsureMcpConnectionInput,
    "userId" | "canonicalResource" | "endpoint" | "endpointAuthority"
  >,
  runner: DbRunner,
): Promise<McpServer> {
  const endpointUrl = input.endpoint.href;
  const endpointOrigin = input.endpoint.origin;

  const [insertedServer] = await runner
    .insert(mcpServers)
    .values({
      userId: input.userId,
      canonicalResource: input.canonicalResource,
      endpointUrl,
      endpointOrigin,
    })
    .onConflictDoNothing({
      target: [mcpServers.userId, mcpServers.canonicalResource],
    })
    .returning();

  const server =
    insertedServer ?? (await readServerByResource(input.userId, input.canonicalResource, runner));

  if (!server) {
    throw new Error(
      `ensureServerDefinition: server vanished for resource ${input.canonicalResource}`,
    );
  }

  if (server.endpointUrl === endpointUrl && server.endpointOrigin === endpointOrigin) {
    return server;
  }

  if (input.endpointAuthority !== "registry") {
    throw new Error(
      `MCP resource '${input.canonicalResource}' already uses endpoint ${server.endpointUrl}`,
    );
  }

  const [retargeted] = await runner
    .update(mcpServers)
    .set({ endpointUrl, endpointOrigin })
    .where(eq(mcpServers.id, server.id))
    .returning();

  return requireRow(retargeted, "ensureServerDefinition");
}

/** Ensure a connection and its server. A replay keeps account state and updates only `label` and `updatedAt`. */
export async function ensureConnection(
  input: EnsureMcpConnectionInput,
  runner: DbRunner = db(),
): Promise<McpConnectionWithServer> {
  return runAtomic(runner, async (tx) => {
    const server = await ensureServerDefinition(input, tx);

    const [connection] = await tx
      .insert(mcpConnections)
      .values({
        userId: input.userId,
        serverId: server.id,
        instanceKey: input.instanceKey,
        label: input.label,
        ...(input.initialState?.authServerIdentity !== undefined
          ? { authServerIdentity: input.initialState.authServerIdentity }
          : {}),
        ...(input.initialState?.status !== undefined ? { status: input.initialState.status } : {}),
      })
      .onConflictDoUpdate({
        target: [mcpConnections.userId, mcpConnections.serverId, mcpConnections.instanceKey],
        // A re-add that fixes the name must not keep the old one.
        set: { label: input.label, updatedAt: new Date() },
      })
      .returning();

    return joinConnection({
      connection: requireRow(connection, "ensureConnection"),
      server,
    });
  });
}

/**
 * Ensure a built-in's one slot, with endpoint and resource from the registry.
 * `addUserMcpServer` refuses built-in URLs, so no row skips the ADR-0094/0095 pins.
 */
export async function ensureBuiltInConnection(
  userId: string,
  provider: BuiltInProvider,
  runner: DbRunner = db(),
): Promise<McpConnectionWithServer> {
  const builtIn = BUILT_IN_REGISTRY[provider];

  return ensureConnection(
    {
      userId,
      // The label is the catalog tile title, so card and row agree.
      label: BUILT_IN_MCP_CATALOG[provider].label,
      instanceKey: builtIn.instanceKey,
      canonicalResource: builtIn.canonicalResource,
      endpoint: new URL(builtIn.endpointHref),
      endpointAuthority: "registry",
      initialState: builtIn.initialState,
    },
    runner,
  );
}

/**
 * The users with an active Google credential and no connection for one or more of `endpoints`, the
 * Google Workspace servers that borrow it. Any row counts, also a `disconnected` one.
 */
export async function listGoogleUsersWithoutConnections(
  endpoints: readonly string[],
  runner: DbRunner = db(),
): Promise<string[]> {
  const connected = runner
    .select({ servers: countDistinct(mcpServers.endpointUrl) })
    .from(mcpConnections)
    .innerJoin(mcpServers, eq(mcpConnections.serverId, mcpServers.id))
    .where(
      and(
        eq(mcpConnections.userId, integrationCredentials.userId),
        inArray(mcpServers.endpointUrl, [...endpoints]),
      ),
    );

  const rows = await runner
    .selectDistinct({ userId: integrationCredentials.userId })
    .from(integrationCredentials)
    .where(
      and(
        eq(integrationCredentials.provider, "google"),
        eq(integrationCredentials.status, "active"),
        isNotNull(integrationCredentials.refreshToken),
        sql`(${connected}) < ${endpoints.length}`,
      ),
    );

  return rows.map((row) => row.userId);
}

export async function readOwnedConnection(
  id: string,
  userId: string,
  runner: DbRunner = db(),
): Promise<McpConnectionWithServer | undefined> {
  const [row] = await runner
    .select(connectionWithServerSelection)
    .from(mcpConnections)
    .innerJoin(mcpServers, eq(mcpConnections.serverId, mcpServers.id))
    .where(and(eq(mcpConnections.id, id), eq(mcpConnections.userId, userId)))
    .limit(1);

  return row ? joinConnection(row) : undefined;
}

/** The id and the pinned endpoint of each owned server. */
export async function listOwnedServerEndpoints(
  userId: string,
  runner: DbRunner = db(),
): Promise<Pick<McpServer, "id" | "endpointUrl">[]> {
  return runner
    .select({ id: mcpServers.id, endpointUrl: mcpServers.endpointUrl })
    .from(mcpServers)
    .where(eq(mcpServers.userId, userId));
}

export async function listOwnedConnections(
  userId: string,
  runner: DbRunner = db(),
): Promise<McpConnectionSummary[]> {
  const rows = await runner
    .select({
      ...connectionWithServerSelection,
      toolCount: mcpCatalogRevisions.toolCount,
      refusedTools: mcpCatalogRevisions.refusedTools,
    })
    .from(mcpConnections)
    .innerJoin(mcpServers, eq(mcpConnections.serverId, mcpServers.id))
    // LEFT join: a connection lists before its first revision.
    .leftJoin(
      mcpCatalogRevisions,
      eq(mcpCatalogRevisions.id, mcpConnections.currentCatalogRevisionId),
    )
    .where(eq(mcpConnections.userId, userId))
    .orderBy(desc(mcpConnections.updatedAt))
    .limit(100);

  return rows.map(({ toolCount, refusedTools, ...row }) => ({
    ...joinConnection(row),
    toolCount,
    refusedTools: refusedTools ?? [],
  }));
}

/** One owned connection and its current catalog revision. */
export type OwnedCurrentCatalogRow = Pick<McpConnection, "instanceKey" | "label"> & {
  namespace: McpServer["id"];
  connectionId: McpConnection["id"];
  revisionId: McpCatalogRevision["id"];
  descriptorCount: McpCatalogRevision["toolCount"];
} & Pick<McpCatalogRevision, "revisionHash">;

/**
 * The bound on each server-written summary string (`title`, `description`) the model can read
 * (#1866). A longer string keeps this many characters, then a `…[+N chars]` marker.
 */
const MAX_CATALOG_SUMMARY_TEXT_CHARS = 240;

declare const catalogSummaryTextBrand: unique symbol;

/**
 * Server-written catalog text after `summarizeBody` redacted it and cut it to
 * `MAX_CATALOG_SUMMARY_TEXT_CHARS`. A plain `string` does not type-check where this type is
 * required. A cast still does, and no gate stops it.
 */
export type CatalogSummaryText = string & { readonly [catalogSummaryTextBrand]: true };

/** The brand's mint: the read boundary bounds the text, so no reader gets the raw string. */
const catalogSummaryTextSchema = z.string().transform((value) => {
  // SAFETY: `summarizeBody` bounded and redacted the value, which is what the brand names.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the brand's mint, after the bound
  return summarizeBody(value, MAX_CATALOG_SUMMARY_TEXT_CHARS) as CatalogSummaryText;
});

/**
 * One stored descriptor summary. A malformed `title` or `description` is dropped, not fatal:
 * the SQL projection gives JSON `null` for a missing key.
 */
const catalogSummarySchema = z.object({
  name: z.string().min(1),
  title: catalogSummaryTextSchema.optional().catch(undefined),
  description: catalogSummaryTextSchema.optional().catch(undefined),
});

/** A malformed entry becomes `null`, not a gap, so index `i` stays descriptor `offset + i`. */
const catalogSummarySliceSchema = z.array(catalogSummarySchema.nullable().catch(null));

export type OwnedCurrentCatalogSliceRow = OwnedCurrentCatalogRow & {
  /** Absolute zero-based position of the first projected descriptor. */
  descriptorOffset: number;
  /** `{ name, title, description }` summaries projected in SQL, so full descriptors stay in the database. */
  summaries: z.infer<typeof catalogSummarySliceSchema>;
};

export type OwnedCurrentCatalogDescriptorRow = OwnedCurrentCatalogRow & {
  /** The exact selected descriptor, or null when the current catalog has no such name. */
  descriptor: unknown;
};

export type OwnedCurrentCatalogPosition = Pick<
  OwnedCurrentCatalogRow,
  "namespace" | "instanceKey" | "connectionId"
>;

export type ReadOwnedCurrentCatalogSliceInput = Pick<McpConnection, "userId"> & {
  connectionId: McpConnection["id"];
  descriptorOffset: number;
  descriptorLimit: number;
};

export type ReadOwnedCurrentCatalogDescriptorInput = Pick<McpConnection, "userId"> & {
  connectionId: McpConnection["id"];
  remoteName: string;
};

export type ListOwnedCurrentCatalogSlicesInput = Pick<McpConnection, "userId"> & {
  namespace?: McpServer["id"];
  connectionId?: McpConnection["id"];
  /** Only these servers, when set. An empty list matches none. */
  serverIds?: readonly McpServer["id"][];
  /** Exclusive stable-order position from the last catalog row already scanned. */
  after?: OwnedCurrentCatalogPosition;
  /** Both limits are clamped again. `catalogLimit: 0` only answers `hasMore`. */
  catalogLimit: number;
  descriptorLimit: number;
};

export interface OwnedCurrentCatalogSlicePage {
  rows: OwnedCurrentCatalogSliceRow[];
  /** One more owned current catalog follows the last row in stable order. */
  hasMore: boolean;
}

const ownedCurrentCatalogSelection = {
  namespace: mcpServers.id,
  connectionId: mcpConnections.id,
  instanceKey: mcpConnections.instanceKey,
  label: mcpConnections.label,
  revisionId: mcpCatalogRevisions.id,
  revisionHash: mcpCatalogRevisions.revisionHash,
  descriptorCount: sql<number>`jsonb_array_length(${mcpCatalogRevisions.descriptors})`.mapWith(
    Number,
  ),
} as const;

function boundedLimit(value: number, maximum: number): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(
      `MCP catalog projection limit must be a non-negative integer; received ${value}`,
    );
  }

  return Math.min(value, maximum);
}

/** SQL summary projection over a bounded slice. Takes SQL inputs so it works on a table or a CTE. */
function descriptorSummarySlice(descriptors: SQL, offset: SQL, limit: SQL): SQL<unknown> {
  return sql`coalesce((
    select jsonb_agg(
             jsonb_build_object(
               'name', selected.descriptor -> 'name',
               'title', selected.descriptor -> 'title',
               'description', selected.descriptor -> 'description'
             )
             order by projected."index"
           )
      from generate_series(
             0::bigint,
             greatest(
               least(
                 ${limit}::bigint,
                 jsonb_array_length(${descriptors})::bigint - ${offset}::bigint
               ),
               0::bigint
             ) - 1::bigint
           ) as projected("index")
     cross join lateral (
       select ${descriptors} -> (${offset}::bigint + projected."index")::integer
     ) as selected(descriptor)
  ), '[]'::jsonb)`;
}

function toCatalogSliceRow(
  row: OwnedCurrentCatalogRow & { summaries: unknown },
  descriptorOffset: number,
): OwnedCurrentCatalogSliceRow {
  const summaries = catalogSummarySliceSchema.safeParse(row.summaries);

  if (!summaries.success) {
    throw new Error("MCP catalog summary slice is not a JSON array");
  }

  return { ...row, descriptorOffset, summaries: summaries.data };
}

function ownedServerJoin(userId: string) {
  return and(eq(mcpServers.id, mcpConnections.serverId), eq(mcpServers.userId, userId));
}

const currentRevisionJoin = and(
  eq(mcpCatalogRevisions.connectionId, mcpConnections.id),
  eq(mcpCatalogRevisions.id, mcpConnections.currentCatalogRevisionId),
);

function ownedConnectionWhere(userId: string, connectionId: string) {
  return and(eq(mcpConnections.userId, userId), eq(mcpConnections.id, connectionId));
}

/** Read one bounded summary slice from an owned connection's exact current catalog. */
export async function readOwnedCurrentCatalogSlice(
  input: ReadOwnedCurrentCatalogSliceInput,
  runner: DbRunner = db(),
): Promise<OwnedCurrentCatalogSliceRow | undefined> {
  const descriptorOffset = boundedLimit(input.descriptorOffset, Number.MAX_SAFE_INTEGER);

  const descriptorLimit = boundedLimit(
    input.descriptorLimit,
    MCP_DISCOVERY_SCAN_BUDGET.descriptorLimit,
  );

  const [row] = await runner
    .select({
      ...ownedCurrentCatalogSelection,
      summaries: descriptorSummarySlice(
        sql`${mcpCatalogRevisions.descriptors}`,
        sql`${descriptorOffset}`,
        sql`${descriptorLimit}`,
      ),
    })
    .from(mcpConnections)
    .innerJoin(mcpServers, ownedServerJoin(input.userId))
    .innerJoin(mcpCatalogRevisions, currentRevisionJoin)
    .where(ownedConnectionWhere(input.userId, input.connectionId))
    .limit(1);

  return row ? toCatalogSliceRow(row, descriptorOffset) : undefined;
}

/**
 * Read one descriptor by `name` in SQL. Does not depend on array order, so
 * legacy revisions also resolve. Ingest caps a catalog at 1,000 descriptors.
 */
export async function readOwnedCurrentCatalogDescriptor(
  input: ReadOwnedCurrentCatalogDescriptorInput,
  runner: DbRunner = db(),
): Promise<OwnedCurrentCatalogDescriptorRow | undefined> {
  const [row] = await runner
    .select({
      ...ownedCurrentCatalogSelection,
      descriptor: sql<unknown>`(
        select candidate.descriptor
          from jsonb_array_elements(${mcpCatalogRevisions.descriptors}) as candidate(descriptor)
         where candidate.descriptor ->> 'name' = ${input.remoteName}
         limit 1
      )`,
    })
    .from(mcpConnections)
    .innerJoin(mcpServers, ownedServerJoin(input.userId))
    .innerJoin(mcpCatalogRevisions, currentRevisionJoin)
    .where(ownedConnectionWhere(input.userId, input.connectionId))
    .limit(1);

  return row ? { ...row, descriptor: row.descriptor ?? null } : undefined;
}

/**
 * One `listOwnedCurrentCatalogSlices` row. `descriptorCount` is `integer`, so a number;
 * `toCatalogSliceRow` parses `summaries`; `ordinal` only orders the page and is dropped.
 */
const catalogSliceRowSchema = z.object({
  namespace: z.string(),
  connectionId: z.string(),
  instanceKey: z.string(),
  label: z.string(),
  revisionId: z.string(),
  revisionHash: z.string(),
  descriptorCount: z.number(),
  summaries: z.unknown(),
}) satisfies z.ZodType<OwnedCurrentCatalogRow & { summaries: unknown }>;

/**
 * One page of owned current catalogs in `(server_id, instance_key)` order, in one query.
 * Fetches `catalogLimit + 1` rows; the extra one only answers `hasMore`.
 */
export async function listOwnedCurrentCatalogSlices(
  input: ListOwnedCurrentCatalogSlicesInput,
  runner: DbRunner = db(),
): Promise<OwnedCurrentCatalogSlicePage> {
  const catalogLimit = boundedLimit(input.catalogLimit, MCP_DISCOVERY_SCAN_BUDGET.catalogLimit);

  const descriptorLimit = boundedLimit(
    input.descriptorLimit,
    MCP_DISCOVERY_SCAN_BUDGET.descriptorLimit,
  );

  const ownedCurrentCatalog = and(
    eq(mcpConnections.userId, input.userId),
    sql`${mcpConnections.currentCatalogRevisionId} is not null`,
    input.namespace !== undefined ? eq(mcpConnections.serverId, input.namespace) : undefined,
    input.connectionId !== undefined ? eq(mcpConnections.id, input.connectionId) : undefined,
    input.serverIds !== undefined
      ? inArray(mcpConnections.serverId, [...input.serverIds])
      : undefined,
    input.after
      ? sql`(${mcpConnections.serverId}, ${mcpConnections.instanceKey}) > (${input.after.namespace}, ${input.after.instanceKey})`
      : undefined,
  );

  const result = await runner.execute(sql`
    with selected_catalogs as (
      select pointer."namespace",
             pointer."connectionId",
             pointer."instanceKey",
             pointer."label",
             ${mcpCatalogRevisions.id} as "revisionId",
             ${mcpCatalogRevisions.revisionHash} as "revisionHash",
             jsonb_array_length(${mcpCatalogRevisions.descriptors}) as "descriptorCount",
             ${mcpCatalogRevisions.descriptors} as "catalogDescriptors",
             pointer."ordinal"
        from (
          select ${mcpConnections.serverId} as "namespace",
                 ${mcpConnections.id} as "connectionId",
                 ${mcpConnections.instanceKey} as "instanceKey",
                 ${mcpConnections.label} as "label",
                 ${mcpConnections.currentCatalogRevisionId} as "revisionId",
                 row_number() over (
                   order by ${mcpConnections.serverId}, ${mcpConnections.instanceKey}
                 ) as "ordinal"
            from ${mcpConnections}
           where ${ownedCurrentCatalog}
           order by ${mcpConnections.serverId}, ${mcpConnections.instanceKey}
           limit ${catalogLimit + 1}
        ) pointer
        join ${mcpServers}
          on ${mcpServers.id} = pointer."namespace"
         and ${mcpServers.userId} = ${input.userId}
        join ${mcpCatalogRevisions}
          on ${mcpCatalogRevisions.connectionId} = pointer."connectionId"
         and ${mcpCatalogRevisions.id} = pointer."revisionId"
    ), budgeted_catalogs as (
      select selected_catalogs.*,
             coalesce(
               sum("descriptorCount") over (
                 order by "ordinal"
                 rows between unbounded preceding and 1 preceding
               ),
               0
             )::integer as "descriptorsBefore"
        from selected_catalogs
    )
    select "namespace",
           "connectionId",
           "instanceKey",
           "label",
           "revisionId",
           "revisionHash",
           "descriptorCount",
           "ordinal",
           ${descriptorSummarySlice(
             sql`"catalogDescriptors"`,
             sql`0`,
             sql`case when "ordinal" <= ${catalogLimit} then ${descriptorLimit} - "descriptorsBefore" else 0 end`,
           )} as "summaries"
      from budgeted_catalogs
     order by "ordinal"
  `);

  const fetched = rowsFromExecute(result, catalogSliceRowSchema);

  return {
    rows: fetched.slice(0, catalogLimit).map((row) => toCatalogSliceRow(row, 0)),
    hasMore: fetched.length > catalogLimit,
  };
}

export async function updateConnection(
  id: string,
  patch: McpConnectionUpdate,
  runner: DbRunner = db(),
): Promise<McpConnection | undefined> {
  const [row] = await runner
    .update(mcpConnections)
    .set(withRecoverySchedule(patch))
    .where(eq(mcpConnections.id, id))
    .returning();

  return row;
}

/**
 * {@link updateConnection}, but a `disconnected` row stays as it is. For a write that follows an
 * earlier owner action or a client callback: a Disconnect that came in between wins (SM-12).
 */
export async function updateConnectionUnlessDisconnected(
  id: string,
  patch: McpConnectionUpdate,
  runner: DbRunner = db(),
): Promise<boolean> {
  const rows = await runner
    .update(mcpConnections)
    .set(withRecoverySchedule(patch))
    .where(and(eq(mcpConnections.id, id), ne(mcpConnections.status, "disconnected")))
    .returning({ id: mcpConnections.id });

  return rows.length > 0;
}

/** Rename an owned connection. Owner check is in the `WHERE`; only `label` changes. */
export async function renameOwnedConnection(
  input: { connectionId: string; userId: string; label: string },
  runner: DbRunner = db(),
): Promise<McpConnection | undefined> {
  const [row] = await runner
    .update(mcpConnections)
    .set({ label: input.label })
    .where(and(eq(mcpConnections.id, input.connectionId), eq(mcpConnections.userId, input.userId)))
    .returning();

  return row;
}

/** Caller-supplied refusal check, run under the row lock, so this module never imports the ledger. */
export interface McpConnectionRemovalGate {
  /** Runs inside the removal transaction, after the owner row lock. True = refuse. */
  blocks(tx: DbTransaction, input: { connectionId: string; userId: string }): Promise<boolean>;
}

export type McpConnectionRemovalOutcome = "removed" | "not_found" | "blocked";

/**
 * Delete an owned connection; credentials cascade. Lock `FOR UPDATE`, run the gate, delete.
 * The lock makes the gate race-free: an invocation insert takes `FOR KEY SHARE` on the row.
 * `gate` is required; skip it with an explicit `"none"`.
 */
export async function deleteOwnedConnection(
  input: { connectionId: string; userId: string; gate: McpConnectionRemovalGate | "none" },
  runner: DbRunner = db(),
): Promise<McpConnectionRemovalOutcome> {
  return runAtomic(runner, async (tx) => {
    const [locked] = await tx
      .select({ id: mcpConnections.id })
      .from(mcpConnections)
      .where(
        and(eq(mcpConnections.id, input.connectionId), eq(mcpConnections.userId, input.userId)),
      )
      .for("update")
      .limit(1);

    if (!locked) return "not_found";

    if (
      input.gate !== "none" &&
      (await input.gate.blocks(tx, {
        connectionId: input.connectionId,
        userId: input.userId,
      }))
    ) {
      return "blocked";
    }

    const connection = await readOwnedConnection(input.connectionId, input.userId, tx);

    const deleted = await tx
      .delete(mcpConnections)
      .where(
        and(eq(mcpConnections.id, input.connectionId), eq(mcpConnections.userId, input.userId)),
      )
      .returning({ id: mcpConnections.id });

    if (!connection || deleted.length === 0) return "not_found";

    // Only the user removes a connection. A disconnected one already has its act.
    if (connection.status !== "disconnected") {
      await recordMcpConnectionAct({ kind: "disconnect", connection }, tx);
    }

    return "removed";
  });
}

/**
 * `readEndpointFault` belongs to the catalog that the pointer names (ADR-0130 decision 9), so only
 * an activation (a non-null `nextRevisionId`) writes it, and each activation must. No other write
 * of a connection can set or clear it.
 */
export type CompareAndSetCatalogRevisionInput = {
  connectionId: string;
  expectedCurrentRevisionId: string | null;
  // Not `Omit<McpConnectionUpdate, ...>`: `Omit` merges the union, so it loses the error pair.
  patch: Omit<McpConnectionFieldUpdate, "currentCatalogRevisionId"> & McpConnectionErrorUpdate;
} & (
  | { nextRevisionId: string; readEndpointFault: McpConnection["readEndpointFault"] }
  | { nextRevisionId: null; readEndpointFault?: never }
);

/** Compare-and-set on the revision pointer, so a stale worker cannot overwrite a newer one. */
export async function compareAndSetCatalogRevision(
  input: CompareAndSetCatalogRevisionInput,
  runner: DbRunner = db(),
): Promise<McpConnection | undefined> {
  const expectedPointer = input.expectedCurrentRevisionId
    ? eq(mcpConnections.currentCatalogRevisionId, input.expectedCurrentRevisionId)
    : isNull(mcpConnections.currentCatalogRevisionId);

  const [row] = await runner
    .update(mcpConnections)
    .set({
      ...withRecoverySchedule(input.patch),
      currentCatalogRevisionId: input.nextRevisionId,
      ...(input.nextRevisionId === null ? {} : { readEndpointFault: input.readEndpointFault }),
    })
    .where(and(eq(mcpConnections.id, input.connectionId), expectedPointer))
    .returning();

  return row;
}

// ===========================================================================
// Catalog revisions (immutable, append-only)
// ===========================================================================

async function readRevisionById(
  id: string,
  runner: DbRunner = db(),
): Promise<McpCatalogRevision | undefined> {
  const [row] = await runner
    .select()
    .from(mcpCatalogRevisions)
    .where(eq(mcpCatalogRevisions.id, id))
    .limit(1);

  return row;
}

export async function readRevisionByHash(
  connectionId: string,
  revisionHash: string,
  runner: DbRunner = db(),
): Promise<McpCatalogRevision | undefined> {
  const [row] = await runner
    .select()
    .from(mcpCatalogRevisions)
    .where(
      and(
        eq(mcpCatalogRevisions.connectionId, connectionId),
        eq(mcpCatalogRevisions.revisionHash, revisionHash),
      ),
    )
    .limit(1);

  return row;
}

export async function readCurrentRevision(
  connectionId: string,
  runner: DbRunner = db(),
): Promise<McpCatalogRevision | undefined> {
  const connection = await readConnection(connectionId, runner);

  if (!connection?.currentCatalogRevisionId) return undefined;

  return readRevisionById(connection.currentCatalogRevisionId, runner);
}

export interface PublishCatalogRevisionInput {
  connectionId: string;
  /** Stable authority hash (`McpCatalogSnapshot.revision`, "sha256:..."). */
  revisionHash: string;
  /**
   * Admitted descriptors in `compareMcpToolNames` order. Hashes, read-only map,
   * and count derive from them ({@link projectCatalogRevision}).
   */
  descriptors: readonly Tool[];
  /**
   * The tools whose descriptor came from the built-in's read-only endpoint
   * (`McpCatalogSnapshot.readEndpointTools`). Absent for a connection with no read endpoint.
   */
  readEndpointTools?: readonly string[] | undefined;
  /** The tools that admission left out (`McpCatalogSnapshot.refusedTools`). Absent means none. */
  refusedTools?: readonly McpRefusedTool[] | undefined;
}

/** Require strict `compareMcpToolNames` order, which also proves names are unique. */
function assertCanonicalCatalogPublication(descriptors: readonly Tool[]): void {
  for (let index = 1; index < descriptors.length; index += 1) {
    const previous = descriptors[index - 1];
    const current = descriptors[index];

    if (
      previous === undefined ||
      current === undefined ||
      compareMcpToolNames(previous.name, current.name) >= 0
    ) {
      throw new Error("MCP catalog descriptors must use unique canonical tool-name order");
    }
  }
}

/**
 * Publish or reuse a revision and point the connection at it, atomically.
 * Idempotent on `(connectionId, revisionHash)`. A re-publish never repairs an old
 * row, so pre-`read_only_hints` revisions keep `{}` and the `high` floor (ADR-0096).
 */
export async function publishCatalogRevision(
  input: PublishCatalogRevisionInput,
  runner: DbRunner = db(),
): Promise<McpCatalogRevision> {
  const run = async (tx: DbRunner) => {
    const revision = await insertCatalogRevisionInTx(input, tx);
    await tx
      .update(mcpConnections)
      .set({ currentCatalogRevisionId: revision.id })
      .where(eq(mcpConnections.id, input.connectionId));

    return revision;
  };

  return runAtomic(runner, run);
}

/** Insert a revision without making it current. The manager promotes it once its generation is still live. */
export async function insertCatalogRevision(
  input: PublishCatalogRevisionInput,
  runner: DbRunner = db(),
): Promise<McpCatalogRevision> {
  const run = (tx: DbRunner) => insertCatalogRevisionInTx(input, tx);

  return runAtomic(runner, run);
}

async function insertCatalogRevisionInTx(
  input: PublishCatalogRevisionInput,
  tx: DbRunner,
): Promise<McpCatalogRevision> {
  assertCanonicalCatalogPublication(input.descriptors);
  const projection = projectCatalogRevision(input.descriptors, input.readEndpointTools ?? []);

  const [inserted] = await tx
    .insert(mcpCatalogRevisions)
    .values({
      connectionId: input.connectionId,
      revisionHash: input.revisionHash,
      descriptors: input.descriptors,
      descriptorHashes: projection.descriptorHashes,
      readOnlyHints: projection.readOnlyHints,
      readEndpointTools: projection.readEndpointTools,
      refusedTools: [...(input.refusedTools ?? [])],
      toolCount: input.descriptors.length,
    })
    .onConflictDoNothing({
      target: [mcpCatalogRevisions.connectionId, mcpCatalogRevisions.revisionHash],
    })
    .returning();

  const revision =
    inserted ?? (await readRevisionByHash(input.connectionId, input.revisionHash, tx));

  if (!revision) {
    // Unreachable: the row was either just inserted or already present.
    throw new Error(
      `publishCatalogRevision: revision vanished for connection ${input.connectionId}`,
    );
  }

  return revision;
}
