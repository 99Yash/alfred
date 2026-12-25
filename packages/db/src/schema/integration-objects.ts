import {
  getObjectDef,
  OBJECT_VOCABULARIES,
  STORED_SOURCES,
  type McpServerId,
  type StoredSource,
} from "@alfred/contracts";
import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { createId, inList, lifecycle_dates } from "../helpers";
import { user } from "./auth";
import { mcpServers } from "./mcp";
import { observations } from "./user-model";

/**
 * State of external work objects, such as GitHub PRs and deploys (ADR-0062).
 * Only the reducer writes state, through `objectStateStore.applyEvents`, from a
 * provider fact (a webhook, a verified pull, or a loop read). An LLM may propose a key but never
 * asserts state, so a made-up key cannot fake a merge (ADR-0048).
 * A briefing reads a short window, so it needs this stored state to see a close.
 */

// ---------------------------------------------------------------------------
// integration_objects
// ---------------------------------------------------------------------------

/**
 * The registry declares which verified ids survive a change of URL or scope. The partial
 * index and the insert must use the same predicate. Only registry constants enter this SQL.
 */
export const stableObjectIdPredicate = sql.join(
  OBJECT_VOCABULARIES.flatMap((vocabulary) => {
    const kinds = Object.entries(getObjectDef(vocabulary).kinds)
      .filter(([, def]) => def.stableExternalId)
      .map(([kind]) => kind);

    return kinds.length
      ? [sql`("provider" in (${inList([vocabulary])}) and "kind" in (${inList(kinds)}))`]
      : [];
  }),
  sql` or `,
);

