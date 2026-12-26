import {
  getStringPath,
  isAbsorbingState,
  type JsonObject,
  type ObjectVocabulary,
} from "@alfred/contracts";
import type { DeliveryInstant } from "./delivery-instant";

/**
 * The guards and the merge of the fold. Pure. The store and the fact replay both use them, so a
 * replay in arrival order shows a fault of the store, not a second copy of its rules.
 */

/** The state part of a row. */
export interface HeldState {
  stateCategory: string;
  nativeState: string | null;
  title: string | null;
  url: string | null;
  repo: string | null;
  attributes: JsonObject;
  /** `state_delivered_at` at microsecond precision. */
  observedAt: DeliveryInstant | null;
  /** `provider_event_at`. */
  eventTime: Date | null;
}

/** The deployment that a state is about. `createdAt` is `null` when no read gave its creation time. */
interface DeploymentAttempt {
  id: string;
  createdAt: Date | null;
}

/**
 * The attribute that orders the attempts of one target. The id is with the time, because attributes
 * merge: after a push for another attempt, the id does not match and the time does not apply. After
 * a push for the same attempt, it still applies.
 */
export function attemptCreatedAttribute(id: string, createdAt: Date | null): JsonObject {
  return createdAt
    ? { attempt_created: { deployment_id: id, created_at: createdAt.toISOString() } }
    : {};
}

/** `null` for a state that names no deployment. */
export function attemptOf({ attributes }: Pick<HeldState, "attributes">): DeploymentAttempt | null {
  const id = getStringPath(attributes, "deployment_id");

  if (id === undefined) return null;

  const createdAt = getStringPath(attributes, "attempt_created", "created_at");
  const named = getStringPath(attributes, "attempt_created", "deployment_id") === id;

  return { id, createdAt: named && createdAt !== undefined ? new Date(createdAt) : null };
}

/**
 * The two times that order a statement against the held state. A creation time orders two attempts of
 * one target (ADR-0141 decision 8). It says nothing about two statements on one attempt, so the
 * receipt clock orders those.
 *
 * Before `attempt_created`, a target held the creation time as its event time. Two statements from
 * then keep the rule of then, so old facts replay to the state that they gave. When only `next` has
 * the attribute, the held event time does not apply: `mergeStatement` can keep it from an earlier
 * deployment, so no one can say which deployment it dates. Then the receipt clock orders the two.
 */
function orderTimes(held: StatementOrder, next: StatementOrder): [Date | null, Date | null] {
  const nextAttempt = attemptOf(next);

  if (!nextAttempt?.createdAt) return [held.eventTime, next.eventTime];

  const heldAttempt = attemptOf(held);

  if (heldAttempt?.id === nextAttempt.id) return [null, null];

  return [heldAttempt?.createdAt ?? null, nextAttempt.createdAt];
}

type StatementOrder = Pick<HeldState, "observedAt" | "eventTime" | "attributes">;

/**
 * Recency (#1093, #1200). The provider clock orders two facts only when both carry a provider time,
 * and the receipt clock at microsecond precision breaks a tie. When either side has no provider
 * time, the receipt clock alone orders them, so the guard never compares two clocks. Thus a read
 * with a provider time does not beat a later webhook with none. `>=`, not `>`: of two statements
 * with one time, the later fold wins. A retried fold of one receipt does not get here.
 * `orderTimes` gives the provider times; for two attempts of one target they are creation times.
 */
export function isNewerStatement(held: StatementOrder, next: StatementOrder): boolean {
  const receiptIsNewer =
    held.observedAt === null || (next.observedAt !== null && next.observedAt >= held.observedAt);

  const [heldTime, nextTime] = orderTimes(held, next);

  if (nextTime === null || heldTime === null) return receiptIsNewer;

  const difference = nextTime.getTime() - heldTime.getTime();

  return difference > 0 || (difference === 0 && receiptIsNewer);
}

/** The kind declares which states are final. CI runs and deploys declare none (#1093). */
export function leavesFinalState(
  vocabulary: ObjectVocabulary,
  kind: string,
  held: Pick<HeldState, "stateCategory">,
  next: Pick<HeldState, "stateCategory">,
): boolean {
  return (
    next.stateCategory !== held.stateCategory &&
    isAbsorbingState(vocabulary, kind, held.stateCategory)
  );
}

/** The state after an accepted statement. A field that the statement does not name stays. */
export function mergeStatement(held: HeldState | null, next: HeldState): HeldState {
  if (!held) return next;

  // `eventTime` stays with the native state that it timed. A fact with no provider time that sets a
  // new native state clears it, and one that keeps the state keeps it. A statement with the creation
  // time of its attempt also clears it: an older row holds a creation time there.
  const keepsEventTime = next.nativeState === held.nativeState && !attemptOf(next)?.createdAt;

  return {
    stateCategory: next.stateCategory,
    nativeState: next.nativeState,
    title: next.title ?? held.title,
    url: next.url ?? held.url,
    repo: next.repo ?? held.repo,
    attributes: { ...held.attributes, ...next.attributes },
    observedAt: next.observedAt,
    eventTime: next.eventTime ?? (keepsEventTime ? held.eventTime : null),
  };
}
