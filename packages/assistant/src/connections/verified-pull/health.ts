/**
 * Owner-reviewed MCP health reads for briefing loops (#1196).
 * Results reach the store only through the broker, which re-checks the mapping and logs the call.
 * Any doubtful read mints nothing, and no result grants closure directly.
 */

import {
  deriveLoopEntityRef,
  mcpHealthMappingDefinitionSchema,
  mcpHealthObjectTitleSchema,
  mcpHealthObjectUrlSchema,
  getPath,
  getStringPath,
  jsonValueSchema,
  MCP_HEALTH_MAPPING_RESULT_ITEM_MAX,
  MCP_HEALTH_MAPPING_TOKEN_MAX,
  type FactEvidence,
  type LoopEntityRef,
  type McpHealthMappingDefinition,
  type SourceAccount,
  type SourceIdentity,
} from "@alfred/contracts";
import { db } from "@alfred/db";
import {
  mcpCatalogRevisions,
  mcpConnections,
  mcpHealthMapping,
  mcpServers,
  type McpHealthMappingRow,
} from "@alfred/db/schemas";
import {
  mcpServerSource,
  parseMcpToolResult,
  type McpCallEnvelope,
} from "@alfred/assistant/connections/mcp";
import {
  approvedMcpHealthExternalId,
  deliveryInstantNow,
  MCP_APPROVED_HEALTH_EVENT_TYPE,
  MCP_APPROVED_HEALTH_KEY_KIND,
  MCP_APPROVED_HEALTH_KIND,
  objectStateStore,
  type ApprovedMcpHealthEvent,
  type CandidateKey,
  type DeliveryInstant,
  type ObjectState,
} from "@alfred/assistant/connections";
import { and, desc, eq, sql } from "drizzle-orm";
import type { z } from "zod";
import { logger } from "@alfred/logging";

/** Subject and from are untrusted text. */
export interface ApprovedMcpHealthLoop {
  documentId: string;
  subject: string | null;
  from: string | null;
}

export interface ApprovedMcpHealthLoopResult {
  documentId: string;
  /** Set only after one unique exact match folded. */
  candidate: CandidateKey<"about"> | null;
  /** The row after the store guards, never the raw provider claim. */
  state: ObjectState | null;
  /** For display only; it closes nothing. */
  detail: string;
}

export type CurrentMcpHealthMapping = Pick<
  McpHealthMappingRow,
  "connectionId" | "remoteName" | "descriptorHash" | "mappingRevision" | "definition"
> & {
  catalogRevision: string;
  definition: McpHealthMappingDefinition;
  /** The server of the connection, so each fact of the read names its source. */
  source: SourceIdentity;
};

/** No raw `call` seam on purpose: without the broker, the read is can't-check. */
export interface ApprovedMcpHealthCallInput {
  userId: string;
  connectionId: string;
  remoteName: string;
  catalogRevision: string;
  descriptorHash: string;
  mappingRevision: number;
}

/** A governed read and its `mcp_invocation` row, which is the receipt of each fact of the read. */
export interface ApprovedMcpHealthRead {
  invocationId: string;
  envelope: McpCallEnvelope;
}

export interface ApprovedMcpHealthDependencies {
  callApprovedHealthRead(input: ApprovedMcpHealthCallInput): Promise<ApprovedMcpHealthRead | null>;
}

const MAX_APPROVED_HEALTH_MAPPINGS = 5;

const MAX_APPROVED_LOOP_KEY_LENGTH = 512;

const MAX_APPROVED_IDENTITY_LENGTH = 512;

type ParsedHealthItem = { identity: string } & Pick<
  ApprovedMcpHealthEvent["payload"],
  "state" | "title" | "url"
>;

interface MappingRead {
  connectionId: string;
  invocationId: string;
  /** The instant just before the read went out. Another mapping can finish much later. */
  readAt: DeliveryInstant;
  source: SourceIdentity;
  identityProvider: McpHealthMappingDefinition["identityProvider"];
  items: ParsedHealthItem[];
}

