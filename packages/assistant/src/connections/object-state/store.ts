import {
  assertNever,
  type ClosureSource,
  enumGuard,
  getObjectDef,
  getObjectKindDef,
  isAbsorbingState,
  isObjectVocabulary,
  OBJECT_STATE_CATEGORIES,
  type ObjectIdentity,
  objectVocabularyOf,
  type ObjectVocabulary,
  parseStoredSourceIdentity,
  type SourceAccount,
  sourceAccountColumns,
  type SourceIdentity,
  sourceIdentityColumns,
  type StateCategory,
  type JsonObject,
  toRecord,
  vocabularyHoldsDomain,
  vocabularyRows,
} from "@alfred/contracts";
import { parseStoredThingKey, type ThingKey, thingKeyColumns } from "@alfred/contracts/thing-key";
import { db, type DbTransaction } from "@alfred/db";
import {
  type IntegrationObject,
  type IntegrationObjectKey,
  integrationObjectKeys,
  integrationObjectPulls,
  integrationObjects,
} from "@alfred/db/schemas";
import { escapeLike } from "@alfred/db/helpers";
import { logger } from "@alfred/logging";
import {
  and,
  desc,
  eq,
  getTableColumns,
  gt,
  gte,
  inArray,
  isNull,
  like,
  lt,
  lte,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import {
  type DeliveryInstant,
  deliveryInstantOf,
  deliveryInstantSchema,
  deliveryInstantValue,
} from "./delivery-instant";
import type { ObjectStateEvent } from "./events";
import { reduceGithubEvent } from "./github-reducer";
import { reduceMcpEvent } from "./mcp-reducer";
import { reduceRailwayEvent } from "./railway-reducer";
import { reduceVercelEvent } from "./vercel-reducer";

/**
 * Integration object-state store (ADR-0062). Consumers use {@link ObjectStateStore}, never the
 * tables. Only the per-provider reducers write state, through `applyEvents`: a webhook receipt
 * through `applyEvent`, and a verified pull or a loop read as a typed fact.
 */

/** What a provider reducer emits for one fact: a webhook delivery or a verified read. */
export interface ObjectStateDelta {
  /**
   * The thing key (ADR-0122 decision 3c), from the source's own URL or from the id and its scope in
   * the receipt. `null` only for a vocabulary with no thing domains: an MCP health row keeps no key
   * (ADR-0141 decision 11). A reducer drops a delta whose receipt gives no key.
   */
  thing: ThingKey | null;
  kind: string;
  externalId: string;
  /** Native token that the registry's `normalize` maps to a `StateCategory`. */
  nativeState: string;
  /** Verified push or verified pull. No default, so every new producer must name its source. */
  closureSource: ClosureSource;
  /**
   * Provider-clock time. It orders the fact against a row that also has a provider time. Against a
   * row with none, or when absent, the receipt time orders it.
   */
  providerEventTime?: Date | undefined;
  title?: string | undefined;
  url?: string | undefined;
  repo?: string | undefined;
  attributes?: JsonObject | undefined;
  keys: { keyKind: string; keyValue: string }[];
}

export interface ObjectStateRef {
  objectId: string;
  /** The vocabulary of the kind, from the domain of the row's thing key. Not a source. */
  vocabulary: ObjectVocabulary;
  kind: string;
  externalId: string;
}

export interface ObjectState {
  objectId: string;
  /** The vocabulary of the kind, from the domain of the row's thing key. Not a source. */
  vocabulary: ObjectVocabulary;
  /** The thing key. `null` only on an MCP health row (ADR-0141 decision 11). */
  thing: ThingKey | null;
  /**
   * The source of the last fact that won the recency guard (ADR-0141 decision 2). `null` only on
   * an `mcp` row that no fold touched since #1996 (ADR-0141 decision 11).
   */
  source: SourceIdentity | null;
  kind: string;
  externalId: string;
  stateCategory: StateCategory;
  nativeState: string | null;
  title: string | null;
  url: string | null;
  repo: string | null;
  /** Receipt time of the last fact that the store applied, for freshness reports. */
  stateDeliveredAt: Date | null;
  /**
   * Provider-clock time of the newest applied fact for the current native state. It is `null` when
   * no fact since the last change of the native state carried a provider time. A fact with no
   * provider time that sets a new native state clears it, so it never times an older state. The
   * recency guard compares it only with the provider time of another fact.
   */
  providerEventAt: Date | null;
}

interface ApplyEventArgs {
  userId: string;
  /** Typed: a stored receipt enters through `parseReceiptEvent`, a pull builds its member. */
  event: ObjectStateEvent;
  /**
   * Receipt time for the recency guard. Not a `Date`: Postgres stores microseconds and `Date` drops
   * them. Read it with `receiptDeliveryInstant()` or `deliveryInstantOf(column)`. Only a pull,
   * which has no row, mints it with `deliveryInstantNow()`.
   */
  deliveredAt: DeliveryInstant;
  /**
   * The connection that verified the fact (ADR-0118 decision 2, ADR-0141 decision 1). The caller
   * knows it: a receipt from its inbound source, a read from the connection that read it. A
   * relayed event names the connection that relayed it, not the provider of the object.
   */
  source: SourceIdentity;
  /**
   * The account that gave the receipt (ADR-0141 decision 1): the credential of a webhook or a
   * REST read, or the MCP connection of an MCP read.
   */
  account: SourceAccount;
}

/**
 * One fact for {@link ObjectStateStore.applyEvents}: an event, its source, its account, and its
 * receipt time.
 */
type ObjectStateFact = Omit<ApplyEventArgs, "userId">;

interface ApplyEventsArgs {
  userId: string;
  facts: readonly ObjectStateFact[];
  /**
   * Runs last, inside the same transaction, after every fold. A throw rolls back every fold. The
   * loop verifier records its run here (ADR-0120 decision 7).
   */
  inTransaction?: (tx: DbTransaction) => Promise<void>;
}

interface ObjectListFilter {
  kind?: string;
  stateCategory?: StateCategory;
  limit?: number;
  /** Inclusive window on `stateDeliveredAt`, e.g. "what resolved today". */
  deliveredWithin?: { start: Date; end: Date };
}

export interface ObjectStateStore {
  applyEvent(args: ApplyEventArgs): Promise<void>;
  /**
   * Fold many facts in one transaction (ADR-0120 decision 7). Each fact goes through the same
   * guards as {@link applyEvent}. The recency guard refuses an older fact. A fact that it accepts
   * writes the row also when the state does not change, because it moves `stateDeliveredAt`
   * forward: a reader takes that as proof that the state was read again. Thus a repeated fact is
   * idempotent, but it is not a no-op. All object rows lock in one identity order, so two calls
   * cannot deadlock.
   */
  applyEvents(args: ApplyEventsArgs): Promise<void>;
  resolveByKey(
    userId: string,
    vocabulary: ObjectVocabulary,
    keyKind: string,
    keyValue: string,
  ): Promise<ObjectStateRef | null>;
  /**
   * Batched `resolveByKey`: one query per `(provider, keyKind)`, keyed by `keyValue` (#1087). Empty
   * input skips the database. The keys table is unique per value, so each value maps to one object.
   */
  resolveByKeys(
    userId: string,
    vocabulary: ObjectVocabulary,
    keyKind: string,
    keyValues: readonly string[],
  ): Promise<ReadonlyMap<string, ObjectStateRef>>;
  /**
   * Resolve by a key prefix, e.g. the 7-hex short sha in GitHub Actions mail (#1092). Only
   * registry-declared prefixable key kinds, at their minimum length. Returns `null` on no match or
   * more than one: an ambiguous prefix closes nothing.
   */
  resolveByKeyPrefix(
    userId: string,
    vocabulary: ObjectVocabulary,
    keyKind: string,
    keyPrefix: string,
  ): Promise<ObjectStateRef | null>;
  /**
   * Rows of one kind whose `attributes[attribute]` is one of `values`, with their attributes, for
   * identity containment (ADR-0109). The caller checks the whole tuple and the uniqueness. Empty
   * input skips the database. An abort stops before the next chunk.
   */
  listByIdentityValue(
    userId: string,
    vocabulary: ObjectVocabulary,
    kind: string,
    attribute: string,
    values: readonly string[],
    abortSignal?: AbortSignal,
  ): Promise<IdentityCandidateRow[]>;
  /** Current state. `at` is reserved; rows mutate in place, so this is always the live state. */
  getState(userId: string, ref: ObjectStateRef, at?: Date): Promise<ObjectState | null>;
  /** Batched `getState`, keyed by object id. Empty input skips the database. */
  getStates(
    userId: string,
    refs: readonly ObjectStateRef[],
  ): Promise<ReadonlyMap<string, ObjectState>>;
  /**
   * Current state by a stored reference `(provider, kind, externalId)`, or `null`. The reference
   * names a vocabulary, and the row matches it through the domain of its key. A todo source and a
   * context reference store this form.
   */
  getByIdentity(userId: string, identity: ObjectIdentity): Promise<ObjectState | null>;
  /**
   * Batched `getByIdentity` in one query, keyed by the identity objects that the caller passed. An
   * identity with no row has no entry. Empty input skips the database.
   */
  getByIdentities(
    userId: string,
    identities: readonly ObjectIdentity[],
  ): Promise<ReadonlyMap<ObjectIdentity, ObjectState>>;
  list(
    userId: string,
    vocabulary: ObjectVocabulary,
    filter?: ObjectListFilter,
  ): Promise<ObjectState[]>;
  /**
   * Verified pull candidates (#1351): rows never pulled first, then the oldest pull. Among rows
   * never pulled, active rows go first, then the newest. A pull that proves nothing still rotates,
   * so no row holds a slot forever. A row with `demoteAfterAbsentReads` absent reads in a row is
   * left out until a push moves its `updated_at` past its last pull. `null` leaves no row out.
   */
  listPullCandidates(
    userId: string,
    vocabulary: ObjectVocabulary,
    filter: Required<Pick<ObjectListFilter, "kind" | "limit">> & {
      stateCategories: readonly StateCategory[];
      demoteAfterAbsentReads: number | null;
    },
  ): Promise<ObjectState[]>;
  /**
   * Stamp a pull on each object, one millisecond apart in the given order, so the rotation is a
   * strict queue and no batch splits on a tie. A push since the last pick restarts the absent-read
   * count. Empty input skips the database.
   */
  markPulled(userId: string, objectIds: readonly string[], pulledAt: Date): Promise<void>;
  /**
   * Count an absent read on the object's pull stamp, or clear the count after a read that proved a
   * state. A fault records nothing. An object with no pull stamp is left alone.
   */
  recordPullRead(
    userId: string,
    identity: ObjectIdentity,
    read: "absent" | "proved",
  ): Promise<void>;
}

/** `attributes` is the raw jsonb column, so it stays `unknown` until a guard reads it. */
interface IdentityCandidateRow {
  ref: ObjectStateRef;
  attributes: unknown;
}

/** Postgres caps one statement at 65535 parameters. A text can hold many provider links. */
const IDENTITY_VALUE_CHUNK = 1000;

/** The only per-provider code in the store. A provider with no reducer does not compile. */
function reduce(event: ObjectStateEvent): ObjectStateDelta[] {
  switch (event.provider) {
    case "github":
      return reduceGithubEvent(event);
    case "railway":
      return reduceRailwayEvent(event);
    case "vercel":
      return reduceVercelEvent(event);
    case "mcp":
      return reduceMcpEvent(event);
    default:
      return assertNever(event, "object-state event provider");
  }
}

const DEFAULT_OBJECT_LIST_LIMIT = 100;

const MAX_OBJECT_LIST_LIMIT = 250;

function clampListLimit(limit: number): number {
  return Math.min(Math.max(1, limit), MAX_OBJECT_LIST_LIMIT);
}

const isStateCategory = enumGuard(OBJECT_STATE_CATEGORIES);

/**
 * A row that a by-id or by-reference read found, with the vocabulary from the domain of its thing
 * key. `null` when no vocabulary holds the row, and the reader skips it. Two cases give `null`:
 * - A row with no thing key that the old server inserted during the predeploy of #1996. Its next
 *   fold fills its key.
 * - A row with a thing key on a domain outside the `thingDomains` of each vocabulary. Before #2026
 *   such a row threw here.
 * Each skip writes a warning log.
 */
function rowToObjectStateOfDomain(row: IntegrationObject): ObjectState | null {
  const vocabulary = objectVocabularyOf(row);

  if (!vocabulary) {
    logger.warn(
      { objectId: row.id, kind: row.kind, domain: row.domain },
      "[object-state] a reader skipped a row that no vocabulary holds",
    );

    return null;
  }

  return rowToObjectState(row, vocabulary);
}

/** Only the typed fold writes these columns, so a value outside the registry is a corrupt row. */
function rowToObjectState(row: IntegrationObject, vocabulary: ObjectVocabulary): ObjectState {
  const { stateCategory } = row;
  const thing = parseStoredThingKey(row);

  if (!isStateCategory(stateCategory) || (row.key !== null && thing === null)) {
    throw new Error(
      `[object-state] row ${row.id} has a bad thing key or an unknown state category "${stateCategory}"`,
    );
  }

  return {
    objectId: row.id,
    vocabulary,
    thing,
    source: parseStoredSourceIdentity(row),
    kind: row.kind,
    externalId: row.externalId,
    stateCategory,
    nativeState: row.nativeState,
    title: row.title,
    url: row.url,
    repo: row.repo,
    stateDeliveredAt: row.stateDeliveredAt,
    providerEventAt: row.providerEventAt,
  };
}

function rowsToObjectStatesOfDomain(rows: readonly IntegrationObject[]): ObjectState[] {
  return rows.flatMap((row) => rowToObjectStateOfDomain(row) ?? []);
}

/**
 * The SQL form of `vocabularyRows`. `domain IN (…)` also holds `key IS NOT NULL`, because the CHECK
 * `integration_objects_thing_key_pair` sets both parts or neither. Thus a limit on a read with this
 * filter counts only rows of the vocabulary, and the read returns each row that it counts.
 */
function vocabularyWhere(vocabulary: ObjectVocabulary): SQL {
  const rows = vocabularyRows(getObjectDef(vocabulary));

  return rows.by === "thing_domain"
    ? inArray(integrationObjects.domain, [...rows.domains])
    : sql`(${isNull(integrationObjects.domain)} and ${inArray(integrationObjects.kind, [...rows.kinds])})`;
}

/**
 * The row of a stored reference `(provider, kind, externalId)`. The reference names the vocabulary
 * of the row, and the row matches it through the domain of its key, not through `provider`. A
 * reference that names no vocabulary matches nothing.
 */
function objectIdentityWhere(userId: string, identity: ObjectIdentity) {
  return and(
    eq(integrationObjects.userId, userId),
    isObjectVocabulary(identity.provider) ? vocabularyWhere(identity.provider) : sql`false`,
    eq(integrationObjects.kind, identity.kind),
    eq(integrationObjects.externalId, identity.externalId),
  );
}

/** One string for a stored reference, so a batched read can match its rows to the references. */
function identityLookupKey(identity: ObjectIdentity): string {
  return JSON.stringify([identity.provider, identity.kind, identity.externalId]);
}

/**
 * Lock the row of a delta `FOR NO KEY UPDATE` so the JS recency decision and the write act as one
 * step. A second fold blocks, then sees the committed row. This needs `READ COMMITTED` (the
 * default; no caller sets `isolationLevel`). Under `REPEATABLE READ` the conflict re-read cannot
 * see the row and throws. The guard stays in JS because absorption is the registry's per-kind
 * policy, not SQL. The mode matters for {@link inLockOrder}; the `object-state-row-lock-mode` rule
 * gates it.
 *
 * The row is the row of the thing key. With no such row, the lock falls back to the old key
 * `(provider, kind, external_id)`: a row that the old server inserted during the predeploy of #1996
 * has no thing key, and the old unique index still holds it. The contract step removes the
 * fallback. An MCP health delta has no thing key, so it locks by the old key only.
 *
 * A row of the thing key with another kind throws {@link ThingKeyKindConflictError}: the keys of two
 * kinds of one domain can be equal. A row of the old key with another thing key writes a warning
 * log and the fold uses it. That log is the proof that the contract step can remove the fallback.
 */
async function lockDeltaRow(
  tx: DbTransaction,
  userId: string,
  pending: PendingDelta,
): Promise<LockedIdentityRow | undefined> {
  const { thing, kind, externalId } = pending.delta;

  if (thing) {
    const byThing = await lockRowWhere(
      tx,
      sql`${eq(integrationObjects.userId, userId)} and ${eq(integrationObjects.domain, thing.domain)} and ${eq(integrationObjects.key, thing.key)}`,
    );

    if (byThing) {
      if (byThing.kind !== kind) {
        throw new ThingKeyKindConflictError({
          objectId: byThing.id,
          domain: thing.domain,
          storedKind: byThing.kind,
          deltaKind: kind,
        });
      }

      return byThing;
    }
  }

  const byOldKey = await lockRowWhere(
    tx,
    sql`${eq(integrationObjects.userId, userId)} and ${eq(integrationObjects.provider, pending.vocabulary)} and ${eq(integrationObjects.kind, kind)} and ${eq(integrationObjects.externalId, externalId)}`,
  );

  if (thing && byOldKey && byOldKey.key !== null && byOldKey.key !== thing.key) {
    logger.warn(
      {
        userId,
        objectId: byOldKey.id,
        kind,
        storedDomain: byOldKey.domain,
        storedKey: byOldKey.key,
        domain: thing.domain,
        key: thing.key,
      },
      "[object-state] the old key found a row with another thing key",
    );
  }

  return byOldKey;
}

/** A delta's thing key names a row of another kind, so the fold would write into the wrong row. */
class ThingKeyKindConflictError extends Error {
  constructor(args: { objectId: string; domain: string; storedKind: string; deltaKind: string }) {
    super(
      `[object-state] the ${args.deltaKind} delta has the thing key of row ${args.objectId} ` +
        `(${args.domain}), which is a ${args.storedKind}`,
    );
    this.name = "ThingKeyKindConflictError";
  }
}

/** `where` is `SQL`, not the `SQL | undefined` of `and`: no filter would lock any row. */
function lockRowWhere(tx: DbTransaction, where: SQL): Promise<LockedIdentityRow | undefined> {
  return tx
    .select({
      ...getTableColumns(integrationObjects),
      stateDeliveredAtExact: deliveryInstantOf(integrationObjects.stateDeliveredAt),
    })
    .from(integrationObjects)
    .where(where)
    .limit(1)
    .for("no key update")
    .then((rows) => rows[0]);
}

/** The locked row plus `state_delivered_at` at microsecond precision, read in the same select. */
type LockedIdentityRow = IntegrationObject & {
  stateDeliveredAtExact: DeliveryInstant | null;
};

/**
 * Code-unit order, not `localeCompare`: collation can rank distinct strings equal and break the
 * lock order. A delta with a thing key orders by its key, and an MCP health delta after them by its
 * old key, so one row always takes one place.
 */
function compareIdentity(a: PendingDelta, b: PendingDelta): number {
  return compareTuples(lockOrderTuple(a), lockOrderTuple(b));
}

/** The first part of a lock order tuple. The values sort the thing keys first. */
const LOCK_ORDER_GROUP = { thingKey: "0", oldKey: "1" } as const;

function lockOrderTuple({ vocabulary, delta }: PendingDelta): readonly string[] {
  return delta.thing
    ? [LOCK_ORDER_GROUP.thingKey, delta.thing.domain, delta.thing.key]
    : [LOCK_ORDER_GROUP.oldKey, vocabulary, delta.kind, delta.externalId];
}

function compareTuples(a: readonly string[], b: readonly string[]): number {
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const left = a[index] ?? "";
    const right = b[index] ?? "";

    if (left !== right) return left < right ? -1 : 1;
  }

  return 0;
}

