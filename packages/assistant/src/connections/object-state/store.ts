import {
  assertNever,
  type ClosureSource,
  enumGuard,
  type FactEvidence,
  type FactHandler,
  type FactRun,
  getObjectDef,
  getObjectKindDef,
  getStringPath,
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
  observations,
} from "@alfred/db/schemas";
import { createId, escapeLike } from "@alfred/db/helpers";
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
import {
  appendFact,
  ensureStateFact,
  factOfDelta,
  heldStateOf,
  isFactOfRow,
  type LockedObjectRow,
  setStateFact,
} from "./facts";
import { type HeldState, isNewerStatement, leavesFinalState, mergeStatement } from "./fold-rules";
import { GITHUB_STATE_REDUCER, reduceGithubEvent } from "./github-reducer";
import { MCP_STATE_REDUCER, reduceMcpEvent } from "./mcp-reducer";
import { RAILWAY_STATE_REDUCER, reduceRailwayEvent } from "./railway-reducer";
import { rowIdentity, storedRowFamilyKey } from "./row-identity";
import { reduceVercelEvent, VERCEL_STATE_REDUCER } from "./vercel-reducer";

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
   * row with none, or when absent, the receipt time orders it. It dates the native state, so a
   * deployment gives none: its creation time orders attempts (`attemptCreatedAttribute`).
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
  /** Deployment that set a target's state. An older attempt can have the same status. */
  deploymentId?: string | undefined;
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
  /**
   * The stored record that the fact comes from (ADR-0141 decision 1). A webhook must name its
   * receipt. `null` only for a read that stores no record: a REST read, or an MCP read by code that
   * goes around the broker.
   */
  evidence: FactEvidence | null;
}

/**
 * One fact for {@link ObjectStateStore.applyEvents}: an event, its source, its account, its
 * evidence, and its receipt time.
 */
type ObjectStateFact = Omit<ApplyEventArgs, "userId">;