/** Current owner reviews whose descriptor hash still matches. The broker re-checks at call time. */
async function listCurrentMappings(userId: string): Promise<readonly CurrentMcpHealthMapping[]> {
  const descriptorHashExpr = sql<
    string | null
  >`${mcpCatalogRevisions.descriptorHashes} ->> ${mcpHealthMapping.remoteName}`;

  const readOnlyExpr = sql<boolean>`coalesce(
    ${mcpCatalogRevisions.readOnlyHints} -> ${mcpHealthMapping.remoteName} = 'true'::jsonb,
    false
  )`;

  const rows = await db()
    .select({
      connectionId: mcpHealthMapping.connectionId,
      remoteName: mcpHealthMapping.remoteName,
      descriptorHash: mcpHealthMapping.descriptorHash,
      mappingRevision: mcpHealthMapping.mappingRevision,
      catalogRevision: mcpCatalogRevisions.revisionHash,
      definition: mcpHealthMapping.definition,
      serverId: mcpServers.id,
      endpointUrl: mcpServers.endpointUrl,
    })
    .from(mcpHealthMapping)
    .innerJoin(
      mcpConnections,
      and(
        eq(mcpConnections.id, mcpHealthMapping.connectionId),
        eq(mcpConnections.userId, userId),
        eq(mcpConnections.status, "ready"),
      ),
    )
    .innerJoin(mcpServers, eq(mcpServers.id, mcpConnections.serverId))
    .innerJoin(
      mcpCatalogRevisions,
      eq(mcpCatalogRevisions.id, mcpConnections.currentCatalogRevisionId),
    )
    .where(
      and(
        eq(mcpHealthMapping.userId, userId),
        eq(mcpHealthMapping.descriptorHash, descriptorHashExpr),
        readOnlyExpr,
      ),
    )
    .orderBy(desc(mcpHealthMapping.updatedAt), desc(mcpHealthMapping.id))
    .limit(MAX_APPROVED_HEALTH_MAPPINGS);

  const mappings: CurrentMcpHealthMapping[] = [];

  for (const { serverId, endpointUrl, ...row } of rows) {
    const parsed = mcpHealthMappingDefinitionSchema.safeParse(row.definition);
    const source = mcpServerSource({ id: serverId, endpointUrl });

    if (!parsed.success) continue;

    // A gap is visible, never silent (ADR-0141 decision 10). Without a source, no fact can fold.
    if (!source) {
      logger.warn({ serverId }, "[mcp.health] server has no source; its mapping is skipped");
      continue;
    }

    mappings.push({ ...row, definition: parsed.data, source });
  }

  return mappings;
}

async function foldAndRead(
  input: {
    userId: string;
    source: SourceIdentity;
    account: SourceAccount;
    evidence: FactEvidence;
    readAt: DeliveryInstant;
  } & ApprovedMcpHealthEvent["payload"],
): Promise<ObjectState | null> {
  const { userId, source, account, evidence, readAt, ...payload } = input;

  await objectStateStore.applyEvent({
    userId,
    event: { provider: "mcp", eventType: MCP_APPROVED_HEALTH_EVENT_TYPE, payload },
    source,
    account,
    evidence,
    deliveredAt: readAt,
  });

  return objectStateStore.getByIdentity(userId, {
    provider: "mcp",
    kind: MCP_APPROVED_HEALTH_KIND,
    externalId: input.externalId,
  });
}

const UNGOVERNED_DEPENDENCIES: ApprovedMcpHealthDependencies = {
  async callApprovedHealthRead() {
    return null;
  },
};

function pathKeys(path: string): string[] {
  return path.length === 0 ? [] : path.split(".");
}

function optionalParse<S extends z.ZodType>(value: unknown, schema: S): z.output<S> | null {
  const parsed = schema.safeParse(value);

  return parsed.success ? parsed.data : null;
}

/** Exact byte match: no trim. */
function getBoundedString(
  value: unknown,
  path: readonly string[],
  maxLength: number,
): string | null {
  const result = getStringPath(value, ...path);

  if (result === undefined) return null;

  return result.length > 0 && result.length <= maxLength ? result : null;
}

