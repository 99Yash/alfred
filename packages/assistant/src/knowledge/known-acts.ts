import {
  assertNever,
  effectOutcomeSchema,
  integrationDisplayName,
  LOADABLE_INTEGRATION_SLUGS,
  parseConnectionActService,
  WRITE_RISK_TIERS,
  type ConnectionActKind,
  type ConnectionActOutcome,
  type ConnectionActService,
} from "@alfred/contracts";
import { db } from "@alfred/db";
import {
  actionStagings,
  connectionActs,
  mcpConnections,
  mcpInvocation,
  mcpServers,
  type ActionStaging,
} from "@alfred/db/schemas";
import { and, desc, eq, gte, inArray, isNotNull, lte, or, sql } from "drizzle-orm";
import type { ActivityWindow } from "@alfred/assistant/connections";
import { mcpServerSource } from "@alfred/assistant/connections/mcp";

/**
 * The one reader of the known acts (docs/theory/triage.md, "Known acts"): what the user did on a
 * connection in Alfred, and what Alfred wrote to another service. It uses no model and no provider
 * call. No act in the result means "not known", never "another person did it".
 */

/**
 * How long before a mail its act can start. Each sign-in ends in 10 minutes, and 99% of the mails
 * in production arrive within 28 minutes of their own date (2027-01-01, 60 days). The two notices
 * with a stored connect are dated 0 and 3 seconds before it.
 */
const KNOWN_ACT_LEAD_MS = 60 * 60 * 1000;

/** How long after the date of a mail its act can start: the clock of the sender is not ours. */
const KNOWN_ACT_LAG_MS = 5 * 60 * 1000;

/** The busiest day in production had 42 external calls, reads included (2027-01-01). */
const KNOWN_ACTS_MAX = 50;

/** `unknown`: the call can have reached the provider, and nothing confirmed the result. */
type KnownActOutcome = ConnectionActOutcome | "unknown";

export type KnownAct = {
  readonly service: ConnectionActService;
  /** The name for a reader: the product name, or the host of a server that the user added. */
  readonly serviceName: string;
  /** Null when the record names no account, for example while a sign-in is open. */
  readonly accountLabel: string | null;
  readonly startedAt: Date;
  /** Null while the act is open. A sign-in that the user left stays open. */
  readonly endedAt: Date | null;
  readonly outcome: KnownActOutcome | null;
} & (
  | { readonly actor: "user"; readonly act: ConnectionActKind }
  /** `tool` is the name that the provider gives it for an MCP call, else the Alfred tool. */
  | { readonly actor: "alfred"; readonly act: "write"; readonly tool: string }
);

export interface KnownActsRead {
  /** Oldest first. */
  readonly acts: readonly KnownAct[];
  /** True when more acts match than `KNOWN_ACTS_MAX`. The oldest are then not in `acts`. */
  readonly capped: boolean;
}

/** The known acts that can explain a mail that is dated in `window`. */
export async function readKnownActs(args: {
  userId: string;
  window: ActivityWindow;
}): Promise<KnownActsRead> {
  const span = {
    userId: args.userId,
    from: new Date(args.window.start.getTime() - KNOWN_ACT_LEAD_MS),
    to: new Date(args.window.end.getTime() + KNOWN_ACT_LAG_MS),
  };

  const [connections, writes] = await Promise.all([readConnectionActs(span), readWrites(span)]);

  const newest = [...connections, ...writes].toSorted(
    (a, b) => b.startedAt.getTime() - a.startedAt.getTime(),
  );

  return {
    acts: newest.slice(0, KNOWN_ACTS_MAX).toReversed(),
    capped: newest.length > KNOWN_ACTS_MAX,
  };
}

interface Span {
  readonly userId: string;
  readonly from: Date;
  readonly to: Date;
}

async function readConnectionActs(span: Span): Promise<KnownAct[]> {
  const rows = await db()
    .select({ act: connectionActs, endpointUrl: mcpServers.endpointUrl })
    .from(connectionActs)
    .leftJoin(mcpServers, eq(mcpServers.id, connectionActs.mcpServerId))
    .where(
      and(
        eq(connectionActs.userId, span.userId),
        lte(connectionActs.startedAt, span.to),
        // An open act has no end, so its start alone puts it in the span.
        or(gte(connectionActs.startedAt, span.from), gte(connectionActs.endedAt, span.from)),
      ),
    )
    .orderBy(desc(connectionActs.startedAt), desc(connectionActs.id))
    .limit(KNOWN_ACTS_MAX + 1);

  return rows.map(({ act, endpointUrl }) => {
    const service = parseConnectionActService(act);

    return {
      actor: "user",
      act: act.kind,
      service,
      serviceName: serviceNameOf(service, endpointUrl),
      accountLabel: act.accountLabel,
      startedAt: act.startedAt,
      endedAt: act.endedAt,
      outcome: act.outcome,
    };
  });
}

