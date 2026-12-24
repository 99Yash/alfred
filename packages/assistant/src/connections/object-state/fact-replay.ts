import {
  canonicalJson,
  type FactPayload,
  getObjectDef,
  isObjectVocabulary,
  jsonObjectSchema,
  type ObjectVocabulary,
  sourceAccountColumns,
  sourceIdentityColumns,
  toRecord,
} from "@alfred/contracts";
import { parseStoredThingKey } from "@alfred/contracts/thing-key";
import { db } from "@alfred/db";
import { integrationObjects, observations } from "@alfred/db/schemas";
import { and, eq, getTableColumns } from "drizzle-orm";
import { type DeliveryInstant, deliveryInstantOf, deliveryInstantSchema } from "./delivery-instant";
import { type LockedObjectRow, parseStoredFact, rowHoldsFact, type StoredFact } from "./facts";
import { type HeldState, isNewerStatement, leavesFinalState, mergeStatement } from "./fold-rules";
import { rowIdentity } from "./row-identity";

/**
 * The replay check of ADR-0122 slice 2: rebuild each `integration_objects` row from its facts, and
 * compare. It writes nothing.
 *
 * It replays each family two times. The event-time replay is the order of ADR-0141 decision 8, the
 * order of the later projection. The arrival replay uses the order and the guards of the store. When
 * the arrival replay gives the stored row and the event-time replay does not, only the order makes
 * the difference. When the arrival replay does not give the stored row, a write is wrong or missing.
 */

export const FACT_REPLAY_VERDICTS = [
  /** The event-time replay gives the row. */
  "match",
  /** The same, but the row has a later `state_delivered_at`: a repeated read writes no fact. */
  "confirmed_later",
  /** Only the order of decision 8 changes the row. Intended. */
  "event_time_order",
  /** A repeated read, which has no fact, kept a late statement out. The facts cannot show this. */
  "confirmation_not_in_facts",
  /** The row has no fact, or it does not hold its fact: an older server wrote it. Repair it. */
  "needs_migrated_fact",
  /** The facts do not give the row. */
  "fault",
] as const;

type FactReplayVerdict = (typeof FACT_REPLAY_VERDICTS)[number];

export interface FactReplayResult {
  /** `null`: a fact family that no row holds. */
  objectId: string | null;
  familyKey: string | null;
  verdict: FactReplayVerdict;
  /** Each field that differs: the stored value, then the value of the replay that did not match. */
  differences: { field: string; stored: unknown; replayed: unknown }[];
  detail?: string;
}

/** What a replay gives: the fields of the row that the facts own. */
interface ProjectedRow extends HeldState {
  fact: StoredFact;
}

interface TimedFact extends StoredFact {
  statement: HeldState;
}

function parseInstant(value: string | null): DeliveryInstant | null {
  return value === null ? null : deliveryInstantSchema.parse(value);
}

function categoryOf(fact: FactPayload): string | null {
  if (fact.via === "migrated") return fact.stateCategory;

  const { vocabulary, kind } = fact.object;

  return isObjectVocabulary(vocabulary)
    ? getObjectDef(vocabulary).normalize(kind, fact.nativeState)
    : null;
}

function timedFact(fact: StoredFact): TimedFact | null {
  const { payload } = fact;
  const stateCategory = categoryOf(payload);

  if (stateCategory === null) return null;

  return {
    ...fact,
    statement: {
      stateCategory,
      nativeState: payload.nativeState,
      title: payload.title,
      url: payload.url,
      repo: payload.repo,
      attributes: payload.attributes,
      observedAt: parseInstant(payload.observedAt),
      eventTime: payload.eventTime === null ? null : new Date(payload.eventTime),
    },
  };
}

/** The time of decision 8: the event time, else `observedAt`, at microsecond width. */
function orderTime({ eventTime, observedAt }: HeldState): string {
  return eventTime ? `${eventTime.toISOString().slice(0, -1)}000Z` : (observedAt ?? "");
}

function compareText(a: string, b: string): number {
  return a === b ? 0 : a < b ? -1 : 1;
}