function parseItems(
  payload: unknown,
  definition: McpHealthMappingDefinition,
): ParsedHealthItem[] | null {
  const rawItems = getPath(payload, ...pathKeys(definition.itemsPath));

  if (!Array.isArray(rawItems) || rawItems.length > MCP_HEALTH_MAPPING_RESULT_ITEM_MAX) return null;

  const identityPath = pathKeys(definition.fields.identity);
  const statePath = pathKeys(definition.fields.state);
  const titlePath = pathKeys(definition.fields.title);
  const urlPath = pathKeys(definition.fields.url);

  const stateByToken = new Map(
    definition.stateMappings.map((mapping) => [mapping.token, mapping.state]),
  );

  const parsed: ParsedHealthItem[] = [];

  for (const rawItem of rawItems) {
    // Exact byte match: do not trim.
    const identity = getBoundedString(rawItem, identityPath, MAX_APPROVED_IDENTITY_LENGTH);

    const token = getBoundedString(rawItem, statePath, MCP_HEALTH_MAPPING_TOKEN_MAX);

    const state = token === null ? undefined : stateByToken.get(token);

    if (!identity || !state) continue;

    const title = definition.fields.title
      ? optionalParse(getPath(rawItem, ...titlePath), mcpHealthObjectTitleSchema)
      : null;

    const url = definition.fields.url
      ? optionalParse(getPath(rawItem, ...urlPath), mcpHealthObjectUrlSchema)
      : null;

    parsed.push({ identity, state, title, url });
  }

  return parsed;
}

async function readMapping(
  userId: string,
  mapping: CurrentMcpHealthMapping,
  dependencies: ApprovedMcpHealthDependencies,
): Promise<MappingRead | null> {
  const readAt = deliveryInstantNow();

  const read = await dependencies.callApprovedHealthRead({
    userId,
    connectionId: mapping.connectionId,
    remoteName: mapping.remoteName,
    catalogRevision: mapping.catalogRevision,
    descriptorHash: mapping.descriptorHash,
    mappingRevision: mapping.mappingRevision,
  });

  if (!read || read.envelope.outcome !== "completed") return null;

  const payload = parseMcpToolResult(read.envelope.result, jsonValueSchema);

  if (payload === null) return null;

  const items = parseItems(payload, mapping.definition);

  return items
    ? {
        connectionId: mapping.connectionId,
        invocationId: read.invocationId,
        readAt,
        source: mapping.source,
        identityProvider: mapping.definition.identityProvider,
        items,
      }
    : null;
}

/**
 * Exact match within the mapping's provider.
 * Built-in providers keep their own readers; the mapping schema refuses them.
 */
function exactIdentityMatch(
  loopRef: LoopEntityRef,
  outputIdentity: string,
  identityProvider: McpHealthMappingDefinition["identityProvider"],
): boolean {
  return loopRef.provider === identityProvider && outputIdentity === loopRef.key;
}

function loopReference(loop: ApprovedMcpHealthLoop): LoopEntityRef | null {
  const reference = deriveLoopEntityRef(loop.subject, { sender: loop.from });

  return reference && reference.key.length <= MAX_APPROVED_LOOP_KEY_LENGTH ? reference : null;
}

function uniqueMatch(args: {
  reads: readonly MappingRead[];
  loopRef: LoopEntityRef;
}): { read: MappingRead; item: ParsedHealthItem } | "ambiguous" | null {
  const byConnection = new Map<string, { read: MappingRead; item: ParsedHealthItem }>();

  for (const read of args.reads) {
    for (const item of read.items) {
      if (!exactIdentityMatch(args.loopRef, item.identity, read.identityProvider)) continue;

      const previous = byConnection.get(read.connectionId);

      if (previous && previous.item.state !== item.state) return "ambiguous";

      if (!previous) byConnection.set(read.connectionId, { read, item });
    }
  }

  if (byConnection.size > 1) return "ambiguous";

  const [match] = byConnection.values();

  return match ?? null;
}