/**
 * One reduced delta, with the vocabulary, the source, the account, and the receipt time of its
 * fact.
 */
interface PendingDelta {
  vocabulary: ObjectVocabulary;
  source: SourceIdentity;
  account: SourceAccount;
  delta: ObjectStateDelta;
  deliveredAt: DeliveryInstant;
}

/**
 * Phase 1 lock order: object rows sorted by key, so two deliveries cannot deadlock (#1203).
 * Phase 2 locks key rows after the loop, in `inKeyLockOrder`. A key upsert takes only
 * `FOR KEY SHARE` on its parent object, which does not conflict with `FOR NO KEY UPDATE`, so no
 * wait crosses phases. `sort` is stable, so two deltas for one identity keep their order and the
 * later one wins. `applyEvents` is the only app writer of either table; `applyEvent` calls it.
 */
function inLockOrder(deltas: readonly PendingDelta[]): PendingDelta[] {
  return deltas.toSorted(compareIdentity);
}

/**
 * True when the delta's key fits its vocabulary (`vocabularyHoldsDomain`). A reducer that breaks
 * this is a bug, so the fold fails, not the reader.
 */
function deltaKeyFitsVocabulary(vocabulary: ObjectVocabulary, thing: ThingKey | null): boolean {
  return vocabularyHoldsDomain(vocabularyRows(getObjectDef(vocabulary)), thing?.domain ?? null);
}