/** Event time, then the newer read, then the receipt sequence: `toSorted` is stable. */
function inEventTimeOrder(facts: readonly TimedFact[]): TimedFact[] {
  return facts.toSorted(
    (a, b) =>
      compareText(orderTime(a.statement), orderTime(b.statement)) ||
      compareText(a.statement.observedAt ?? "", b.statement.observedAt ?? ""),
  );
}

function replayByEventTime(
  vocabulary: ObjectVocabulary,
  kind: string,
  facts: readonly TimedFact[],
): ProjectedRow | null {
  let row: ProjectedRow | null = null;

  for (const fact of inEventTimeOrder(facts)) {
    if (row && leavesFinalState(vocabulary, kind, row, fact.statement)) continue;
    row = { ...mergeStatement(row, fact.statement), fact };
  }

  return row;
}

/**
 * The fold of the store over the facts in the order of their writes. `confirmed` gives the time of
 * the last repeated read of one fact, which the row keeps and the facts do not.
 */
function replayByArrival(
  vocabulary: ObjectVocabulary,
  kind: string,
  facts: readonly TimedFact[],
  confirmed?: { factId: string | null; at: DeliveryInstant | null },
): ProjectedRow | null {
  let row: ProjectedRow | null = null;

  for (const fact of facts) {
    const { statement } = fact;

    if (fact.payload.via === "migrated") {
      // A copy of the whole row, so it replaces the state that the facts before it gave.
      row = { ...statement, fact };
    } else if (
      !row ||
      (isNewerStatement(row, statement) && !leavesFinalState(vocabulary, kind, row, statement))
    ) {
      row = { ...mergeStatement(row, statement), fact };
    }

    if (confirmed && row.fact.id === confirmed.factId) row.observedAt = confirmed.at;
  }

  return row;
}

/** The writes of one family, from its root. `null` when the chain is broken. */
function inChainOrder<T extends { id: string; supersedes: string | null }>(
  rows: readonly T[],
): T[] | null {
  const next = new Map(rows.map((row) => [row.supersedes, row]));
  const ordered: T[] = [];

  for (let row = next.get(null); row; row = next.get(row.id)) ordered.push(row);

  return ordered.length === rows.length ? ordered : null;
}

function compareRow(
  row: LockedObjectRow,
  projected: ProjectedRow | null,
): FactReplayResult["differences"] {
  const source = projected?.fact.payload.source;
  const account = projected?.fact.payload.account;

  const stored = {
    stateCategory: row.stateCategory,
    nativeState: row.nativeState,
    title: row.title,
    url: row.url,
    repo: row.repo,
    attributes: jsonObjectSchema.parse(toRecord(row.attributes)),
    providerEventAt: row.providerEventAt?.toISOString() ?? null,
    source: row.source,
    mcpServerId: row.mcpServerId,
    accountId: row.accountId,
    mcpConnectionId: row.mcpConnectionId,
    stateFactId: row.stateFactId,
    stateDeliveredAt: row.stateDeliveredAtExact,
  };

  const replayed = {
    stateCategory: projected?.stateCategory ?? null,
    nativeState: projected?.nativeState ?? null,
    title: projected?.title ?? null,
    url: projected?.url ?? null,
    repo: projected?.repo ?? null,
    attributes: projected?.attributes ?? null,
    providerEventAt: projected?.eventTime?.toISOString() ?? null,
    ...(source ? sourceIdentityColumns(source) : { source: null, mcpServerId: null }),
    ...(account ? sourceAccountColumns(account) : { accountId: null, mcpConnectionId: null }),
    stateFactId: projected?.fact.id ?? null,
    stateDeliveredAt: projected?.observedAt ?? null,
  };

  return Object.entries(stored).flatMap(([field, value]) => {
    const other = Object.entries(replayed).find(([name]) => name === field)?.[1];

    return canonicalJson(value) === canonicalJson(other)
      ? []
      : [{ field, stored: value, replayed: other }];
  });
}