/**
 * The writes that can have reached a provider. An MCP row names only `mcp`, so its service comes
 * from the invocation, and a call that the broker never sent is not an act.
 */
async function readWrites(span: Span): Promise<KnownAct[]> {
  // The claim is the time of the call. Only an `unsafe` tool has one. Else the user's approval, or
  // the insert of a call that needs none, comes just before the call.
  const startedAt = sql`coalesce(${actionStagings.dispatchClaimedAt}, ${actionStagings.decidedAt}, ${actionStagings.createdAt})`;

  const rows = await db()
    .select({
      toolName: actionStagings.toolName,
      integration: actionStagings.integration,
      outcome: actionStagings.outcome,
      startedAt: startedAt.mapWith(actionStagings.createdAt),
      endedAt: actionStagings.executedAt,
      remoteName: mcpInvocation.remoteName,
      connectionLabel: mcpConnections.label,
      serverId: mcpServers.id,
      endpointUrl: mcpServers.endpointUrl,
    })
    .from(actionStagings)
    .leftJoin(mcpInvocation, eq(mcpInvocation.stagingId, actionStagings.id))
    .leftJoin(mcpConnections, eq(mcpConnections.id, mcpInvocation.connectionId))
    .leftJoin(mcpServers, eq(mcpServers.id, mcpConnections.serverId))
    .where(
      and(
        eq(actionStagings.userId, span.userId),
        inArray(actionStagings.riskTier, [...WRITE_RISK_TIERS]),
        or(
          inArray(actionStagings.integration, [...LOADABLE_INTEGRATION_SLUGS]),
          isNotNull(mcpInvocation.deliveryPossibleAt),
        ),
        // A claimed call can have reached the provider, whatever the user decided later.
        or(
          inArray(actionStagings.outcome, [
            "dispatching",
            "succeeded",
            "failed",
            "unknown",
            "superseded",
            "compensated",
          ]),
          isNotNull(actionStagings.dispatchClaimedAt),
        ),
        lte(startedAt, span.to),
        or(gte(startedAt, span.from), gte(actionStagings.executedAt, span.from)),
      ),
    )
    .orderBy(desc(startedAt), desc(actionStagings.id))
    .limit(KNOWN_ACTS_MAX + 1);

  return rows.flatMap((row): KnownAct[] => {
    const service = writeServiceOf(row);

    if (!service) return [];

    return [
      {
        actor: "alfred",
        act: "write",
        tool: row.remoteName ?? row.toolName,
        service,
        serviceName: serviceNameOf(service, row.endpointUrl),
        accountLabel: row.connectionLabel,
        startedAt: row.startedAt,
        endedAt: row.endedAt,
        outcome: writeOutcomeOf(row.outcome),
      },
    ];
  });
}

function writeServiceOf(row: {
  integration: ActionStaging["integration"];
  serverId: string | null;
  endpointUrl: string | null;
}): ConnectionActService | null {
  if (row.serverId !== null && row.endpointUrl !== null) {
    return mcpServerSource({ id: row.serverId, endpointUrl: row.endpointUrl });
  }

  return parseConnectionActService({ service: row.integration, mcpServerId: null });
}

function writeOutcomeOf(stored: string): KnownActOutcome | null {
  // `outcome` is `text` with only a `$type` assertion. A bad value never reads as success.
  const outcome = effectOutcomeSchema.safeParse(stored).data ?? "unknown";

  switch (outcome) {
    case "dispatching":
      return null;
    case "succeeded":
      return "done";
    case "failed":
      return "failed";
    case "unknown":
    case "superseded":
    case "compensated":
    // These three are here only with a claim: an earlier attempt can have reached the provider.
    case "planned":
    case "awaiting_approval":
    case "refused":
      return "unknown";
    default:
      return assertNever(outcome, "effect outcome");
  }
}

function serviceNameOf(service: ConnectionActService, endpointUrl: string | null): string {
  switch (service.kind) {
    case "google_account":
      return "Google";
    case "integration":
      return integrationDisplayName(service.slug);
    case "custom_mcp":
      return endpointUrl === null ? "MCP server" : new URL(endpointUrl).host;
    default:
      return assertNever(service, "act service");
  }
}