/** One row per external object. Bitemporal like `user_facts`, but not written by `proposeFact`. */
export const integrationObjects = pgTable(
  "integration_objects",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => createId("iobj")),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /**
     * The vocabulary of the kind (ADR-0062). Keep it while stored references name a provider.
     * The source and thing key constraints use it to identify MCP health rows.
     */
    provider: text("provider").notNull(),
    /**
     * The thing key (ADR-0122 decision 3c): the registrable domain and the key that `thingKey` of
     * `@alfred/contracts/thing-key` builds. Write both with `thingKeyColumns`, and read both with
     * `parseStoredThingKey`. A row is keyed by `(user_id, domain, key)`.
     *
     * Only an MCP health row has no key (ADR-0141 decision 11).
     */
    domain: text("domain"),
    key: text("key"),
    /**
     * The source of the last fact that won the recency guard (ADR-0118 decision 2, ADR-0141
     * decision 2). The store writes it with `state_delivered_at`, also when the state does not
     * change. A known MCP server is its registry slug. Write it with `sourceIdentityColumns`.
     *
     * Only an `mcp` row that no fold has touched since #1996 has `NULL` (ADR-0141 decision 11). The
     * CHECK `integration_objects_source_present` holds this.
     */
    source: text("source").$type<StoredSource>(),
    /**
     * The `mcp_servers.id` of a `custom_mcp` source. A CHECK forbids it for any other source. The
     * FK has no delete rule, so a server delete never deletes these rows: the stored facts stay
     * (ADR-0141 decision 9). Thus the delete of a server that has rows fails. A user delete
     * cascades to the server and to the rows in one statement, so it does not fail.
     */
    mcpServerId: text("mcp_server_id").$type<McpServerId>(),
    /**
     * The account that gave the receipt of the last fact that won the recency guard (ADR-0118
     * decision 2, ADR-0141 decision 1): `integration_credentials.account_id` for a credential.
     * Write it and `mcp_connection_id` with `sourceAccountColumns`. A CHECK allows at most one.
     *
     * A webhook fact takes this value from the document of its receipt (`documents.account_id`).
     * Thus a Disconnect that deletes the credential does not change it.
     *
     * Both stay `NULL` on a row that no fold has touched since this column came. Folds by the old
     * server during the predeploy also leave both `NULL`. No stored column tells which account
     * wrote an older row. A row from the GitHub webhook and a row from the GitHub MCP read both
     * have the source `github`.
     */
    accountId: text("account_id"),
    /**
     * The `mcp_connections.id` that read the fact. This is a row id, not a provider account. A
     * remove deletes it, and a reconnect makes a new id. Thus one MCP account can show as two
     * values over time. No FK: the stored facts stay after a remove (ADR-0141 decision 9).
     */
    mcpConnectionId: text("mcp_connection_id"),
    /** Scoped by provider, so Railway and Vercel share the deployment kind names. */
    kind: text("kind").notNull(),
    externalId: text("external_id").notNull(),
    /** Provider-neutral state that generic readers use. */
    stateCategory: text("state_category").notNull(),
    nativeState: text("native_state"),
    title: text("title"),
    url: text("url"),
    repo: text("repo"),
    attributes: jsonb("attributes")
      .notNull()
      .default(sql`'{}'::jsonb`),
    /** Guards transitions, so a late or repeated webhook cannot move state back. */
    stateDeliveredAt: timestamp("state_delivered_at", { withTimezone: true }),
    /**
     * Provider time of the held state. CI target rows order by this, then `state_delivered_at`.
     * Null when the source gives no time for the state, for example a deployment. A deploy target
     * orders its attempts by `attributes.attempt_created`. A deployment row that no read has
     * changed since then can still hold a creation time here.
     */
    providerEventAt: timestamp("provider_event_at", { withTimezone: true }),
    /**
     * The `fact` row that set the current state (ADR-0141 decision 1). A new read of the same state
     * is a new fact, so this moves with `state_delivered_at`.
     *
     * Do not trust it alone: `NULL` or a fact that does not match the row means that an older server
     * wrote the row. The next fold of the thing, or the fact replay script with `--commit`, writes a
     * `migrated` fact for that state.
     */
    stateFactId: text("state_fact_id").references(() => observations.id, { onDelete: "set null" }),
    validFrom: timestamp("valid_from", { withTimezone: true }).defaultNow().notNull(),
    validUntil: timestamp("valid_until", { withTimezone: true }),
    supersedesId: text("supersedes_id"),
    ...lifecycle_dates,
  },
  (t) => [
    // A stored reference can match several things, for example two projects of one repository.
    index("integration_objects_kind_external_idx").on(t.userId, t.kind, t.externalId),
    // Includes MCP health, which has no thing key. A target reference is never a stable id.
    uniqueIndex("integration_objects_stable_id_idx")
      .on(t.userId, t.provider, t.kind, t.externalId)
      .where(stableObjectIdPredicate),
    uniqueIndex("integration_objects_thing_idx").on(t.userId, t.domain, t.key),
    index("integration_objects_state_idx").on(t.userId, t.stateCategory),
    // The FK check on a server delete reads this index, not the whole table.
    index("integration_objects_mcp_server_idx")
      .on(t.mcpServerId, t.userId)
      .where(sql`${t.mcpServerId} IS NOT NULL`),
    // The FK action on an observation delete reads this index, not the whole table.
    index("integration_objects_state_fact_idx").on(t.stateFactId),
    // The server has the same owner as the row.
    foreignKey({
      columns: [t.mcpServerId, t.userId],
      foreignColumns: [mcpServers.id, mcpServers.userId],
      name: "integration_objects_mcp_server_owner_fk",
    }),
    check("integration_objects_source_valid", sql`${t.source} IN (${inList(STORED_SOURCES)})`),
    check(
      "integration_objects_source_server",
      sql`(${t.source} IS NOT DISTINCT FROM 'custom_mcp') = (${t.mcpServerId} IS NOT NULL)`,
    ),
    // Each fold writes a source. Only an `mcp` row from before #1996 has none (ADR-0141 decision 11).
    check(
      "integration_objects_source_present",
      sql`${t.provider} = 'mcp' OR ${t.source} IS NOT NULL`,
    ),
    // A thing key has both parts, or neither.
    check("integration_objects_thing_key_pair", sql`(${t.domain} IS NULL) = (${t.key} IS NULL)`),
    check(
      "integration_objects_thing_key_required",
      sql`(${t.provider} = 'mcp' AND ${t.kind} = 'connection_health' AND ${t.key} IS NULL) OR (${t.provider} <> 'mcp' AND ${t.key} IS NOT NULL)`,
    ),
    // One account per fact: a credential account or an MCP connection, not both. Both can be NULL.
    check(
      "integration_objects_account_one",
      sql`num_nonnulls(${t.accountId}, ${t.mcpConnectionId}) <= 1`,
    ),
    // A custom server has no credential, so a `custom_mcp` row has no `account_id`.
    check(
      "integration_objects_account_custom_mcp",
      sql`${t.source} IS DISTINCT FROM 'custom_mcp' OR ${t.accountId} IS NULL`,
    ),
  ],
);

