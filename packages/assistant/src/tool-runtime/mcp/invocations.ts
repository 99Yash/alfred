/**
 * Persistence for `mcp_invocation` and `mcp_tool_policy`, plus the one tool-identity
 * resolution the approval gate, the broker, and the two review stores (`policy.ts`,
 * `health-mapping.ts`) share (ADR-0088).
 * The connection half must not import this module: that makes a cycle.
 * Normal-call transitions live in `broker.ts`; successor reservation in `recovery.ts`.
 */

import { assertNever } from "@alfred/contracts";
import type {
  ExternalToolRef,
  IntegrationSlug,
  McpEffectClass,
  ToolOutputKind,
  ToolReadClass,
} from "@alfred/contracts";
import { db, type DbTransaction } from "@alfred/db";
import { requireRow, runAtomic, type DbRunner } from "@alfred/db/helpers";
import {
  actionStagings,
  mcpCatalogRevisions,
  mcpConnections,
  mcpInvocation,
  mcpServers,
  mcpToolPolicy,
  type McpConnection,
  type McpInvocation,
  type McpToolPolicyRow,
  type NewMcpToolPolicyRow,
} from "@alfred/db/schemas";
import {
  builtInOutputKind,
  builtInReadClass,
  builtInReadOnlyResourceTool,
  integrationOfMcpEndpoint,
  builtInToolPolicy,
  codeOwnsReadClass,
  type BuiltInToolPolicy,
  type BuiltInToolRef,
  type McpConnectionRemovalGate,
} from "@alfred/assistant/connections/mcp";
import { NOT_A_CONFIRMED_READ, type ReadFacts } from "../read-route";
import { and, eq, exists, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

// --- Per-tool policy ---

export async function readToolPolicy(
  connectionId: string,
  remoteName: string,
  descriptorHash: string,
  runner: DbRunner = db(),
): Promise<McpToolPolicyRow | undefined> {
  const [row] = await runner
    .select()
    .from(mcpToolPolicy)
    .where(
      and(
        eq(mcpToolPolicy.connectionId, connectionId),
        eq(mcpToolPolicy.remoteName, remoteName),
        eq(mcpToolPolicy.descriptorHash, descriptorHash),
      ),
    )
    .limit(1);

  return row;
}

export interface ResolveMcpToolIdentityInput {
  userId: string;
  connectionId: string;
  remoteName: string;
  /** The catalog revision under which the caller selected this tool. */
  catalogRevision: string;
}

export type OwnedMcpConnectionRef = Pick<McpConnection, "id" | "currentCatalogRevisionId">;

export type McpToolIdentityResolution =
  | {
      status: "resolved";
      connection: OwnedMcpConnectionRef;
      descriptorHash: string;
      /** The review for this exact descriptor. */
      policy: McpToolPolicyRow | undefined;
      /** A review exists under any descriptor hash. Drift must re-gate, not fall to the structural downgrade (ADR-0096). */
      reviewed: boolean;
      /**
       * The code-owned entry for this exact built-in descriptor (ADR-0096 amendment, 2026-11-13).
       * Set only when the owner never reviewed the tool, so an owner review always wins.
       */
      codePolicy: BuiltInToolPolicy | undefined;
      /**
       * The tool reached Alfred from a built-in read-only resource: the whole endpoint (ADR-0096),
       * or the read endpoint that its revision routes it to (ADR-0130 decision 9).
       */
      readOnlyResource: boolean;
      readOnly: boolean;
      /**
       * The output of this exact descriptor. Code's declaration (`builtInOutputKind`) when code
       * owns the read (`codeOwnsReadClass`), else the owner's review (ADR-0130 amendment (a)).
       */
      output: ToolOutputKind | undefined;
      /** The read class of this exact descriptor, from the same owner as `output` (ADR-0130 decision 1). */
      readClass: ToolReadClass | undefined;
      /** The integration whose policy rule governs the call: a built-in's provider, else `mcp`. */
      policyIntegration: IntegrationSlug;
    }
  | {
      status: "unresolved";
      /** Why. The floor is the same; the UI shows the reason. `revision_stale` also covers no published revision. */
      reason: McpToolIdentityUnresolvedReason;
      /** Set when the caller owns the connection. */
      connection: OwnedMcpConnectionRef | undefined;
    };

export type McpToolIdentityUnresolvedReason =
  | "connection_missing"
  | "revision_stale"
  | "descriptor_missing";

type ResolvedMcpToolIdentity = Extract<McpToolIdentityResolution, { status: "resolved" }>;

/** The descriptor hash a catalog revision records for one remote tool. */
function descriptorHashOf(remoteName: string) {
  return sql<string | null>`${mcpCatalogRevisions.descriptorHashes} ->> ${remoteName}`;
}

/** Only a literal `true` counts as a read-only claim. */
function readOnlyHintOf(remoteName: string | SQL<string>) {
  return sql<boolean>`coalesce(
    ${mcpCatalogRevisions.readOnlyHints} -> ${remoteName} = 'true'::jsonb, false
  )`;
}

/** The revision records that the built-in's read-only endpoint serves this tool (ADR-0130 decision 9). */
function servedByReadEndpointOf(remoteName: string | SQL<string>) {
  return sql<boolean>`coalesce(
    ${mcpCatalogRevisions.readEndpointTools} -> ${remoteName} = 'true'::jsonb, false
  )`;
}

/** A published `readOnlyHint`, and no review that classes the tool as anything but a read. */
function readOnlyClaimHolds(readOnly: boolean, effectClass: string | undefined): boolean {
  return readOnly && (effectClass === undefined || effectClass === "read");
}

/**
 * The effect class of a resolved tool: the owner's review, else the code-owned entry, else the
 * structural branch, else `unknown`, which the broker treats as effectful. The structural branch
 * is the read authority of the read route and of the tier: a built-in read-only endpoint and the
 * tool's published `readOnlyHint` (ADR-0096 amendment 2026-11-18). A drifted review gives
 * `unknown`, as it gives the `high` floor.
 */
export function mcpToolEffectClass(identity: ResolvedMcpToolIdentity): McpEffectClass {
  if (identity.policy !== undefined) return identity.policy.effectClass;

  if (identity.codePolicy !== undefined) return identity.codePolicy.effectClass;

  return !identity.reviewed && identity.readOnly && identity.readOnlyResource ? "read" : "unknown";
}

/** The exact descriptor/policy pair that may authorize a fixed read. */
export function isReadOnlyMcpToolIdentity(identity: ResolvedMcpToolIdentity): boolean {
  return readOnlyClaimHolds(identity.readOnly, identity.policy?.effectClass);
}

/**
 * The read authority and the output of the current descriptor, for the read route only (ADR-0124
 * amendment 2026-11-18). For the route, the authority is independent of the server: a published
 * `readOnlyHint` counts only with a built-in read-only endpoint or a code pin of this exact
 * descriptor. The health mapping, the finalize guard, and the Google write refusal still use
 * `isReadOnlyMcpToolIdentity` and `isSelectedMcpToolReadOnly`, which are not route inputs. An owner review of this
 * exact descriptor decides alone. A review under another hash (drift) confirms nothing, and it
 * also cancels the code pin, the same as for the tier. The class and the output come from the
 * resolution (ADR-0130 amendment (a)).
 */
export function mcpReadFacts(identity: McpToolIdentityResolution): ReadFacts {
  if (identity.status !== "resolved") return NOT_A_CONFIRMED_READ;

  const read =
    identity.policy !== undefined
      ? identity.policy.effectClass === "read"
      : !identity.reviewed &&
        identity.readOnly &&
        (identity.codePolicy?.effectClass === "read" || identity.readOnlyResource);

  if (!read) return NOT_A_CONFIRMED_READ;

  return { read, output: identity.output, readClass: identity.readClass };
}

/**
 * Whether the tool the caller selected reads, judged at the revision it named, not the current one.
 * A call that failed because the catalog moved still gets an answer. The rule matches
 * {@link isReadOnlyMcpToolIdentity}: a literal `readOnlyHint`, and no review that says otherwise.
 * Not an approval input: the gate reads only the current revision.
 */
export async function isSelectedMcpToolReadOnly(
  input: ResolveMcpToolIdentityInput,
  runner: DbRunner = db(),
): Promise<boolean> {
  const descriptorHashExpr = descriptorHashOf(input.remoteName);

  const [row] = await runner
    .select({
      readOnly: readOnlyHintOf(input.remoteName),
      effectClass: mcpToolPolicy.effectClass,
    })
    .from(mcpCatalogRevisions)
    .innerJoin(
      mcpConnections,
      and(
        eq(mcpConnections.id, mcpCatalogRevisions.connectionId),
        eq(mcpConnections.userId, input.userId),
      ),
    )
    .leftJoin(
      mcpToolPolicy,
      and(
        eq(mcpToolPolicy.userId, input.userId),
        eq(mcpToolPolicy.connectionId, mcpCatalogRevisions.connectionId),
        eq(mcpToolPolicy.remoteName, input.remoteName),
        eq(mcpToolPolicy.descriptorHash, descriptorHashExpr),
      ),
    )
    .where(
      and(
        eq(mcpCatalogRevisions.connectionId, input.connectionId),
        eq(mcpCatalogRevisions.revisionHash, input.catalogRevision),
      ),
    )
    .limit(1);

  if (!row) return false;

  return readOnlyClaimHolds(row.readOnly === true, row.effectClass ?? undefined);
}

/**
 * The current catalog revision of one owned connection, or `null` when the user does not own it
 * or it has no published catalog. The server binds a call to this revision when the call is
 * proposed (ADR-0088 amendment 2026-11-18), and a Code Mode pass pins it (ADR-0116 amendment
 * 2026-11-18). A `null` bind leaves the call with no revision, so it keeps the `high` floor and
 * never runs.
 */
export async function readCurrentMcpCatalogRevision(
  input: { userId: string; connectionId: string },
  runner: DbRunner = db(),
): Promise<string | null> {
  const [row] = await runner
    .select({ revisionHash: mcpCatalogRevisions.revisionHash })
    .from(mcpConnections)
    .innerJoin(
      mcpCatalogRevisions,
      eq(mcpCatalogRevisions.id, mcpConnections.currentCatalogRevisionId),
    )
    .where(and(eq(mcpConnections.id, input.connectionId), eq(mcpConnections.userId, input.userId)))
    .limit(1);

  return row?.revisionHash ?? null;
}

/**
 * The current state of one server tool, for a write of the rule on it (ADR-0130 amendment (c)):
 * the integration whose rule governs the connection, and the tool's descriptor hash in the current
 * catalog. `null`: the caller does not own the connection. `descriptorHash` is `null` when the
 * current catalog has no such tool.
 */
export async function readCurrentMcpServerTool(
  input: { userId: string; connectionId: string; remoteName: string },
  runner: DbRunner = db(),
): Promise<{ integration: IntegrationSlug; descriptorHash: string | null } | null> {
  const [row] = await runner
    .select({
      endpointUrl: mcpServers.endpointUrl,
      descriptorHash: descriptorHashOf(input.remoteName),
    })
    .from(mcpConnections)
    .innerJoin(
      mcpServers,
      and(eq(mcpServers.id, mcpConnections.serverId), eq(mcpServers.userId, input.userId)),
    )
    .leftJoin(
      mcpCatalogRevisions,
      eq(mcpCatalogRevisions.id, mcpConnections.currentCatalogRevisionId),
    )
    .where(and(eq(mcpConnections.id, input.connectionId), eq(mcpConnections.userId, input.userId)))
    .limit(1);

  if (!row) return null;

  return {
    integration: integrationOfMcpEndpoint(row.endpointUrl) ?? "mcp",
    descriptorHash: row.descriptorHash,
  };
}

/** The stored facts of one tool in the current catalog of an owned connection. */
interface CurrentMcpToolRow {
  connection: OwnedMcpConnectionRef;
  endpointUrl: string;
  remoteName: string;
  descriptorHash: string;
  readOnly: boolean;
  servedByReadEndpoint: boolean;
  /** A review exists under any descriptor hash. */
  reviewed: boolean;
  /** The review for this exact descriptor. */
  policy: McpToolPolicyRow | undefined;
}

/** The one rule from stored facts to an identity, for one tool and for a whole catalog. */
function resolvedMcpToolIdentity(row: CurrentMcpToolRow): ResolvedMcpToolIdentity {
  const { policy, reviewed } = row;

  const tool: BuiltInToolRef = {
    endpointUrl: row.endpointUrl,
    remoteName: row.remoteName,
    descriptorHash: row.descriptorHash,
    readOnlyResource: builtInReadOnlyResourceTool(row.endpointUrl, row.servedByReadEndpoint),
  };

  const codeOwned = codeOwnsReadClass(tool);

  return {
    status: "resolved",
    connection: row.connection,
    descriptorHash: row.descriptorHash,
    policy,
    reviewed,
    codePolicy: reviewed ? undefined : builtInToolPolicy(tool),
    // Key on the endpoint, not `canonical_resource`: a moved endpoint loses the downgrade
    // (ADR-0094). A read-endpoint tool counts only by the route that its revision records.
    readOnlyResource: tool.readOnlyResource,
    readOnly: row.readOnly,
    // Code owns the class and the output of a read that it confirms. Else the owner's review of
    // this exact descriptor sets them, and an empty field stays empty (ADR-0130 amendment (a)).
    output: codeOwned ? builtInOutputKind(tool) : (policy?.outputKind ?? undefined),
    readClass: codeOwned ? builtInReadClass(tool) : (policy?.readClass ?? undefined),
    // A built-in follows its provider's rule. A user-added server keeps the `mcp` rule.
    policyIntegration: integrationOfMcpEndpoint(row.endpointUrl) ?? "mcp",
  };
}

/** One tool of a current catalog, with its identity. */
export interface CurrentMcpTool {
  remoteName: string;
  identity: ResolvedMcpToolIdentity;
}

/**
 * The identity of each tool in the current catalogs of the given connections that the user owns.
 * One statement for all of them, so each catalog and its reviews come from one snapshot, and a
 * caller that needs every route does not query for each connection or tool. The joins on one tool
 * are the joins of {@link resolveMcpToolIdentity}. A connection with no published catalog, or one
 * that the user does not own, gives no row.
 */
export async function resolveCurrentMcpToolIdentities(
  input: { userId: string; connectionIds: readonly string[] },
  runner: DbRunner = db(),
): Promise<CurrentMcpTool[]> {
  if (input.connectionIds.length === 0) return [];

  const remoteName = sql<string>`catalog_tool.remote_name`;
  const descriptorHash = sql<string>`catalog_tool.descriptor_hash`;
  const anyReviewedPolicy = alias(mcpToolPolicy, "any_reviewed_policy");

  const rows = await runner
    .select({
      connection: {
        id: mcpConnections.id,
        currentCatalogRevisionId: mcpConnections.currentCatalogRevisionId,
      },
      endpointUrl: mcpServers.endpointUrl,
      remoteName,
      descriptorHash,
      readOnly: readOnlyHintOf(remoteName),
      servedByReadEndpoint: servedByReadEndpointOf(remoteName),
      reviewed: exists(
        runner
          .select({ reviewed: sql`1` })
          .from(anyReviewedPolicy)
          .where(
            and(
              eq(anyReviewedPolicy.userId, input.userId),
              eq(anyReviewedPolicy.connectionId, mcpConnections.id),
              eq(anyReviewedPolicy.remoteName, remoteName),
            ),
          ),
      ),
      policy: mcpToolPolicy,
    })
    .from(mcpConnections)
    .innerJoin(
      mcpServers,
      and(eq(mcpServers.id, mcpConnections.serverId), eq(mcpServers.userId, input.userId)),
    )
    .innerJoin(
      mcpCatalogRevisions,
      eq(mcpCatalogRevisions.id, mcpConnections.currentCatalogRevisionId),
    )
    // One row for each tool of the catalog.
    .innerJoin(
      sql`jsonb_each_text(${mcpCatalogRevisions.descriptorHashes}) as catalog_tool(remote_name, descriptor_hash)`,
      sql`true`,
    )
    .leftJoin(
      mcpToolPolicy,
      and(
        eq(mcpToolPolicy.userId, input.userId),
        eq(mcpToolPolicy.connectionId, mcpConnections.id),
        eq(mcpToolPolicy.remoteName, remoteName),
        eq(mcpToolPolicy.descriptorHash, descriptorHash),
      ),
    )
    .where(
      and(inArray(mcpConnections.id, input.connectionIds), eq(mcpConnections.userId, input.userId)),
    );

  return rows.map((row) => ({
    remoteName: row.remoteName,
    identity: resolvedMcpToolIdentity({
      ...row,
      reviewed: row.reviewed === true,
      policy: row.policy ?? undefined,
    }),
  }));
}

/**
 * Resolve one selected MCP tool's identity in one query (runs on every `mcp.call`).
 * Stale revision, missing descriptor, or foreign connection gives `unresolved`.
 * The policy join also checks `userId`, so a cross-user row never downgrades.
 */
export async function resolveMcpToolIdentity(
  input: ResolveMcpToolIdentityInput,
  runner: DbRunner = db(),
): Promise<McpToolIdentityResolution> {
  const descriptorHashExpr = descriptorHashOf(input.remoteName);

  // Alias of the same table that ignores the descriptor hash.
  const anyReviewedPolicy = alias(mcpToolPolicy, "any_reviewed_policy");

  const [row] = await runner
    .select({
      connection: {
        id: mcpConnections.id,
        currentCatalogRevisionId: mcpConnections.currentCatalogRevisionId,
      },
      revisionHash: mcpCatalogRevisions.revisionHash,
      descriptorHash: descriptorHashExpr,
      readOnly: readOnlyHintOf(input.remoteName),
      servedByReadEndpoint: servedByReadEndpointOf(input.remoteName),
      // `exists`, not a join: one row per historic review would multiply the result.
      reviewed: exists(
        runner
          .select({ reviewed: sql`1` })
          .from(anyReviewedPolicy)
          .where(
            and(
              eq(anyReviewedPolicy.userId, input.userId),
              eq(anyReviewedPolicy.connectionId, mcpConnections.id),
              eq(anyReviewedPolicy.remoteName, input.remoteName),
            ),
          ),
      ),
      endpointUrl: mcpServers.endpointUrl,
      policy: mcpToolPolicy,
    })
    .from(mcpConnections)
    // Inner join: no server row, no endpoint, no identity.
    .innerJoin(
      mcpServers,
      and(eq(mcpServers.id, mcpConnections.serverId), eq(mcpServers.userId, input.userId)),
    )
    .leftJoin(
      mcpCatalogRevisions,
      eq(mcpCatalogRevisions.id, mcpConnections.currentCatalogRevisionId),
    )
    .leftJoin(
      mcpToolPolicy,
      and(
        eq(mcpToolPolicy.userId, input.userId),
        eq(mcpToolPolicy.connectionId, mcpConnections.id),
        eq(mcpToolPolicy.remoteName, input.remoteName),
        eq(mcpToolPolicy.descriptorHash, descriptorHashExpr),
      ),
    )
    .where(and(eq(mcpConnections.id, input.connectionId), eq(mcpConnections.userId, input.userId)))
    .limit(1);

  if (!row) {
    return { status: "unresolved", reason: "connection_missing", connection: undefined };
  }

  if (row.revisionHash !== input.catalogRevision) {
    return { status: "unresolved", reason: "revision_stale", connection: row.connection };
  }

  if (!row.descriptorHash) {
    return { status: "unresolved", reason: "descriptor_missing", connection: row.connection };
  }

  return resolvedMcpToolIdentity({
    connection: row.connection,
    endpointUrl: row.endpointUrl,
    remoteName: input.remoteName,
    descriptorHash: row.descriptorHash,
    readOnly: row.readOnly === true,
    servedByReadEndpoint: row.servedByReadEndpoint === true,
    reviewed: row.reviewed === true,
    policy: row.policy ?? undefined,
  });
}

/** Why an owner review cannot bind. Assignable to every review store's result union. */
type McpReviewUnresolvedState =
  | { status: "connection_missing" }
  | { status: "catalog_stale" }
  | { status: "not_found" };

/** The identity a review binds to, or the reason it cannot bind. */
type McpReviewTarget = ResolvedMcpToolIdentity | McpReviewUnresolvedState;

function reviewStateFromReason(reason: McpToolIdentityUnresolvedReason): McpReviewUnresolvedState {
  switch (reason) {
    case "connection_missing":
      return { status: "connection_missing" };
    case "revision_stale":
      return { status: "catalog_stale" };
    case "descriptor_missing":
      return { status: "not_found" };
    default:
      return assertNever(reason, "MCP tool identity unresolved reason");
  }
}

/**
 * Read path of the review stores: resolve `ref` for `userId`. No lock.
 * A mutation calls `lockMcpReviewTarget`, not this function.
 */
export async function resolveMcpReviewTarget(
  input: { userId: string; ref: ExternalToolRef },
  runner: DbRunner = db(),
): Promise<McpReviewTarget> {
  const identity = await resolveMcpToolIdentity(
    {
      userId: input.userId,
      connectionId: input.ref.connectionId,
      remoteName: input.ref.remoteName,
      catalogRevision: input.ref.catalogRevision,
    },
    runner,
  );

  return identity.status === "unresolved" ? reviewStateFromReason(identity.reason) : identity;
}

/**
 * Write path of the review stores: lock the owned connection row, then resolve in the same transaction.
 * Catalog publication updates that row, so the descriptor hash cannot move before the write.
 */
export async function lockMcpReviewTarget(
  tx: DbTransaction,
  input: { userId: string; ref: ExternalToolRef },
): Promise<McpReviewTarget> {
  const [owned] = await tx
    .select({ id: mcpConnections.id })
    .from(mcpConnections)
    .where(
      and(eq(mcpConnections.id, input.ref.connectionId), eq(mcpConnections.userId, input.userId)),
    )
    .for("update");

  if (owned === undefined) return { status: "connection_missing" };

  return resolveMcpReviewTarget(input, tx);
}

/** Upsert a review. The descriptor hash is in the key, so drift misses and falls back to `high`. */
export async function upsertToolPolicy(
  values: NewMcpToolPolicyRow,
  runner: DbRunner = db(),
): Promise<McpToolPolicyRow> {
  return runAtomic(runner, async (tx) => {
    // Lock the connection row so a first review cannot appear mid successor reservation.
    const [ownedConnection] = await tx
      .select({ id: mcpConnections.id })
      .from(mcpConnections)
      .where(
        and(eq(mcpConnections.id, values.connectionId), eq(mcpConnections.userId, values.userId)),
      )
      .for("update");

    requireRow(ownedConnection, "upsertToolPolicy owned connection");

    const [row] = await tx
      .insert(mcpToolPolicy)
      .values(values)
      .onConflictDoUpdate({
        target: [
          mcpToolPolicy.connectionId,
          mcpToolPolicy.remoteName,
          mcpToolPolicy.descriptorHash,
        ],
        set: {
          policyRevision: values.policyRevision,
          riskTier: values.riskTier,
          effectClass: values.effectClass,
          retryContract: values.retryContract,
          // `null`, not `undefined`: a review that clears a field must clear the column.
          readClass: values.readClass ?? null,
          outputKind: values.outputKind ?? null,
          reviewedAt: values.reviewedAt,
          reviewedNote: values.reviewedNote,
        },
      })
      .returning();

    return requireRow(row, "upsertToolPolicy");
  });
}
// --- Operation ledger ---

/** The one invocation for a staging row. A re-dispatch after a crash reads it instead of sending again. */
export async function readInvocationByStagingId(
  stagingId: string,
  runner: DbRunner = db(),
): Promise<McpInvocation | undefined> {
  const [row] = await runner
    .select()
    .from(mcpInvocation)
    .where(eq(mcpInvocation.stagingId, stagingId))
    .limit(1);

  return row;
}

/**
 * The arguments of each call to one of `remoteNames` that can have reached its server at or after
 * `since`. A call counts when a delivery was possible and no outcome proves that the server
 * refused it or failed it. The arguments are the ones that ran: dispatch binds `decided_input`
 * over `proposed_input`, and an `mcp.call` input holds them under `arguments`.
 */
export async function readPossiblyDeliveredMcpCallArguments(
  key: { userId: string; remoteNames: readonly string[]; since: Date },
  runner: DbRunner = db(),
): Promise<unknown[]> {
  const rows = await runner
    .select({
      arguments: sql<unknown>`coalesce(${actionStagings.decidedInput}, ${actionStagings.proposedInput}) -> 'arguments'`,
    })
    .from(mcpInvocation)
    .innerJoin(actionStagings, eq(actionStagings.id, mcpInvocation.stagingId))
    .where(
      and(
        eq(mcpInvocation.userId, key.userId),
        inArray(mcpInvocation.remoteName, [...key.remoteNames]),
        sql`${mcpInvocation.deliveryPossibleAt} >= ${key.since}`,
        or(
          isNull(mcpInvocation.effectOutcome),
          inArray(mcpInvocation.effectOutcome, ["succeeded", "unknown"]),
        ),
      ),
    );

  return rows.map((row) => row.arguments);
}

/** The unresolved operation that blocks a repeat, so the broker can explain the block. */
export async function findUnresolvedBarrier(
  key: { userId: string; connectionId: string; remoteName: string; argsHash: string },
  runner: DbRunner = db(),
): Promise<McpInvocation | undefined> {
  const [row] = await runner
    .select()
    .from(mcpInvocation)
    .where(
      and(
        eq(mcpInvocation.userId, key.userId),
        eq(mcpInvocation.connectionId, key.connectionId),
        eq(mcpInvocation.remoteName, key.remoteName),
        eq(mcpInvocation.argsHash, key.argsHash),
        isNull(mcpInvocation.resolvedAt),
      ),
    )
    .limit(1);

  return row;
}

/**
 * Block connection removal while an invocation is unresolved, so ambiguous-write evidence survives.
 * Injected into the connection half, which must not import the ledger.
 */
export const mcpUnresolvedInvocationGate: McpConnectionRemovalGate = {
  async blocks(tx, { connectionId, userId }) {
    const [row] = await tx
      .select({ id: mcpInvocation.id })
      .from(mcpInvocation)
      .where(
        and(
          eq(mcpInvocation.userId, userId),
          eq(mcpInvocation.connectionId, connectionId),
          isNull(mcpInvocation.resolvedAt),
        ),
      )
      .limit(1);

    return row !== undefined;
  },
};

export interface ReconcileSummary {
  /** `prepared` rows that never sent. Resolved. */
  abandoned: number;
  /** `delivery_possible` reads. Resolved. */
  resolvedReads: number;
  /** `delivery_possible` writes. Outcome unknown, left blocked. */
  markedUnknown: number;
  /** Split invocation/staging barriers repaired without sending. */
  alignedStagingBarriers: number;
}

/**
 * Boot sweep over rows a dead process left unresolved, before any dispatch.
 * Resolve `prepared` rows and ambiguous reads. Mark ambiguous writes `unknown`
 * and `blocked`, but keep `resolvedAt` null so an identical repeat still fails.
 */
export async function reconcileInflightInvocations(
  userId?: string,
  runner: DbRunner = db(),
): Promise<ReconcileSummary> {
  const run = async (tx: DbRunner): Promise<ReconcileSummary> => {
    const scope = userId ? [eq(mcpInvocation.userId, userId)] : [];

    const abandoned = await tx
      .update(mcpInvocation)
      .set({
        resolvedAt: sql`now()`,
        resolutionReason: "reconciled_abandoned",
        retryDisposition: "safe",
      })
      .where(
        and(
          ...scope,
          eq(mcpInvocation.attemptLifecycle, "prepared"),
          isNull(mcpInvocation.successorOf),
          isNull(mcpInvocation.resolvedAt),
        ),
      )
      .returning({ id: mcpInvocation.id });

    const resolvedReads = await tx
      .update(mcpInvocation)
      .set({
        resolvedAt: sql`now()`,
        resolutionReason: "reconciled_read_safe",
        retryDisposition: "safe",
      })
      .where(
        and(
          ...scope,
          eq(mcpInvocation.attemptLifecycle, "delivery_possible"),
          eq(mcpInvocation.effectClass, "read"),
          isNull(mcpInvocation.effectOutcome),
          isNull(mcpInvocation.resolvedAt),
        ),
      )
      .returning({ id: mcpInvocation.id });

    const markedUnknown = await tx
      .update(mcpInvocation)
      .set({
        effectOutcome: "unknown",
        retryDisposition: "blocked",
        resolutionReason: "reconciled_ambiguous",
      })
      .where(
        and(
          ...scope,
          eq(mcpInvocation.attemptLifecycle, "delivery_possible"),
          isNull(mcpInvocation.effectOutcome),
          isNull(mcpInvocation.resolvedAt),
        ),
      )
      .returning({ id: mcpInvocation.id, stagingId: mcpInvocation.stagingId });

    // A crash between the invocation's `unknown` write and the staging write splits them.
    // Align the staging half. No network call.
    const splitStagingBarriers = await tx
      .select({ stagingId: actionStagings.id })
      .from(mcpInvocation)
      .innerJoin(actionStagings, eq(actionStagings.id, mcpInvocation.stagingId))
      .where(
        and(
          ...scope,
          inArray(mcpInvocation.attemptLifecycle, ["delivery_possible", "response_received"]),
          eq(mcpInvocation.effectOutcome, "unknown"),
          eq(mcpInvocation.retryDisposition, "blocked"),
          isNull(mcpInvocation.resolvedAt),
          or(
            inArray(actionStagings.outcome, ["planned", "dispatching", "failed", "succeeded"]),
            isNull(actionStagings.outcome),
          ),
        ),
      );

    if (splitStagingBarriers.length > 0) {
      await tx
        .update(actionStagings)
        .set({
          status: "executed",
          outcome: "unknown",
          executedAt: sql`coalesce(${actionStagings.executedAt}, now())`,
          rowVersion: sql`${actionStagings.rowVersion} + 1`,
        })
        .where(
          inArray(
            actionStagings.id,
            splitStagingBarriers.map((row) => row.stagingId),
          ),
        );
    }

    return {
      abandoned: abandoned.length,
      resolvedReads: resolvedReads.length,
      markedUnknown: markedUnknown.length,
      alignedStagingBarriers: splitStagingBarriers.length,
    };
  };

  return runAtomic(runner, run);
}
