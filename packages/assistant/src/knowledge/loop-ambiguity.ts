import { isAbsorbingState, type ObjectVocabulary } from "@alfred/contracts";
import { logger } from "@alfred/logging";
import {
  readActivityCoverage,
  type ActivityCoverage,
  type ObjectState,
} from "@alfred/assistant/connections";
import { factTime, type LoopThing } from "./loop-set";
import { readObservationFamilyHeads } from "@alfred/assistant/observations";

/** The ambiguity rule of `verifyLoops` (ADR-0120 decision 5): which things need a live read. */

/** The things that need a live read, and the things that a read of this run already set. */
export interface Ambiguity {
  /** Cases 1 to 3 of decision 5. */
  ambiguous: Set<LoopThing>;
  /**
   * The state came from a fact that reached the store after `clock`, for example from the approved
   * MCP health read or the verified pull just before `verifyLoops`. That is a live read of this
   * run, so it needs no second read. Only a pull writes a Railway target or an MCP health row. A
   * GitHub webhook that arrives in the same seconds is also a fresh provider fact.
   */
  readThisRun: Set<LoopThing>;
}

/**
 * Decision 5: the things whose stored state is ambiguous. An absorbing state is never ambiguous: no
 * later fact can move it. The three cases: no row, a mail newer than the fact, a blind source.
 */
export async function findAmbiguous(args: {
  userId: string;
  clock: Date;
  things: readonly LoopThing[];
}): Promise<Ambiguity> {
  const ambiguous = new Set<LoopThing>();
  const readThisRun = new Set<LoopThing>();
  const blindCheck: { thing: LoopThing; state: ObjectState; at: Date }[] = [];

  for (const thing of args.things) {
    const { state } = thing;

    // Case 3.
    if (state === null) {
      ambiguous.add(thing);
      continue;
    }

    // The read came after each mail of the window and leaves no time for a gap, so no case applies.
    if (state.stateDeliveredAt !== null && state.stateDeliveredAt >= args.clock) {
      readThisRun.add(thing);
      continue;
    }

    if (isAbsorbingState(state.vocabulary, state.kind, state.stateCategory)) continue;

    const at = factTime(state);

    // Case 1. A state with no time cannot be older than nothing, so it is read.
    if (at === null || (thing.newestMailAt !== null && thing.newestMailAt > at)) {
      ambiguous.add(thing);
      continue;
    }

    // Case 2. A provider with no activity source has no `live` entry, so it is always blind.
    blindCheck.push({ thing, state, at });
  }

  if (blindCheck.length === 0) return { ambiguous, readThisRun };

  const oldest = blindCheck.reduce((min, { at }) => (at < min ? at : min), args.clock);
  const coverage = await readCoverage(args.userId, { start: oldest, end: args.clock }, args.clock);

  for (const { thing, state, at } of blindCheck) {
    if (isBlindAfter(coverage, state.vocabulary, at)) ambiguous.add(thing);
  }

  return { ambiguous, readThisRun };
}

/** The coverage entries, or `null` when the read faulted: then each source counts as blind. */
async function readCoverage(
  userId: string,
  window: { start: Date; end: Date },
  clock: Date,
): Promise<readonly ActivityCoverage[] | null> {
  try {
    const read = await readActivityCoverage({
      userId,
      window,
      clock,
      readFamilyHeads: readObservationFamilyHeads,
    });

    return read.entries;
  } catch (err) {
    logger.warn({ err, userId }, "[loops] coverage read failed; covered things count as blind");

    return null;
  }
}

/**
 * Case 2: the coverage of the source is not `live` between the fact and now. A silent gap that
 * ended before the fact does not matter. Every other failure makes the whole window blind. A
 * vocabulary with no activity source (Railway, Vercel, MCP) has no entry or a `no_record` entry, so
 * it is always blind. The coverage is read for the slug of the vocabulary, not for the row's
 * `source`: a Vercel row that GitHub relayed is not covered by the GitHub activity record.
 */
function isBlindAfter(
  coverage: readonly ActivityCoverage[] | null,
  vocabulary: ObjectVocabulary,
  at: Date,
): boolean {
  const entry = coverage?.find(
    (candidate) => candidate.source.kind === "integration" && candidate.source.slug === vocabulary,
  );

  if (!entry) return true;

  if (entry.state === "live") return false;

  const { failure } = entry;

  if (failure.cause !== "silent") return true;

  if ("gap" in failure) return true;

  return failure.gaps.some((gap) => gap.to > at);
}