// ---------------------------------------------------------------------------
// integration_object_keys
// ---------------------------------------------------------------------------

/** Other keys that resolve to an object, such as a `head_sha` or PR URL from mail. */
export const integrationObjectKeys = pgTable(
  "integration_object_keys",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => createId("iobjk")),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    objectId: text("object_id")
      .notNull()
      .references(() => integrationObjects.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    keyKind: text("key_kind").notNull(),
    keyValue: text("key_value").notNull(),
    ...lifecycle_dates,
  },
  (t) => [
    uniqueIndex("integration_object_keys_unique_idx").on(
      t.userId,
      t.provider,
      t.keyKind,
      t.keyValue,
    ),
    index("integration_object_keys_object_idx").on(t.objectId),
  ],
);

// ---------------------------------------------------------------------------
// integration_object_pulls
// ---------------------------------------------------------------------------

/**
 * When the verified pull last chose an object (#1351). Not a column on the object, because a stamp
 * there would move `updated_at`, and every `list` caller orders by it.
 */
export const integrationObjectPulls = pgTable(
  "integration_object_pulls",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => createId("iobjp")),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    objectId: text("object_id")
      .notNull()
      .references(() => integrationObjects.id, { onDelete: "cascade" }),
    pulledAt: timestamp("pulled_at", { withTimezone: true }).notNull(),
    /**
     * Reads in a row that succeeded and found no readable attempt for the object. A fault does not
     * count, a read that proves a state clears it, and a push since the last pick restarts it.
     */
    absentReads: integer("absent_reads").notNull().default(0),
    ...lifecycle_dates,
  },
  (t) => [uniqueIndex("integration_object_pulls_object_idx").on(t.objectId)],
);

// ---------------------------------------------------------------------------
// loop_verification_runs
// ---------------------------------------------------------------------------

/**
 * One row for each `verifyLoops` run that committed (ADR-0120 decision 7). The same transaction
 * folds the facts of the run, so a row exists only when every fact of the run is stored. The next
 * run starts its window at the newest `ran_at`, or at its `oldest_unverified_mail_at` when that is
 * older (decision 4). A run inserts its row one time and never updates it.
 */
export const loopVerificationRuns = pgTable(
  "loop_verification_runs",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => createId("lvr")),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    ranAt: timestamp("ran_at", { withTimezone: true }).notNull(),
    windowStart: timestamp("window_start", { withTimezone: true }).notNull(),
    /** Things in the verify set, live reads, and facts folded. For a reader of the run history. */
    thingCount: integer("thing_count").notNull(),
    liveReadCount: integer("live_read_count").notNull(),
    factCount: integer("fact_count").notNull(),
    /** Things that no read of the run backs: no reader, no target, over the cap, or a failed read. */
    unverifiedCount: integer("unverified_count").notNull(),
    /**
     * The oldest mail of a thing in `unverified_count`. `NULL` when no such thing has a mail. The
     * next window starts at or before it, so the thing stays in the set.
     */
    oldestUnverifiedMailAt: timestamp("oldest_unverified_mail_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index("loop_verification_runs_user_ran_idx").on(t.userId, t.ranAt)],
);

export type LoopVerificationRun = typeof loopVerificationRuns.$inferSelect;

export type NewLoopVerificationRun = typeof loopVerificationRuns.$inferInsert;

export type IntegrationObject = typeof integrationObjects.$inferSelect;

export type NewIntegrationObject = typeof integrationObjects.$inferInsert;

export type IntegrationObjectKey = typeof integrationObjectKeys.$inferSelect;

export type IntegrationObjectPull = typeof integrationObjectPulls.$inferSelect;