/** One deferred key upsert, bound to the object its delta resolved. */
type PendingKeyUpsert = Readonly<
  Pick<IntegrationObjectKey, "keyKind" | "keyValue" | "objectId"> & {
    vocabulary: ObjectVocabulary;
  }
>;

/**
 * Code-unit order over `(provider, keyKind, keyValue)`, the conflict target of one user's upsert,
 * for the same reason as `compareIdentity`. No `objectId` tie-break: equal keys keep the fold
 * order, so the last folded delta wins the row.
 */
function compareKeyUpsert(a: PendingKeyUpsert, b: PendingKeyUpsert): number {
  if (a.vocabulary !== b.vocabulary) return a.vocabulary < b.vocabulary ? -1 : 1;

  if (a.keyKind !== b.keyKind) return a.keyKind < b.keyKind ? -1 : 1;

  if (a.keyValue === b.keyValue) return 0;

  return a.keyValue < b.keyValue ? -1 : 1;
}

/** Phase 2 lock order: the `integration_object_keys` rows of one delivery. */
function inKeyLockOrder(upserts: readonly PendingKeyUpsert[]): PendingKeyUpsert[] {
  return upserts.toSorted(compareKeyUpsert);
}

export const objectStateStore: ObjectStateStore = {
  applyEvent({ userId, ...fact }) {
    return objectStateStore.applyEvents({ userId, facts: [fact] });
  },

  async applyEvents(args) {
    const deltas: PendingDelta[] = args.facts.flatMap((fact) => {
      // The lexical comparison below needs the fixed-width shape, so parse, not trust.
      const deliveredAt = deliveryInstantSchema.parse(fact.deliveredAt);

      return reduce(fact.event).map((delta) => ({
        vocabulary: fact.event.provider,
        source: fact.source,
        account: fact.account,
        delta,
        deliveredAt,
      }));
    });

    if (deltas.length === 0 && !args.inTransaction) return;

    await db().transaction(async (tx) => {
      // Key upserts lock a second table, so they wait for phase 2.
      const pendingKeys: PendingKeyUpsert[] = [];

      for (const pending of inLockOrder(deltas)) {
        const { vocabulary, source, account, delta, deliveredAt } = pending;

        if (!deltaKeyFitsVocabulary(vocabulary, delta.thing)) {
          throw new Error(
            `[object-state] a ${vocabulary} delta has the thing domain ${delta.thing?.domain ?? "none"}`,
          );
        }

        // No kind def means no absorbing policy, so the guard would fail open.
        if (!getObjectKindDef(vocabulary, delta.kind)) continue;

        // An unknown native token is a no-op, never a guessed state.
        const stateCategory = getObjectDef(vocabulary).normalize(delta.kind, delta.nativeState);

        if (!stateCategory) continue;

        const eventTime =
          delta.providerEventTime instanceof Date &&
          !Number.isNaN(delta.providerEventTime.getTime())
            ? delta.providerEventTime
            : null;

        // Null means this transaction creates the row.
        let existing = await lockDeltaRow(tx, args.userId, pending);
        let objectId: string;

        if (!existing) {
          // A missing row cannot be locked, so two first deliveries can both insert.
          // `onConflictDoNothing` makes the loser take the update path instead of failing the job.
          const [row] = await tx
            .insert(integrationObjects)
            .values({
              userId: args.userId,
              // The old server keys rows by it during the predeploy (#1996). In the new server, only
              // the old-key fallback of `lockDeltaRow`, the old unique index, and the CHECK
              // `integration_objects_source_present` read it. No read method of the store reads it.
              provider: vocabulary,
              ...thingKeyColumns(delta.thing),
              ...sourceIdentityColumns(source),
              ...sourceAccountColumns(account),
              kind: delta.kind,
              externalId: delta.externalId,
              stateCategory,
              nativeState: delta.nativeState,
              title: delta.title ?? null,
              url: delta.url ?? null,
              repo: delta.repo ?? null,
              attributes: delta.attributes ?? {},
              stateDeliveredAt: deliveryInstantValue(deliveredAt),
              providerEventAt: eventTime,
            })
            // No target: the row can conflict on its thing key or on the old key that the old
            // server still writes (#1996).
            .onConflictDoNothing()
            .returning({ id: integrationObjects.id });

          if (row) {
            objectId = row.id;
          } else {
            // Another transaction committed this thing first. Lock it and go through the guard.
            existing = await lockDeltaRow(tx, args.userId, pending);

            if (!existing) {
              throw new Error("[object-state] applyEvents conflicted with a row it cannot read");
            }

            objectId = existing.id;
          }
        } else {
          objectId = existing.id;
        }

        if (existing) {
          // Recency (#1093, #1200). The provider clock orders two facts only when both carry a
          // provider time, and the receipt clock at microsecond precision breaks a tie. When either
          // side has no provider time, the receipt clock alone orders them, so the guard never
          // compares two clocks. Thus a read with a provider time does not beat a later webhook
          // with none. `>=`, not `>`: a retried fold of the same receipt must re-apply, so the fold
          // stays idempotent.
          const existingDelivered =
            existing.stateDeliveredAtExact === null
              ? null
              : deliveryInstantSchema.parse(existing.stateDeliveredAtExact);

          const receiptIsNewer = existingDelivered === null || deliveredAt >= existingDelivered;

          const isNewer =
            eventTime !== null && existing.providerEventAt !== null
              ? eventTime.getTime() > existing.providerEventAt.getTime() ||
                (eventTime.getTime() === existing.providerEventAt.getTime() && receiptIsNewer)
              : receiptIsNewer;

          // The kind declares which states are final. CI runs and deploys declare none (#1093).
          const wouldLeaveAbsorbingState =
            stateCategory !== existing.stateCategory &&
            isAbsorbingState(vocabulary, delta.kind, existing.stateCategory);

          // A row with no thing key gets the key of this delta, also when the guard refuses the
          // state: the old server inserted it during the predeploy of #1996. A row keeps its first
          // key, so a later fact does not build it again (ADR-0122 decision 3c).
          const fillThing =
            existing.key === null && delta.thing ? thingKeyColumns(delta.thing) : null;

          if (isNewer && !wouldLeaveAbsorbingState) {
            // `providerEventAt` stays with the native state that it timed. A fact with no provider
            // time that sets a new native state clears it, and one that keeps the state keeps it.
            const providerEventAt =
              eventTime ??
              (delta.nativeState === existing.nativeState ? existing.providerEventAt : null);

            await tx
              .update(integrationObjects)
              .set({
                ...fillThing,
                // The row names the source and the account of the last fact that won the guard, as
                // `stateDeliveredAt` does, also when that fact did not change the state.
                ...sourceIdentityColumns(source),
                ...sourceAccountColumns(account),
                stateCategory,
                nativeState: delta.nativeState,
                title: delta.title ?? existing.title,
                url: delta.url ?? existing.url,
                repo: delta.repo ?? existing.repo,
                attributes: { ...toRecord(existing.attributes), ...delta.attributes },
                stateDeliveredAt: deliveryInstantValue(deliveredAt),
                providerEventAt,
              })
              .where(eq(integrationObjects.id, objectId));
          } else if (fillThing) {
            await tx
              .update(integrationObjects)
              .set(fillThing)
              .where(eq(integrationObjects.id, objectId));
          }
        }

        // Keys are additive identity facts, so they upsert regardless of event order.
        for (const key of delta.keys) {
          pendingKeys.push({ vocabulary, keyKind: key.keyKind, keyValue: key.keyValue, objectId });
        }
      }

      // Phase 2. Nothing in the loop reads keys; code that resolves by key there must also read
      // `pendingKeys`.
      for (const pending of inKeyLockOrder(pendingKeys)) {
        await tx
          .insert(integrationObjectKeys)
          .values({
            userId: args.userId,
            objectId: pending.objectId,
            provider: pending.vocabulary,
            keyKind: pending.keyKind,
            keyValue: pending.keyValue,
          })
          .onConflictDoUpdate({
            target: [
              integrationObjectKeys.userId,
              integrationObjectKeys.provider,
              integrationObjectKeys.keyKind,
              integrationObjectKeys.keyValue,
            ],
            set: { objectId: pending.objectId },
          });
      }

      await args.inTransaction?.(tx);
    });
  },

  async resolveByKey(userId, vocabulary, keyKind, keyValue) {
    const [row] = await db()
      .select({
        objectId: integrationObjectKeys.objectId,
        kind: integrationObjects.kind,
        externalId: integrationObjects.externalId,
      })
      .from(integrationObjectKeys)
      .innerJoin(integrationObjects, eq(integrationObjectKeys.objectId, integrationObjects.id))
      .where(
        and(
          eq(integrationObjectKeys.userId, userId),
          eq(integrationObjectKeys.provider, vocabulary),
          eq(integrationObjectKeys.keyKind, keyKind),
          eq(integrationObjectKeys.keyValue, keyValue),
        ),
      )
      .limit(1);

    if (!row) return null;

    return { objectId: row.objectId, vocabulary, kind: row.kind, externalId: row.externalId };
  },

  async resolveByKeys(userId, vocabulary, keyKind, keyValues) {
    if (keyValues.length === 0) return new Map();

    const rows = await db()
      .select({
        keyValue: integrationObjectKeys.keyValue,
        objectId: integrationObjectKeys.objectId,
        kind: integrationObjects.kind,
        externalId: integrationObjects.externalId,
      })
      .from(integrationObjectKeys)
      .innerJoin(integrationObjects, eq(integrationObjectKeys.objectId, integrationObjects.id))
      .where(
        and(
          eq(integrationObjectKeys.userId, userId),
          eq(integrationObjectKeys.provider, vocabulary),
          eq(integrationObjectKeys.keyKind, keyKind),
          inArray(integrationObjectKeys.keyValue, [...keyValues]),
        ),
      );

    const byKeyValue = new Map<string, ObjectStateRef>();

    for (const row of rows) {
      byKeyValue.set(row.keyValue, {
        objectId: row.objectId,
        vocabulary,
        kind: row.kind,
        externalId: row.externalId,
      });
    }

    return byKeyValue;
  },

  async listByIdentityValue(userId, vocabulary, kind, attribute, values, abortSignal) {
    const rows: IdentityCandidateRow[] = [];

    for (let start = 0; start < values.length; start += IDENTITY_VALUE_CHUNK) {
      abortSignal?.throwIfAborted();
      const chunk = values.slice(start, start + IDENTITY_VALUE_CHUNK);

      const found = await db()
        .select({
          objectId: integrationObjects.id,
          externalId: integrationObjects.externalId,
          attributes: integrationObjects.attributes,
        })
        .from(integrationObjects)
        .where(
          and(
            eq(integrationObjects.userId, userId),
            vocabularyWhere(vocabulary),
            eq(integrationObjects.kind, kind),
            inArray(sql<string>`${integrationObjects.attributes} ->> ${attribute}`, chunk),
          ),
        );

      for (const row of found) {
        rows.push({
          ref: { objectId: row.objectId, vocabulary, kind, externalId: row.externalId },
          attributes: row.attributes,
        });
      }
    }

    return rows;
  },

  async resolveByKeyPrefix(userId, vocabulary, keyKind, keyPrefix) {
    // The registry declares prefixable keys. Else a prefix like `"https:/"` would match every PR
    // URL.
    const minPrefixLength = getObjectDef(vocabulary).prefixableKeys[keyKind];

    if (minPrefixLength === undefined || keyPrefix.length < minPrefixLength) return null;

    // `LIKE 'x%'` cannot use the btree under a non-C collation, so add a range the index can
    // answer. Hex orders the same in en_US.utf8 and C, so `[prefix, nextPrefix)` equals the LIKE
    // match.
    const nextPrefix =
      keyPrefix.slice(0, -1) + String.fromCharCode(keyPrefix.charCodeAt(keyPrefix.length - 1) + 1);

    const rows = await db()
      .selectDistinct({
        objectId: integrationObjectKeys.objectId,
        kind: integrationObjects.kind,
        externalId: integrationObjects.externalId,
      })
      .from(integrationObjectKeys)
      .innerJoin(integrationObjects, eq(integrationObjectKeys.objectId, integrationObjects.id))
      .where(
        and(
          eq(integrationObjectKeys.userId, userId),
          eq(integrationObjectKeys.provider, vocabulary),
          eq(integrationObjectKeys.keyKind, keyKind),
          gte(integrationObjectKeys.keyValue, keyPrefix),
          lt(integrationObjectKeys.keyValue, nextPrefix),
          like(integrationObjectKeys.keyValue, `${escapeLike(keyPrefix)}%`),
        ),
      )
      // Two rows already prove ambiguity.
      .limit(2);

    const [row, second] = rows;

    if (!row || second) return null;

    return { objectId: row.objectId, vocabulary, kind: row.kind, externalId: row.externalId };
  },

  async getState(userId, ref) {
    const [row] = await db()
      .select()
      .from(integrationObjects)
      .where(and(eq(integrationObjects.id, ref.objectId), eq(integrationObjects.userId, userId)))
      .limit(1);

    return row ? rowToObjectStateOfDomain(row) : null;
  },

  async getStates(userId, refs) {
    const objectIds = [...new Set(refs.map((ref) => ref.objectId))];

    if (objectIds.length === 0) return new Map();

    const rows = await db()
      .select()
      .from(integrationObjects)
      .where(and(eq(integrationObjects.userId, userId), inArray(integrationObjects.id, objectIds)));

    const byObjectId = new Map<string, ObjectState>();

    for (const state of rowsToObjectStatesOfDomain(rows)) {
      byObjectId.set(state.objectId, state);
    }

    return byObjectId;
  },

  async getByIdentity(userId, identity) {
    const [row] = await db()
      .select()
      .from(integrationObjects)
      .where(objectIdentityWhere(userId, identity))
      .limit(1);

    return row ? rowToObjectStateOfDomain(row) : null;
  },

  async getByIdentities(userId, identities) {
    if (identities.length === 0) return new Map();

    const rows = await db()
      .select()
      .from(integrationObjects)
      .where(or(...identities.map((identity) => objectIdentityWhere(userId, identity))));

    const byLookupKey = new Map(
      rowsToObjectStatesOfDomain(rows).map((state) => [
        identityLookupKey({
          provider: state.vocabulary,
          kind: state.kind,
          externalId: state.externalId,
        }),
        state,
      ]),
    );

    const byIdentity = new Map<ObjectIdentity, ObjectState>();

    for (const identity of identities) {
      const state = byLookupKey.get(identityLookupKey(identity));

      if (state) byIdentity.set(identity, state);
    }

    return byIdentity;
  },

  async list(userId, vocabulary, filter) {
    const conditions = [eq(integrationObjects.userId, userId), vocabularyWhere(vocabulary)];

    if (filter?.kind) conditions.push(eq(integrationObjects.kind, filter.kind));

    if (filter?.stateCategory) {
      conditions.push(eq(integrationObjects.stateCategory, filter.stateCategory));
    }

    if (filter?.deliveredWithin) {
      conditions.push(
        gte(integrationObjects.stateDeliveredAt, filter.deliveredWithin.start),
        lte(integrationObjects.stateDeliveredAt, filter.deliveredWithin.end),
      );
    }

    const requestedLimit = filter?.limit ?? DEFAULT_OBJECT_LIST_LIMIT;
    const limit = clampListLimit(requestedLimit);

    // In a window, order by resolve time, so the limit keeps fresh resolves over later
    // re-projections.
    const order = filter?.deliveredWithin
      ? [desc(integrationObjects.stateDeliveredAt), desc(integrationObjects.updatedAt)]
      : [desc(integrationObjects.updatedAt)];

    const rows = await db()
      .select()
      .from(integrationObjects)
      .where(and(...conditions))
      .orderBy(...order)
      .limit(limit);

    // `vocabularyWhere` chose each row, so each row is of `vocabulary` and none drops.
    return rows.map((row) => rowToObjectState(row, vocabulary));
  },

  async listPullCandidates(userId, vocabulary, filter) {
    if (filter.stateCategories.length === 0) return [];

    const limit = clampListLimit(filter.limit);

    const rows = await db()
      .select(getTableColumns(integrationObjects))
      .from(integrationObjects)
      .leftJoin(integrationObjectPulls, eq(integrationObjectPulls.objectId, integrationObjects.id))
      .where(
        and(
          eq(integrationObjects.userId, userId),
          vocabularyWhere(vocabulary),
          eq(integrationObjects.kind, filter.kind),
          inArray(integrationObjects.stateCategory, [...filter.stateCategories]),
          // A push since the last pull puts a demoted row back; `markPulled` restarts its count.
          filter.demoteAfterAbsentReads === null
            ? undefined
            : or(
                isNull(integrationObjectPulls.objectId),
                lt(integrationObjectPulls.absentReads, filter.demoteAfterAbsentReads),
                gt(integrationObjects.updatedAt, integrationObjectPulls.pulledAt),
              ),
        ),
      )
      .orderBy(
        sql`${integrationObjectPulls.pulledAt} asc nulls first`,
        sql`${integrationObjects.stateCategory} = ${"active" satisfies StateCategory} desc`,
        desc(integrationObjects.updatedAt),
      )
      .limit(limit);

    // `vocabularyWhere` chose each row, so each row is of `vocabulary` and none drops.
    return rows.map((row) => rowToObjectState(row, vocabulary));
  },

  async markPulled(userId, objectIds, pulledAt) {
    if (objectIds.length === 0) return;

    await db()
      .insert(integrationObjectPulls)
      .values(
        objectIds.map((objectId, index) => ({
          userId,
          objectId,
          pulledAt: new Date(pulledAt.getTime() + index),
        })),
      )
      .onConflictDoUpdate({
        target: integrationObjectPulls.objectId,
        set: {
          pulledAt: sql`excluded.pulled_at`,
          // The same push rule that puts a demoted row back in `listPullCandidates`.
          absentReads: sql`case when (
            select ${integrationObjects.updatedAt} from ${integrationObjects}
            where ${integrationObjects.id} = excluded.object_id
          ) > ${integrationObjectPulls.pulledAt} then 0 else ${integrationObjectPulls.absentReads} end`,
        },
      });
  },

  async recordPullRead(userId, identity, read) {
    const object = db()
      .select({ id: integrationObjects.id })
      .from(integrationObjects)
      .where(objectIdentityWhere(userId, identity));

    await db()
      .update(integrationObjectPulls)
      .set({
        absentReads: read === "absent" ? sql`${integrationObjectPulls.absentReads} + 1` : 0,
      })
      .where(
        and(
          eq(integrationObjectPulls.userId, userId),
          inArray(integrationObjectPulls.objectId, object),
          ...(read === "proved" ? [gt(integrationObjectPulls.absentReads, 0)] : []),
        ),
      );
  },
};