/** True when the only difference is that the row has a later read of the same state. */
function onlyConfirmedLater(
  row: LockedObjectRow,
  projected: ProjectedRow | null,
  differences: FactReplayResult["differences"],
): boolean {
  return (
    differences.length === 1 &&
    differences[0]?.field === "stateDeliveredAt" &&
    row.stateDeliveredAtExact !== null &&
    row.stateDeliveredAtExact > (projected?.observedAt ?? "")
  );
}

function checkRow(
  row: LockedObjectRow,
  stored: readonly StoredFact[],
): Omit<FactReplayResult, "objectId" | "familyKey"> {
  const vocabulary = row.provider;

  if (!isObjectVocabulary(vocabulary)) {
    return { verdict: "fault", differences: [], detail: `unknown vocabulary ${vocabulary}` };
  }

  const stateFact = stored.find((fact) => fact.id === row.stateFactId);

  if (!stateFact || !rowHoldsFact(row, stateFact.payload)) {
    return { verdict: "needs_migrated_fact", differences: [] };
  }

  const facts = stored.flatMap((fact) => timedFact(fact) ?? []);

  if (facts.length !== stored.length) {
    return {
      verdict: "fault",
      differences: [],
      detail: "a fact has a state that no category holds",
    };
  }

  const projected = replayByEventTime(vocabulary, row.kind, facts);
  const differences = compareRow(row, projected);

  if (differences.length === 0) return { verdict: "match", differences };

  if (onlyConfirmedLater(row, projected, differences)) {
    return { verdict: "confirmed_later", differences };
  }

  const arrived = replayByArrival(vocabulary, row.kind, facts);
  const arrivalDifferences = compareRow(row, arrived);

  if (arrivalDifferences.length === 0 || onlyConfirmedLater(row, arrived, arrivalDifferences)) {
    return { verdict: "event_time_order", differences };
  }

  const confirmed = replayByArrival(vocabulary, row.kind, facts, {
    factId: row.stateFactId,
    at: row.stateDeliveredAtExact,
  });

  return compareRow(row, confirmed).length === 0
    ? { verdict: "confirmation_not_in_facts", differences }
    : { verdict: "fault", differences: arrivalDifferences };
}

/** Check each row and each fact family of one user, in one snapshot. */
export async function checkFactReplay(userId: string): Promise<FactReplayResult[]> {
  const { rows, facts } = await db().transaction(
    async (tx) => ({
      rows: await tx
        .select({
          ...getTableColumns(integrationObjects),
          stateDeliveredAtExact: deliveryInstantOf(integrationObjects.stateDeliveredAt),
        })
        .from(integrationObjects)
        .where(eq(integrationObjects.userId, userId)),
      facts: await tx
        .select({
          id: observations.id,
          familyKey: observations.familyKey,
          supersedes: observations.supersedesObservationId,
          payload: observations.payload,
        })
        .from(observations)
        .where(
          and(
            eq(observations.userId, userId),
            eq(observations.source, "object_state"),
            eq(observations.kind, "fact"),
          ),
        ),
    }),
    // One snapshot, so a fold that commits between the two reads is not a difference.
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );

  const families = Map.groupBy(facts, (fact) => fact.familyKey);
  const results: FactReplayResult[] = [];

  for (const row of rows) {
    const familyKey = isObjectVocabulary(row.provider)
      ? rowIdentity(userId, row.provider, {
          thing: parseStoredThingKey(row),
          kind: row.kind,
          externalId: row.externalId,
        }).familyKey
      : null;

    const members = (familyKey !== null && families.get(familyKey)) || [];

    if (familyKey !== null) families.delete(familyKey);
    const chain = inChainOrder(members);
    const parsed = (chain ?? []).flatMap((fact) => parseStoredFact(fact) ?? []);

    results.push({
      objectId: row.id,
      familyKey,
      ...(chain && parsed.length === members.length
        ? checkRow(row, parsed)
        : {
            verdict: "fault",
            differences: [],
            detail: "the fact family has a broken chain or a payload that does not parse",
          }),
    });
  }

  for (const [familyKey, members] of families) {
    results.push({
      objectId: null,
      familyKey,
      verdict: "fault",
      differences: [],
      detail: `${members.length} facts with no row`,
    });
  }

  return results;
}
