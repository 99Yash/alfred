import {
  type FactPayload,
  canonicalJson,
  getObjectDef,
  isObjectVocabulary,
  type ObjectVocabulary,
} from "@alfred/contracts";
import { db } from "@alfred/db";
import { integrationObjects, observations } from "@alfred/db/schemas";
import { and, eq, getTableColumns } from "drizzle-orm";
import { deliveryInstantOf } from "./delivery-instant";
import {
  type ExactObjectRow,
  factClocks,
  isStateFact,
  type FieldDifference,
  heldStateOf,
  inChainOrder,
  parseStoredFact,
  rowDifferences,
  stateSetBy,
  type StoredFact,
} from "./facts";
import {
  attemptOf,
  type HeldState,
  isNewerStatement,
  leavesFinalState,
  mergeStatement,
} from "./fold-rules";
import { storedRowFamilyKey } from "./row-identity";

/**
 * The replay check of ADR-0122 slice 2: rebuild each `integration_objects` row from its facts, and
 * compare. It writes nothing.
 *
 * It makes three checks, and one never hides another. The row must hold the state that its fact
 * recorded. The arrival replay, in the order and with the guards of the store, must give the row.
 * The event-time replay is the order of ADR-0141 decision 8, the order of the later projection.
 */

export const FACT_REPLAY_VERDICTS = [
  /** The arrival replay and the event-time replay both give the row. */
  "match",
  /** The arrival replay gives the row. Only the order of decision 8 changes it. Intended. */
  "event_time_order",
  /** The row has no fact, or an older server changed it after its fact. Repair it. */
  "needs_migrated_fact",
  /** The facts do not give the row, and no write of an older server explains it. */
  "fault",
] as const;

type FactReplayVerdict = (typeof FACT_REPLAY_VERDICTS)[number];

export interface FactReplayResult {
  /** `null`: a fact family that no row holds. */
  objectId: string | null;
  familyKey: string | null;
  verdict: FactReplayVerdict;
  /** Each field that differs: the stored value, then the value that the facts give. */
  differences: FieldDifference[];
  detail?: string;
}

interface ProjectedRow {
  state: HeldState;
  fact: StoredFact;
}

interface TimedFact extends StoredFact {
  statement: HeldState;
}

function categoryOf(
  vocabulary: ObjectVocabulary,
  kind: string,
  nativeState: string | null,
): string | null {
  return nativeState === null ? null : getObjectDef(vocabulary).normalize(kind, nativeState);
}

function timedFact(vocabulary: ObjectVocabulary, fact: StoredFact): TimedFact | null {
  const { payload } = fact;

  const stateCategory =
    payload.via === "migrated"
      ? payload.stateCategory
      : categoryOf(vocabulary, payload.object.kind, payload.nativeState);

  if (stateCategory === null) return null;

  const { nativeState, title, url, repo, attributes } = payload;

  return {
    ...fact,
    statement: { stateCategory, nativeState, title, url, repo, attributes, ...factClocks(payload) },
  };
}

function microsecondText(time: Date): string {
  return `${time.toISOString().slice(0, -1)}000Z`;
}

/**
 * The creation time of each deployment that the facts name, where one gives it. A target fact from
 * before `attempt_created` has the creation time as its event time. The latest one applies, because
 * a migrated row can hold the time of an earlier deployment.
 */
function creationTimes(facts: readonly TimedFact[]): Map<string, string> {
  const created = new Map<string, string>();

  for (const { statement } of facts) {
    const attempt = attemptOf(statement);
    const time = attempt?.createdAt ?? statement.eventTime;

    if (!attempt || !time) continue;

    const text = microsecondText(time);

    if (text > (created.get(attempt.id) ?? "")) created.set(attempt.id, text);
  }

  return created;
}

function compareText(a: string, b: string): number {
  return a === b ? 0 : a < b ? -1 : 1;
}

/**
 * The order of decision 8, and it is total. A fact with no deployment has its event time, else
 * `observedAt`. A deployment that a known later one superseded comes first, by its creation time.
 * The newest known deployment and each one with no known creation time follow, by `observedAt`: a
 * comparison of two at a time can give a cycle when one creation time is unknown. The newer read
 * then breaks a tie, and then the receipt sequence does: `toSorted` is stable.
 */
function inEventTimeOrder(facts: readonly TimedFact[]): TimedFact[] {
  const created = creationTimes(facts);
  const newest = [...created.values()].toSorted(compareText).at(-1) ?? "";

  const keyOf = ({ statement }: TimedFact): [superseded: string, time: string] => {
    const attempt = attemptOf(statement);
    const seen = statement.observedAt ?? "";

    if (!attempt) return ["", statement.eventTime ? microsecondText(statement.eventTime) : seen];

    const start = created.get(attempt.id);

    // "~" sorts after each instant.
    return [start !== undefined && start < newest ? start : "~", seen];
  };

  return facts.toSorted((a, b) => {
    const [aStart, aTime] = keyOf(a);
    const [bStart, bTime] = keyOf(b);

    return (
      compareText(aStart, bStart) ||
      compareText(aTime, bTime) ||
      compareText(a.statement.observedAt ?? "", b.statement.observedAt ?? "")
    );
  });
}

