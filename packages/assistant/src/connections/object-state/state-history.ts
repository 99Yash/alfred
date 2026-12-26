import {
  canonicalJson,
  type DeploymentStatus,
  type FactPayload,
  getStringPath,
  isDeploymentStatus,
  type ObjectVocabulary,
  type SourceIdentity,
} from "@alfred/contracts";
import type { ThingKey } from "@alfred/contracts/thing-key";
import { db } from "@alfred/db";
import { integrationObjects, observations } from "@alfred/db/schemas";
import { and, eq, inArray, sql } from "drizzle-orm";
import { alias, type AnyPgColumn } from "drizzle-orm/pg-core";
import { inChainOrder, isStateFact, parseStoredFact, stateSetBy } from "./facts";
import { attemptOf, type HeldState } from "./fold-rules";
import { rowIdentity } from "./row-identity";
import type { ObjectState } from "./store";

/** The history of a stored row, from the facts that set its state (ADR-0141 decision 1). */

/** One failure of a deploy target, in the times at which Alfred saw it. */
interface DeployFailure {
  /** The first check that showed it. The failure is at this time or before it. */
  firstSeenAt: Date;
  /** The creation time of the first deployment that failed. The failure is after it. */
  createdAt: Date | null;
  /** The word of the provider for it, for example `CRASHED`. `null` on a fact from before it. */
  providerStatus: string | null;
  /**
   * The success that ended it. `null`: no success yet. `afterFailure` is false when the check of the
   * success was before `firstSeenAt`: a slow read of a later deployment. Then the deploy recovered,
   * but no check dates it.
   */
  recovery: { checkedAt: Date; afterFailure: boolean } | null;
}

export interface DeployHistory {
  /** The state that the last check of the provider showed. */
  status: DeploymentStatus;
  attemptId: string;
  /** The creation time of this deployment. `null`: no check gave it. */
  attemptCreatedAt: Date | null;
  url: string | null;
  /** The first check that showed this status of this deployment. */
  since: Date;
  /** The last check that showed it. */
  checkedAt: Date;
  /** Each failure, oldest first. A new build does not end a failure. Only a success ends it. */
  failures: DeployFailure[];
  /** False when a stored fact is not readable: then an earlier failure can be missing or older. */
  complete: boolean;
}

/** What {@link rowIdentity} needs to find the facts of a row. */
interface HistoryTarget {
  thing: ThingKey | null;
  kind: string;
  externalId: string;
}

interface StateStep {
  fact: FactPayload;
  state: HeldState;
  seenAt: Date;
}

interface StoredHistory {
  /** The facts that set the state, in the order of their writes. A repeated check is left out. */
  steps: StateStep[];
  /** The fact that the row names. */
  current: StateStep | null;
  complete: boolean;
}

/**
 * True for a read that repeats the fact before it: the same source, state and attributes. It adds
 * only a check time, so its payload stays in the database and a long incident costs few payloads.
 */
function repeatsPredecessor(before: AnyPgColumn) {
  const own = observations.payload;

  return sql<boolean>`coalesce(
    ${own} ->> 'via' = 'read' and ${before} ->> 'via' = 'read'
    and jsonb_typeof(${own} -> 'result') = 'object' and jsonb_typeof(${before} -> 'result') = 'object'
    and ${own} -> 'source' = ${before} -> 'source'
    and ${own} -> 'nativeState' = ${before} -> 'nativeState'
    and ${own} -> 'attributes' = ${before} -> 'attributes', false)`;
}

/** One statement, so the current fact and the history of each row come from one snapshot. */
async function readHistories(
  userId: string,
  familyKeys: readonly string[],
): Promise<Map<string, StoredHistory>> {
  const histories = new Map<string, StoredHistory>();

  if (familyKeys.length === 0) return histories;

  const previous = alias(observations, "previous");
  const isCurrent = sql<boolean>`${integrationObjects.id} is not null`;
  const isRepeat = repeatsPredecessor(previous.payload);

  const rows = await db()
    .select({
      id: observations.id,
      familyKey: observations.familyKey,
      supersedes: observations.supersedesObservationId,
      isCurrent,
      isRepeat,
      payload: sql<unknown>`case when ${isRepeat} and not (${isCurrent}) then null else ${observations.payload} end`,
    })
    .from(observations)
    .leftJoin(
      previous,
      and(
        eq(previous.userId, observations.userId),
        eq(previous.familyKey, observations.familyKey),
        eq(previous.id, observations.supersedesObservationId),
      ),
    )
    .leftJoin(
      integrationObjects,
      and(
        eq(integrationObjects.stateFactId, observations.id),
        eq(integrationObjects.userId, observations.userId),
      ),
    )
    .where(
      and(
        eq(observations.userId, userId),
        inArray(observations.familyKey, [...familyKeys]),
        isStateFact(),
      ),
    );

  for (const [familyKey, members] of Map.groupBy(rows, (row) => row.familyKey)) {
    const chain = inChainOrder(members);
    // The order of a broken chain is not known, so only the fact that the row names is evidence.
    const ordered = chain ?? members.filter((row) => row.isCurrent);
    let steps: StateStep[] = [];
    let current: StateStep | null = null;
    let complete = chain !== null;

    for (const row of ordered) {
      if (row.isRepeat && !row.isCurrent) continue;

      const fact = parseStoredFact(row)?.payload;

      if (!fact) {
        // It can be a success or a failure, so do not join the facts on its two sides.
        steps = [];
        complete = false;
        continue;
      }

      const state = stateSetBy(fact);

      if (!state?.observedAt) continue;

      const step = { fact, state, seenAt: new Date(state.observedAt) };

      if (row.isCurrent) current = step;

      steps.push(step);
    }

    histories.set(familyKey, { steps, current, complete });
  }

  return histories;
}

