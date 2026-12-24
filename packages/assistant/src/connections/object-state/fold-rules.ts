import { isAbsorbingState, type JsonObject, type ObjectVocabulary } from "@alfred/contracts";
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

/**
 * Recency (#1093, #1200). The provider clock orders two facts only when both carry a provider time,
 * and the receipt clock at microsecond precision breaks a tie. When either side has no provider
 * time, the receipt clock alone orders them, so the guard never compares two clocks. Thus a read
 * with a provider time does not beat a later webhook with none. `>=`, not `>`: of two statements
 * with one time, the later fold wins. A retried fold of one receipt does not get here.
 */
export function isNewerStatement(
  held: Pick<HeldState, "observedAt" | "eventTime">,
  next: Pick<HeldState, "observedAt" | "eventTime">,
): boolean {
  const receiptIsNewer =
    held.observedAt === null || (next.observedAt !== null && next.observedAt >= held.observedAt);

  if (next.eventTime === null || held.eventTime === null) return receiptIsNewer;

  const difference = next.eventTime.getTime() - held.eventTime.getTime();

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

  return {
    stateCategory: next.stateCategory,
    nativeState: next.nativeState,
    title: next.title ?? held.title,
    url: next.url ?? held.url,
    repo: next.repo ?? held.repo,
    attributes: { ...held.attributes, ...next.attributes },
    observedAt: next.observedAt,
    // `eventTime` stays with the native state that it timed. A fact with no provider time that sets
    // a new native state clears it, and one that keeps the state keeps it.
    eventTime: next.eventTime ?? (next.nativeState === held.nativeState ? held.eventTime : null),
  };
}