function replayByEventTime(
  vocabulary: ObjectVocabulary,
  kind: string,
  facts: readonly TimedFact[],
): ProjectedRow | null {
  let row: ProjectedRow | null = null;

  for (const fact of inEventTimeOrder(facts)) {
    if (row && leavesFinalState(vocabulary, kind, row.state, fact.statement)) continue;
    row = { state: mergeStatement(row ? row.state : null, fact.statement), fact };
  }

  return row;
}

/** The fold of the store over the facts in the order of their writes. */
function replayByArrival(
  vocabulary: ObjectVocabulary,
  kind: string,
  facts: readonly TimedFact[],
): ProjectedRow | null {
  let row: ProjectedRow | null = null;

  for (const fact of facts) {
    const { statement } = fact;

    if (fact.payload.via === "migrated") {
      // A copy of the whole row, so it replaces the state that the facts before it gave.
      row = { state: statement, fact };
    } else if (
      !row ||
      (isNewerStatement(row.state, statement) &&
        !leavesFinalState(vocabulary, kind, row.state, statement))
    ) {
      row = { state: mergeStatement(row ? row.state : null, statement), fact };
    }
  }

  return row;
}

/** Each field in which the row differs from a replay, with the fact that each side names. */
function replayDifferences(row: ExactObjectRow, projected: ProjectedRow | null): FieldDifference[] {
  if (!projected) return [{ field: "stateFactId", stored: row.stateFactId, replayed: null }];

  const { fact, state } = projected;
  const differences = rowDifferences(row, state, fact.payload);

  return row.stateFactId === fact.id
    ? differences
    : [...differences, { field: "stateFactId", stored: row.stateFactId, replayed: fact.id }];
}

/** A row keeps the thing key and the reference of its first fact, also after a rename. */
function identityDifferences(row: ExactObjectRow, root: FactPayload): FieldDifference[] {
  const thing = row.domain === null ? null : { domain: row.domain, key: row.key };
  const object = { vocabulary: row.provider, kind: row.kind, externalId: row.externalId };

  return [
    { field: "thing", stored: thing, replayed: root.thing },
    { field: "object", stored: object, replayed: root.object },
  ].filter(({ stored, replayed }) => canonicalJson(stored) !== canonicalJson(replayed));
}

/**
 * True when an older server can have changed the row after its fact. That server has the same
 * guards, so it cannot move a time back or leave a final state, and each of its writes brings a
 * new time.
 */
function olderServerCanWrite(
  vocabulary: ObjectVocabulary,
  kind: string,
  state: HeldState,
  row: HeldState,
): boolean {
  const sameTimes =
    state.observedAt === row.observedAt && state.eventTime?.getTime() === row.eventTime?.getTime();

  return (
    !sameTimes &&
    isNewerStatement(state, row) &&
    !leavesFinalState(vocabulary, kind, state, row) &&
    categoryOf(vocabulary, kind, row.nativeState) === row.stateCategory
  );
}

/** `stored` is the whole family of the row, from its root. */
function checkRow(
  row: ExactObjectRow,
  stored: readonly StoredFact[],
): Omit<FactReplayResult, "objectId" | "familyKey"> {
  const vocabulary = row.provider;

  if (!isObjectVocabulary(vocabulary)) {
    return { verdict: "fault", differences: [], detail: `unknown vocabulary ${vocabulary}` };
  }

  const [root] = stored;
  const identity = root ? identityDifferences(row, root.payload) : [];

  if (identity.length > 0) {
    return { verdict: "fault", differences: identity, detail: "the row lost its first identity" };
  }

  const stateFact = stored.find((fact) => fact.id === row.stateFactId);
  const state = stateFact ? stateSetBy(stateFact.payload) : null;

  if (!stateFact || !state) {
    return {
      verdict: "needs_migrated_fact",
      differences: [],
      detail: "the row names no fact of its family that set a state",
    };
  }

  const changed = rowDifferences(row, state, stateFact.payload);

  if (changed.length > 0) {
    return olderServerCanWrite(vocabulary, row.kind, state, heldStateOf(row))
      ? { verdict: "needs_migrated_fact", differences: changed }
      : { verdict: "fault", differences: changed, detail: "no write of a server gives this row" };
  }

  const facts = stored.flatMap((fact) => timedFact(vocabulary, fact) ?? []);

  if (facts.length !== stored.length) {
    return {
      verdict: "fault",
      differences: [],
      detail: "a fact has a state that no category holds",
    };
  }

  const arrival = replayDifferences(row, replayByArrival(vocabulary, row.kind, facts));

  if (arrival.length > 0) return { verdict: "fault", differences: arrival };

  const eventTime = replayDifferences(row, replayByEventTime(vocabulary, row.kind, facts));

  return eventTime.length > 0
    ? { verdict: "event_time_order", differences: eventTime }
    : { verdict: "match", differences: [] };
}

/** Each user that has a row or a fact, so a family with no row is not missed. */
export async function listFactReplayUsers(): Promise<string[]> {
  const users = await db()
    .select({ id: integrationObjects.userId })
    .from(integrationObjects)
    .union(db().select({ id: observations.userId }).from(observations).where(isStateFact()));

  return users.map(({ id }) => id).toSorted(compareText);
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
        .where(and(eq(observations.userId, userId), isStateFact())),
    }),
    // One snapshot, so a fold that commits between the two reads is not a difference.
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );

  const families = Map.groupBy(facts, (fact) => fact.familyKey);
  const results: FactReplayResult[] = [];

  for (const row of rows) {
    const familyKey = storedRowFamilyKey(row);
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
