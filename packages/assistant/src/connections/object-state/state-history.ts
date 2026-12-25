import type { ThingKey } from "@alfred/contracts/thing-key";
import type { ObjectVocabulary } from "@alfred/contracts";
import { db } from "@alfred/db";
import { observations } from "@alfred/db/schemas";
import { and, eq } from "drizzle-orm";
import { inChainOrder, isStateFact, parseStoredFact, stateSetBy } from "./facts";
import { attemptOf } from "./fold-rules";
import { rowIdentity } from "./row-identity";

/** One failure of a deploy target, in the times at which Alfred saw it. */
export interface DeployFailure {
  /** The first check that showed it. The failure is at this time or before it. */
  firstSeenAt: Date;
  /** The creation time of the first deployment that failed. The failure is after it. */
  createdAt: Date | null;
  /** The first check that showed a success after it. `null`: no success yet. */
  recoveredAt: Date | null;
}

export interface DeployHistory {
  /** The first check that showed the current status of the current deployment. */
  stateSince: Date | null;
  /** The newest failure. A new build does not end a failure. Only a success ends it. */
  failure: DeployFailure | null;
}

/**
 * The history of a deploy target, from the facts that set its state (ADR-0141 decision 1). A fact
 * that a guard refused is not in it. A repeated check adds nothing, so an old failure keeps its
 * first time (decision 8). A target from before the fact rows starts at its migrated fact.
 */
export async function readDeployHistory(
  userId: string,
  vocabulary: ObjectVocabulary,
  target: { thing: ThingKey; kind: string; externalId: string },
): Promise<DeployHistory> {
  const { familyKey } = rowIdentity(userId, vocabulary, target);

  const rows = await db()
    .select({
      id: observations.id,
      supersedes: observations.supersedesObservationId,
      payload: observations.payload,
    })
    .from(observations)
    .where(
      and(eq(observations.userId, userId), eq(observations.familyKey, familyKey), isStateFact()),
    );

  let current: string | null = null;
  let stateSince: Date | null = null;
  let failure = null as DeployFailure | null;

  for (const row of inChainOrder(rows) ?? []) {
    const fact = parseStoredFact(row);
    const state = fact && stateSetBy(fact.payload);

    if (!state?.observedAt) continue;

    const seenAt = new Date(state.observedAt);
    const attempt = attemptOf(state);
    const next = JSON.stringify([attempt?.id, state.nativeState]);

    if (next !== current) {
      current = next;
      stateSince = seenAt;
    }

    if (state.nativeState === "failure" && (failure === null || failure.recoveredAt !== null)) {
      failure = {
        firstSeenAt: seenAt,
        // A fact from before `attempt_created` has the creation time as its event time.
        createdAt: attempt?.createdAt ?? state.eventTime,
        recoveredAt: null,
      };
    } else if (state.nativeState === "success" && failure?.recoveredAt === null) {
      failure = { ...failure, recoveredAt: seenAt };
    }
  }

  return { stateSince, failure };
}