interface ApplyEventsArgs {
  userId: string;
  facts: readonly ObjectStateFact[];
  /** The stored run that this fold is part of. Without it, the fold gets a run id of its own. */
  run?: FactRun;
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

/** A live read can name its exact thing even when a stored reference is ambiguous. */
type RowReference = ObjectIdentity | ThingKey;

type Lookup<T> = T | "ambiguous" | null;

export interface ObjectStateStore {
  applyEvent(args: ApplyEventArgs): Promise<void>;
  /**
   * Fold many facts in one transaction (ADR-0120 decision 7). Each fact goes through the same
   * guards as {@link applyEvent}. The recency guard refuses an older fact. A new read that repeats
   * the state writes the row, because it moves `stateDeliveredAt` forward: a reader takes that as
   * proof that the state was read again. A retried fold of one receipt changes nothing. All object
   * rows lock in one identity order, so two calls cannot deadlock.
   */
  applyEvents(args: ApplyEventsArgs): Promise<void>;
  /**
   * Write a `migrated` fact for a row whose state no fact explains, and return true. A row that
   * holds its fact stays as it is. An older server leaves such a row during a deploy.
   */
  repairStateFact(userId: string, objectId: string): Promise<boolean>;
  /** Keep ambiguity visible to a caller that can ask for a narrower reference. */
  lookupByKey(
    userId: string,
    vocabulary: ObjectVocabulary,
    keyKind: string,
    keyValue: string,
  ): Promise<Lookup<ObjectStateRef>>;
  resolveByKey(
    userId: string,
    vocabulary: ObjectVocabulary,
    keyKind: string,
    keyValue: string,
  ): Promise<ObjectStateRef | null>;
  /**
   * Batched `resolveByKey`: one query per `(provider, keyKind)`, keyed by `keyValue` (#1087). Empty
   * input skips the database. Only unambiguous values have an entry.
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
   * A stored reference names a vocabulary, kind and external id. Context search distinguishes
   * multiple matches from a missing row. Callers that need state accept only a unique match.
   */
  lookupByIdentity(userId: string, identity: ObjectIdentity): Promise<Lookup<ObjectState>>;
  getByIdentity(userId: string, identity: RowReference): Promise<ObjectState | null>;
  /**
   * Batched `getByIdentity` in one query, keyed by the identity objects that the caller passed. An
   * identity with no unique match has no entry. Empty input skips the database.
   */
  getByIdentities<T extends RowReference>(
    userId: string,
    identities: readonly T[],
  ): Promise<ReadonlyMap<T, ObjectState>>;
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
  recordPullRead(userId: string, identity: RowReference, read: "absent" | "proved"): Promise<void>;
}

/** `attributes` is the raw jsonb column, so it stays `unknown` until a guard reads it. */
interface IdentityCandidateRow {
  ref: ObjectStateRef;
  attributes: unknown;
}

/** Postgres caps one statement at 65535 parameters. A text can hold many provider links. */
const IDENTITY_VALUE_CHUNK = 1000;

/** The only per-provider code in the store. A provider with no reducer does not compile. */
function reduce(event: ObjectStateEvent) {
  switch (event.provider) {
    case "github":
      return { handler: GITHUB_STATE_REDUCER, deltas: reduceGithubEvent(event) };
    case "railway":
      return { handler: RAILWAY_STATE_REDUCER, deltas: reduceRailwayEvent(event) };
    case "vercel":
      return { handler: VERCEL_STATE_REDUCER, deltas: reduceVercelEvent(event) };
    case "mcp":
      return { handler: MCP_STATE_REDUCER, deltas: reduceMcpEvent(event) };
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
 * A by-id read can encounter a domain outside the current registry. Keep reporting that
 * case. The database permits a missing key only for MCP health.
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
    deploymentId: getStringPath(row.attributes, "deployment_id"),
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

function matchesReference(ref: RowReference) {
  if ("domain" in ref) {
    return and(eq(integrationObjects.domain, ref.domain), eq(integrationObjects.key, ref.key));
  }

  return and(
    isObjectVocabulary(ref.provider) ? vocabularyWhere(ref.provider) : sql`false`,
    eq(integrationObjects.kind, ref.kind),
    eq(integrationObjects.externalId, ref.externalId),
  );
}

function referenceKey(ref: RowReference): string {
  return JSON.stringify(
    "domain" in ref ? [ref.domain, ref.key] : [ref.provider, ref.kind, ref.externalId],
  );
}

/** Each row has one exact key and one potentially shared stored reference. */
async function lookupReferences(userId: string, refs: readonly RowReference[]) {
  const matches = new Map<string, ObjectState | "ambiguous">();

  if (refs.length === 0) return matches;

  const rows = await db()
    .select()
    .from(integrationObjects)
    .where(and(eq(integrationObjects.userId, userId), or(...refs.map(matchesReference))));

  for (const state of rowsToObjectStatesOfDomain(rows)) {
    if (state.thing) matches.set(referenceKey(state.thing), state);

    const key = referenceKey({
      provider: state.vocabulary,
      kind: state.kind,
      externalId: state.externalId,
    });

    matches.set(key, matches.has(key) ? "ambiguous" : state);
  }

  return matches;
}

/**
 * A self-key is a stored reference. Join on the requested value, then check that its only
 * matching row owns the alias. An alias can outlive a repository change. A match on a
 * different value in the same batch cannot make that alias valid.
 */
async function lookupKeys(
  userId: string,
  vocabulary: ObjectVocabulary,
  keyKind: string,
  keyValues: readonly string[],
) {
  const matches = new Map<string, ObjectStateRef | "ambiguous">();

  if (!keyValues.length) return matches;

  const self = getObjectKindDef(vocabulary, keyKind);

  const rows = await db()
    .select({
      keyValue: integrationObjectKeys.keyValue,
      owner: integrationObjectKeys.objectId,
      objectId: integrationObjects.id,
      kind: integrationObjects.kind,
      externalId: integrationObjects.externalId,
    })
    .from(integrationObjectKeys)
    .innerJoin(
      integrationObjects,
      and(
        eq(integrationObjects.userId, userId),
        vocabularyWhere(vocabulary),
        self
          ? and(
              eq(integrationObjects.kind, keyKind),
              eq(integrationObjects.externalId, integrationObjectKeys.keyValue),
            )
          : eq(integrationObjects.id, integrationObjectKeys.objectId),
      ),
    )
    .where(
      and(
        eq(integrationObjectKeys.userId, userId),
        eq(integrationObjectKeys.provider, vocabulary),
        eq(integrationObjectKeys.keyKind, keyKind),
        inArray(integrationObjectKeys.keyValue, [...keyValues]),
      ),
    );

  for (const { keyValue, owner, objectId, kind, externalId } of rows) {
    matches.set(
      keyValue,
      matches.has(keyValue) || owner !== objectId
        ? "ambiguous"
        : { objectId, vocabulary, kind, externalId },
    );
  }

  return matches;
}

/**
 * Lock the row of a delta `FOR NO KEY UPDATE` so the JS recency decision and the write act as one
 * step. A second fold blocks, then sees the committed row. This needs `READ COMMITTED` (the
 * default; no caller sets `isolationLevel`). Under `REPEATABLE READ` the conflict re-read cannot
 * see the row and throws. The guard stays in JS because absorption is the registry's per-kind
 * policy, not SQL. The mode matters for {@link inLockOrder}; the `object-state-row-lock-mode` rule
 * gates it.
 *
 * Each lock matches the unique index that arbitrates a concurrent insert. Only MCP health
 * has no thing key. Two kinds on the same domain can give the same key, so check the kind
 * before applying the delta.
 */
async function lockDeltaRow(
  tx: DbTransaction,
  { delta, identity }: PendingDelta,
): Promise<LockedObjectRow | undefined> {
  const { thing, kind } = delta;
  const row = await lockRowWhere(tx, identity.predicate, identity.familyKey);

  if (thing && row && row.kind !== kind) {
    throw new ThingKeyKindConflictError({
      objectId: row.id,
      domain: thing.domain,
      storedKind: row.kind,
      deltaKind: kind,
    });
  }

  return row;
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

/**
 * `where` is `SQL`, not the `SQL | undefined` of `and`: no filter would lock any row. The join reads
 * the state fact in the same round trip. After a wait for the lock, Postgres reads the new version
 * of the row but not a fact that is newer than this statement, so a changed pointer joins nothing
 * and `ensureStateFact` reads it again.
 */
function lockRowWhere(
  tx: DbTransaction,
  where: SQL,
  familyKey: string,
): Promise<LockedObjectRow | undefined> {
  return tx
    .select({
      ...getTableColumns(integrationObjects),
      stateDeliveredAtExact: deliveryInstantOf(integrationObjects.stateDeliveredAt),
      stateFact: { id: observations.id, payload: observations.payload },
    })
    .from(integrationObjects)
    .leftJoin(observations, isFactOfRow(familyKey))
    .where(where)
    .limit(1)
    .for("no key update", { of: integrationObjects })
    .then((rows) => rows[0]);
}

/** The state columns except `state_delivered_at`, which a `Date` cannot hold exactly. */
function stateColumns(state: HeldState) {
  const { observedAt: _observedAt, eventTime, ...columns } = state;

  return { ...columns, providerEventAt: eventTime };
}

/** Code-unit order: a locale can rank distinct keys equal and break lock order. */
function compareIdentity(a: PendingDelta, b: PendingDelta): number {
  return compareTuples(a.identity.order, b.identity.order);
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
 * One reduced delta, with the vocabulary, the provenance, and the receipt time of its fact.
 */
interface PendingDelta {
  identity: ReturnType<typeof rowIdentity>;
  vocabulary: ObjectVocabulary;
  source: SourceIdentity;
  account: SourceAccount;
  evidence: FactEvidence | null;
  handler: FactHandler;
  delta: ObjectStateDelta;
  deliveredAt: DeliveryInstant;
}

/**
 * Phase 1 lock order: object rows sorted by key, so two deliveries cannot deadlock (#1203).
 * Phase 2 locks key rows after the loop, in `inKeyLockOrder`. A key upsert takes only
 * `FOR KEY SHARE` on its parent object, which does not conflict with `FOR NO KEY UPDATE`, so no
 * wait crosses phases. `sort` is stable, so two deltas for one identity keep their order and the
 * later one wins. `applyEvents` is the only app writer of a
 * state or a key; `applyEvent` calls it. `repairStateFact` locks one row and sets only its fact.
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

      const { handler, deltas: reduced } = reduce(fact.event);

      return reduced.map((delta) => ({
        identity: rowIdentity(args.userId, fact.event.provider, delta),
        vocabulary: fact.event.provider,
        source: fact.source,
        account: fact.account,
        evidence: fact.evidence,
        handler,
        delta,
        deliveredAt,
      }));
    });

    if (deltas.length === 0 && !args.inTransaction) return;

    const run: FactRun = args.run ?? { kind: "fold", id: createId("fold") };

    await db().transaction(async (tx) => {
      // Key upserts lock a second table, so they wait for phase 2.
      const pendingKeys: PendingKeyUpsert[] = [];

      for (const pending of inLockOrder(deltas)) {
        const { vocabulary, source, account, evidence, handler, delta, deliveredAt } = pending;
        const { familyKey } = pending.identity;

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

        const statement = {
          stateCategory,
          nativeState: delta.nativeState,
          title: delta.title ?? null,
          url: delta.url ?? null,
          repo: delta.repo ?? null,
          attributes: delta.attributes ?? {},
          observedAt: deliveredAt,
          eventTime,
        } satisfies HeldState;

        const provenance = { source, account, evidence, handler, run };

        // Null means this transaction creates the row.
        let existing = await lockDeltaRow(tx, pending);
        let objectId: string;

        if (!existing) {
          // A missing row cannot be locked, so two first deliveries can both insert.
          // `onConflictDoNothing` makes the loser take the update path instead of failing the job.
          const [row] = await tx
            .insert(integrationObjects)
            .values({
              userId: args.userId,
              provider: vocabulary,
              ...thingKeyColumns(delta.thing),
              ...sourceIdentityColumns(source),
              ...sourceAccountColumns(account),
              kind: delta.kind,
              externalId: delta.externalId,
              ...stateColumns(statement),
              stateDeliveredAt: deliveryInstantValue(deliveredAt),
            })
            .onConflictDoNothing(pending.identity.conflict)
            .returning({ id: integrationObjects.id });

          if (row) {
            objectId = row.id;
            // The row lock comes before the family lock on every path, so the fact follows the row.
            await setStateFact(
              tx,
              objectId,
              (
                await appendFact(tx, {
                  userId: args.userId,
                  familyKey,
                  fact: factOfDelta(vocabulary, delta, statement, statement, provenance),
                })
              ).id,
            );
          } else {
            // Another transaction committed this thing first. Lock it and go through the guard.
            existing = await lockDeltaRow(tx, pending);

            if (!existing) {
              throw new Error("[object-state] applyEvents conflicted with a row it cannot read");
            }

            objectId = existing.id;
          }
        } else {
          objectId = existing.id;
        }

        if (existing) {
          const held = heldStateOf(existing);

          await ensureStateFact(tx, existing, familyKey);

          const next =
            isNewerStatement(held, statement) &&
            !leavesFinalState(vocabulary, delta.kind, held, statement)
              ? mergeStatement(held, statement)
              : null;

          // The fact is stored also when it repeats the state, and when a guard refuses it.
          const written = await appendFact(tx, {
            userId: args.userId,
            familyKey,
            fact: factOfDelta(vocabulary, delta, statement, next, provenance),
          });

          // A retry must not run the guards again: against a later row they can accept what the
          // first fold refused, and no fact would show it.
          if (next && !written.retried) {
            await tx
              .update(integrationObjects)
              .set({
                // The row names the source, the account and the fact of the last statement that won
                // the guard, as `stateDeliveredAt` does, also when it did not change the state.
                ...sourceIdentityColumns(source),
                ...sourceAccountColumns(account),
                ...stateColumns(next),
                stateDeliveredAt: deliveryInstantValue(deliveredAt),
                stateFactId: written.id,
              })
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

  async repairStateFact(userId, objectId) {
    return db().transaction(async (tx) => {
      const where = sql`${eq(integrationObjects.userId, userId)} and ${eq(integrationObjects.id, objectId)}`;

      // The columns of the identity do not change after the insert, so they need no lock.
      const [named] = await tx.select().from(integrationObjects).where(where).limit(1);
      const familyKey = named ? storedRowFamilyKey(named) : null;
      const row = familyKey === null ? undefined : await lockRowWhere(tx, where, familyKey);

      return row && familyKey !== null ? ensureStateFact(tx, row, familyKey) : false;
    });
  },

  async lookupByKey(userId, vocabulary, keyKind, keyValue) {
    return (await lookupKeys(userId, vocabulary, keyKind, [keyValue])).get(keyValue) ?? null;
  },

  async resolveByKey(userId, vocabulary, keyKind, keyValue) {
    const ref = await objectStateStore.lookupByKey(userId, vocabulary, keyKind, keyValue);

    return ref === "ambiguous" ? null : ref;
  },

  async resolveByKeys(userId, vocabulary, keyKind, keyValues) {
    const refs = await lookupKeys(userId, vocabulary, keyKind, keyValues);
    const unique = new Map<string, ObjectStateRef>();

    for (const [key, ref] of refs) {
      if (ref !== "ambiguous") unique.set(key, ref);
    }

    return unique;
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

  async lookupByIdentity(userId, identity) {
    return (await lookupReferences(userId, [identity])).get(referenceKey(identity)) ?? null;
  },

  async getByIdentity(userId, identity) {
    const states = await objectStateStore.getByIdentities(userId, [identity]);

    return states.get(identity) ?? null;
  },

  async getByIdentities<T extends RowReference>(userId: string, identities: readonly T[]) {
    const states = await lookupReferences(userId, identities);
    const byIdentity = new Map<T, ObjectState>();

    for (const identity of identities) {
      const state = states.get(referenceKey(identity));

      if (state && state !== "ambiguous") byIdentity.set(identity, state);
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
      .select({ id: sql<string>`min(${integrationObjects.id})` })
      .from(integrationObjects)
      .where(and(eq(integrationObjects.userId, userId), matchesReference(identity)))
      .having(sql`count(*) = 1`);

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