async function verifyLoop(args: {
  userId: string;
  loop: ApprovedMcpHealthLoop;
  reads: readonly MappingRead[];
  availableMappings: number;
  attemptedMappings: number;
}): Promise<ApprovedMcpHealthLoopResult> {
  const loopRef = loopReference(args.loop);

  if (!loopRef) {
    return {
      documentId: args.loop.documentId,
      candidate: null,
      state: null,
      detail: "The notification has no deterministic work-object key; loop can't be checked.",
    };
  }

  const match = uniqueMatch({ reads: args.reads, loopRef });

  if (match === "ambiguous") {
    return {
      documentId: args.loop.documentId,
      candidate: null,
      state: null,
      detail: "Approved MCP health reads disagreed about this loop; it can't be checked.",
    };
  }

  if (!match) {
    return {
      documentId: args.loop.documentId,
      candidate: null,
      state: null,
      detail:
        args.availableMappings === 0
          ? "No current owner-approved MCP health mapping is available; loop can't be checked."
          : args.attemptedMappings === 0
            ? "The approved MCP health read failed or returned an unusable shape; loop can't be checked."
            : "Approved MCP health output did not match this loop; it can't be checked.",
    };
  }

  const externalId = approvedMcpHealthExternalId({
    connectionId: match.read.connectionId,
    loopKey: loopRef.key,
  });

  if (!externalId) {
    return {
      documentId: args.loop.documentId,
      candidate: null,
      state: null,
      detail: "The approved MCP health identity is invalid; loop can't be checked.",
    };
  }

  let state: ObjectState | null;

  try {
    state = await foldAndRead({
      userId: args.userId,
      source: match.read.source,
      account: { kind: "mcp_connection", connectionId: match.read.connectionId },
      evidence: { kind: "mcp_invocation", invocationId: match.read.invocationId },
      readAt: match.read.readAt,
      externalId,
      state: match.item.state,
      title: match.item.title,
      url: match.item.url,
    });
  } catch (error) {
    logger.warn(
      { err: error },
      `[mcp.health] object-state fold failed connection=${match.read.connectionId}`,
    );
    state = null;
  }

  if (!state) {
    return {
      documentId: args.loop.documentId,
      candidate: null,
      state: null,
      detail: "The approved MCP health read could not be stored; loop stays unverified.",
    };
  }

  return {
    documentId: args.loop.documentId,
    candidate: {
      vocabulary: "mcp",
      keyKind: MCP_APPROVED_HEALTH_KEY_KIND,
      keyValue: externalId,
      match: "exact",
      reading: "about",
    },
    state,
    detail: `Approved MCP health read reports this loop as ${state.nativeState ?? state.stateCategory}.`,
  };
}

/** Never throws. A fault makes only its own mapping or loop can't-check. */
export async function verifyApprovedMcpHealth(
  args: {
    userId: string;
    loops: readonly ApprovedMcpHealthLoop[];
  },
  dependencies: ApprovedMcpHealthDependencies = UNGOVERNED_DEPENDENCIES,
): Promise<ApprovedMcpHealthLoopResult[]> {
  if (args.loops.length === 0) return [];

  let mappings: readonly CurrentMcpHealthMapping[];

  try {
    mappings = await listCurrentMappings(args.userId);
  } catch (error) {
    logger.warn({ err: error }, "[mcp.health] mapping read failed");
    mappings = [];
  }

  const reads = await Promise.all(
    mappings.map(async (mapping) => {
      try {
        return await readMapping(args.userId, mapping, dependencies);
      } catch (error) {
        logger.warn(
          { err: error },
          `[mcp.health] mapped read failed connection=${mapping.connectionId}`,
        );

        return null;
      }
    }),
  );

  const successfulReads = reads.flatMap((read) => read ?? []);

  return Promise.all(
    args.loops.map((loop) =>
      verifyLoop({
        userId: args.userId,
        loop,
        reads: successfulReads,
        availableMappings: mappings.length,
        attemptedMappings: successfulReads.length,
      }),
    ),
  );
}