/** The creation time that a fact itself gives. The merged state can hold one of another deployment. */
function ownCreationTime(fact: FactPayload): Date | null {
  const own = attemptOf(fact)?.createdAt;

  if (own) return own;

  // A read from before `attempt_created` has the creation time as its event time.
  return fact.via === "read" && fact.eventTime !== null ? new Date(fact.eventTime) : null;
}

/**
 * The creation time of each deployment, from any check of it. A check from before `attempt_created`
 * can give none, and a later check of the same deployment then gives it.
 */
function creationTimes(steps: readonly StateStep[]): ReadonlyMap<string, Date> {
  const times = new Map<string, Date>();

  for (const { fact } of steps) {
    const id = attemptOf(fact)?.id;
    const createdAt = ownCreationTime(fact);

    if (id !== undefined && createdAt) times.set(id, createdAt);
  }

  return times;
}

function deployHistoryOf(
  { steps, current, complete }: StoredHistory,
  source: SourceIdentity,
): DeployHistory | null {
  const provider = canonicalJson(source);
  const fromProvider = ({ fact }: StateStep) => canonicalJson(fact.source) === provider;

  // Another source set the state after the last check, so no check proves the current state.
  if (!current || !fromProvider(current)) return null;

  const status = current.state.nativeState;
  const attemptId = attemptOf(current.fact)?.id;

  if (!isDeploymentStatus(status) || attemptId === undefined) return null;

  const checks = steps.filter(fromProvider);
  const createdAtOf = creationTimes(checks);
  const failures: DeployFailure[] = [];
  let run: string | null = null;
  let since = current.seenAt;

  for (const { fact, state, seenAt } of checks) {
    const checkedId = attemptOf(fact)?.id;
    const next = JSON.stringify([checkedId, state.nativeState]);

    if (next !== run) {
      run = next;
      since = seenAt;
    }

    const last = failures.at(-1);
    const open = last?.recovery === null ? last : null;

    if (state.nativeState === "failure" && !open) {
      failures.push({
        firstSeenAt: seenAt,
        createdAt:
          checkedId === undefined ? ownCreationTime(fact) : (createdAtOf.get(checkedId) ?? null),
        providerStatus: getStringPath(fact.attributes, "provider_status") ?? null,
        recovery: null,
      });
    } else if (state.nativeState === "success" && open) {
      open.recovery = { checkedAt: seenAt, afterFailure: seenAt >= open.firstSeenAt };
    }
  }

  return {
    status,
    attemptId,
    attemptCreatedAt: createdAtOf.get(attemptId) ?? null,
    url: current.fact.url,
    since,
    checkedAt: current.seenAt,
    failures,
    complete,
  };
}

/**
 * The history of each deploy target, from the checks of its provider (`source`). A relayed event is
 * a pointer, not a check, so it is no evidence here (ADR-0141 decision 9). A fact that a guard
 * refused is not in it. A target with no entry has no current state that a check proves.
 */
export async function readDeployHistories<T extends HistoryTarget>(
  userId: string,
  vocabulary: ObjectVocabulary,
  source: SourceIdentity,
  targets: readonly T[],
): Promise<ReadonlyMap<T, DeployHistory>> {
  const familyOf = (target: T) => rowIdentity(userId, vocabulary, target).familyKey;
  const stored = await readHistories(userId, targets.map(familyOf));
  const histories = new Map<T, DeployHistory>();

  for (const target of targets) {
    const history = stored.get(familyOf(target));
    const deploy = history ? deployHistoryOf(history, source) : null;

    if (deploy) histories.set(target, deploy);
  }

  return histories;
}

/**
 * When each row got its current state category, by object id: the provider time, else the first
 * receipt or check that showed the category. A repeated check does not move it, but it moves
 * `stateDeliveredAt`.
 */
export async function readStateChangeTimes(
  userId: string,
  states: readonly ObjectState[],
): Promise<ReadonlyMap<string, Date>> {
  const times = new Map<string, Date>();
  const families = new Map<string, ObjectState>();

  for (const state of states) {
    if (state.providerEventAt) times.set(state.objectId, state.providerEventAt);
    else families.set(rowIdentity(userId, state.vocabulary, state).familyKey, state);
  }

  const histories = await readHistories(userId, [...families.keys()]);

  for (const [familyKey, { objectId, stateCategory, stateDeliveredAt }] of families) {
    const steps = histories.get(familyKey)?.steps ?? [];
    const before = steps.findLastIndex(({ state }) => state.stateCategory !== stateCategory);
    const at = steps[before + 1]?.seenAt ?? stateDeliveredAt;

    if (at) times.set(objectId, at);
  }

  return times;
}
