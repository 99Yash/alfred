import {
  connectionActServiceColumns,
  credentialActService,
  sourceAccountColumns,
  type ConnectionActKind,
  type ConnectionActService,
  type CredentialProvider,
  type SourceAccount,
} from "@alfred/contracts";
import { db, type DbTransaction } from "@alfred/db";
import {
  connectionActs,
  type ConnectionAct,
  type McpConnection,
  type McpServer,
} from "@alfred/db/schemas";
import { deleteIntegrationCredential } from "@alfred/integrations/shared";
import { logger } from "@alfred/logging";
import { and, eq, isNull } from "drizzle-orm";
import { mcpServerSource } from "./mcp/built-ins";

/**
 * The one writer of `connection_acts` (#2061). Call it only where the user acts: a route that the
 * user opens, or the callback of a sign-in that such a route started. A token refresh, a recovery
 * pass, and a background call that finds a dead grant are not acts of the user.
 */

interface ActAccount {
  readonly account: SourceAccount;
  readonly accountLabel: string | null;
}

/**
 * How a sign-in ended. A sign-in that is not `done` names the account when Alfred knows it: the
 * provider can have made that grant. `continues`: the browser goes on to one more screen of the
 * same act.
 */
type ConnectionActEnd =
  | ({ readonly outcome: "done" } & ActAccount)
  | ({ readonly outcome: "refused" | "failed" } & Partial<ActAccount>)
  | { readonly outcome: "continues" };

/** Open a connect before the browser leaves for the provider, and give its id. */
export async function openConnect(input: {
  readonly userId: string;
  readonly service: ConnectionActService;
}): Promise<ConnectionAct["id"]> {
  const [row] = await db()
    .insert(connectionActs)
    .values({
      userId: input.userId,
      kind: "connect",
      ...connectionActServiceColumns(input.service),
      startedAt: new Date(),
    })
    .returning({ id: connectionActs.id });

  if (!row) throw new Error("[connection-acts] the insert returned no row");

  return row.id;
}

/**
 * Record an act that starts and ends in one request: a disconnect, or a connect with no consent
 * screen. Pass `startedAt` when Alfred called the provider first. `"own"` writes outside a
 * transaction of the caller.
 */
export async function recordConnectionAct(
  input: {
    readonly userId: string;
    readonly kind: ConnectionActKind;
    readonly service: ConnectionActService;
    readonly startedAt?: Date;
  } & ActAccount,
  exec: DbTransaction | "own",
): Promise<void> {
  const now = new Date();

  await (exec === "own" ? db() : exec).insert(connectionActs).values({
    userId: input.userId,
    kind: input.kind,
    ...connectionActServiceColumns(input.service),
    ...sourceAccountColumns(input.account),
    accountLabel: input.accountLabel,
    startedAt: input.startedAt ?? now,
    endedAt: now,
    outcome: "done",
  });
}

/** {@link recordConnectionAct} for an MCP connection. A server with no source writes no act. */
export async function recordMcpConnectionAct(
  input: {
    readonly kind: ConnectionActKind;
    readonly connection: Pick<McpConnection, "id" | "userId" | "serverId" | "label"> & {
      readonly server: Pick<McpServer, "endpointUrl">;
    };
    readonly startedAt?: Date;
  },
  exec: DbTransaction | "own",
): Promise<void> {
  const { connection, ...act } = input;

  const service = mcpServerSource({
    id: connection.serverId,
    endpointUrl: connection.server.endpointUrl,
  });

  if (!service) return;

  await recordConnectionAct(
    {
      ...act,
      userId: connection.userId,
      service,
      account: { kind: "mcp_connection", connectionId: connection.id },
      accountLabel: connection.label,
    },
    exec,
  );
}

/**
 * The user's disconnect of a stored credential. The delete and the act commit together, because a
 * retry finds no credential and could not record the act. `null` when nothing matched.
 */
export async function disconnectIntegrationCredential(input: {
  readonly userId: string;
  readonly provider: CredentialProvider;
  readonly id: string;
}): Promise<{ id: string } | null> {
  return db().transaction(async (tx) => {
    const deleted = await deleteIntegrationCredential(input, tx);

    if (!deleted) return null;

    await recordConnectionAct(
      {
        userId: input.userId,
        kind: "disconnect",
        service: credentialActService(input.provider),
        account: { kind: "credential", accountId: deleted.accountId },
        accountLabel: deleted.accountLabel,
      },
      tx,
    );

    return { id: deleted.id };
  });
}

/**
 * Run the callback of a sign-in and close its act with the end that `work` gives. When `work`
 * throws, the act is `failed`. `id` is absent only for a state that an older server signed.
 */
export async function settleConnect<T>(
  act: { readonly id: ConnectionAct["id"] | undefined; readonly userId: string },
  work: () => Promise<{ readonly end: ConnectionActEnd; readonly value: T }>,
): Promise<T> {
  let end: ConnectionActEnd = { outcome: "failed" };

  try {
    const result = await work();
    end = result.end;

    return result.value;
  } finally {
    await closeConnect(act, end);
  }
}

/** Never throws: an act that stays open still tells that the user started it. */
async function closeConnect(
  act: { readonly id: ConnectionAct["id"] | undefined; readonly userId: string },
  end: ConnectionActEnd,
): Promise<void> {
  if (act.id === undefined || end.outcome === "continues") return;

  try {
    await db()
      .update(connectionActs)
      .set({
        endedAt: new Date(),
        outcome: end.outcome,
        ...(end.account
          ? { ...sourceAccountColumns(end.account), accountLabel: end.accountLabel ?? null }
          : {}),
      })
      .where(
        and(
          eq(connectionActs.id, act.id),
          eq(connectionActs.userId, act.userId),
          isNull(connectionActs.endedAt),
        ),
      );
  } catch (err) {
    logger.error({ err, connectionActId: act.id }, "[connection-acts] could not close an act");
  }
}
