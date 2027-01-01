import {
  CONNECTION_ACT_KINDS,
  CONNECTION_ACT_OUTCOMES,
  STORED_CONNECTION_ACT_SERVICES,
  type ConnectionActKind,
  type ConnectionActOutcome,
  type McpServerId,
  type StoredConnectionActService,
} from "@alfred/contracts";
import { sql } from "drizzle-orm";
import { check, foreignKey, index, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { createId, inList } from "../helpers";
import { user } from "./auth";
import { mcpServers } from "./mcp";

/**
 * One row for each act that the user does on a connection in Alfred (#2061): a connect or a
 * disconnect. The user is the actor and the authority is `user_direct` (ADR-0115), so no column
 * states them. One act is one row, also when it writes several credentials: a GitHub connect
 * stores a credential and an MCP grant.
 *
 * The row opens when the act starts, because the provider can send its notice before Alfred
 * stores the grant. It closes one time. A sign-in that the user left stays open. A trigger
 * refuses each other change, and a delete that is not the cascade from `user`.
 */
export const connectionActs = pgTable(
  "connection_acts",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => createId("cact")),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    kind: text("kind").notNull().$type<ConnectionActKind>(),
    /** Write it and `mcp_server_id` with `connectionActServiceColumns`. */
    service: text("service").notNull().$type<StoredConnectionActService>(),
    mcpServerId: text("mcp_server_id").$type<McpServerId>(),
    /**
     * Write it and `mcp_connection_id` with `sourceAccountColumns`. Both are null while a sign-in
     * is open, and after one that ended before Alfred knew the account. No FK: the row outlives
     * the connection.
     */
    accountId: text("account_id"),
    mcpConnectionId: text("mcp_connection_id"),
    /** The name of the account as the provider gives it, for example an email address. */
    accountLabel: text("account_label"),
    /** The app clock gives both times. A disconnect starts and ends at the same time. */
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    outcome: text("outcome").$type<ConnectionActOutcome>(),
  },
  (t) => [
    index("connection_acts_user_started_idx").on(t.userId, t.startedAt),
    // The FK check on a server delete reads this index, not the whole table.
    index("connection_acts_mcp_server_idx")
      .on(t.mcpServerId, t.userId)
      .where(sql`${t.mcpServerId} IS NOT NULL`),
    // The server has the same owner as the row.
    foreignKey({
      columns: [t.mcpServerId, t.userId],
      foreignColumns: [mcpServers.id, mcpServers.userId],
      name: "connection_acts_mcp_server_owner_fk",
    }),
    check("connection_acts_kind_valid", sql`${t.kind} IN (${inList(CONNECTION_ACT_KINDS)})`),
    check(
      "connection_acts_service_valid",
      sql`${t.service} IN (${inList(STORED_CONNECTION_ACT_SERVICES)})`,
    ),
    check(
      "connection_acts_service_server",
      sql`(${t.service} = 'custom_mcp') = (${t.mcpServerId} IS NOT NULL)`,
    ),
    check(
      "connection_acts_account_one",
      sql`num_nonnulls(${t.accountId}, ${t.mcpConnectionId}) <= 1`,
    ),
    check(
      "connection_acts_outcome_valid",
      sql`(${t.outcome} IS NULL) OR (${t.outcome} IN (${inList(CONNECTION_ACT_OUTCOMES)}))`,
    ),
    check("connection_acts_end_pair", sql`(${t.endedAt} IS NULL) = (${t.outcome} IS NULL)`),
  ],
);

export type ConnectionAct = typeof connectionActs.$inferSelect;
