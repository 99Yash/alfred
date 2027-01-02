import {
  canonicalJson,
  type DeploymentStatus,
  type IntegrationActivityItem,
  type ObjectVocabulary,
  type SourceAccount,
  type SourceIdentity,
} from "@alfred/contracts";
import type { ThingKey } from "@alfred/contracts/thing-key";
import { logger } from "@alfred/logging";
import {
  type DeployHistory,
  readDeployHistories,
  deliveryInstantNow,
  objectStateStore,
  type DeliveryInstant,
  type ObjectState,
  type VerifiedPullEvent,
  type VerifiedPullReading,
} from "../object-state";

/**
 * The verified pull (#1094, #1192; ADR-0062 amendment 2026-09-20).
 * A failure-only provider mails failures but not recoveries, so read current state at gather time.
 * The read folds through the same store guards as a push.
 * It is a deterministic read over a user grant, so no approval step applies.
 */

// The reading is part of the fold input, so `object-state` owns it.
export type { VerifiedPullReading };

/** The reading of one provider's pull event. A Vercel reading also names its project. */
type PullReadingOf<E extends VerifiedPullEvent> = E["payload"]["reading"];

/**
 * One read's result. `absent`: every read succeeded and none held the target. `unreadable`: the read
 * succeeded, but the newest deployment has a state that proves nothing to this build, so an older
 * deployment is not the current state. `null`: a fault. None proves a state, and only `absent`
 * counts toward demotion.
 *
 * A provider that shares one request between targets sets `requestedAt`, the instant just before
 * that request, because a reused result is not a new check (ADR-0141 decision 8).
 */
export type VerifiedPullRead<Reading extends VerifiedPullReading = VerifiedPullReading> =
  | (Reading & { requestedAt?: DeliveryInstant })
  | "absent"
  | "unreadable"
  | null;

/** True for a read that proved a state. */
export function provesState<Reading extends VerifiedPullReading>(
  read: VerifiedPullRead<Reading>,
): read is Reading & { requestedAt?: DeliveryInstant } {
  return read !== null && read !== "absent" && read !== "unreadable";
}

export interface VerifiedPullTriggerItem {
  subject?: string | null;
  from?: string | null;
  snippet?: string | null;
}

/** How a user recognizes a deploy target. `environment` is apart, so a clipped name keeps it. */
interface DeployTargetLabel {
  name: string;
  environment: string | null;
}

/** One deploy target that this pull proved, for the briefing. */
interface VerifiedDeploy extends DeployTargetLabel, DeployHistory {
  targetKey: string;
}

/**
 * One target of the pull. `confirmed`: a check proved its state. `inconclusive`: the read ran, but
 * it proves no state. `faulted`: the read failed, so the briefing cannot see the target.
 */
export type VerifiedPullItem =
  | { check: "confirmed"; item: IntegrationActivityItem; deploy: VerifiedDeploy }
  | { check: "inconclusive" | "faulted" };

/**
 * One pull's result. `read`: the pull ran, and `items` can be empty. `failed`: the pull faulted
 * before it produced its lines, so an empty list does not prove that nothing changed.
 */
export type VerifiedPullOutcome =
  | { vocabulary: ObjectVocabulary; status: "read"; items: VerifiedPullItem[] }
  | { vocabulary: ObjectVocabulary; status: "failed" };

export interface VerifiedPullResult<Target, Names> {
  target: Target;
  targetId: string;
  names: Names | null;
  /** The row's state after the fold, which the briefing prints. */
  status: DeploymentStatus | null;
  /**
   * `duplicate`: this attempt already folded, and the row agrees. `stale`: the recency guard refused
   * the fold, and the fields show the row. `inconclusive` and `faulted`: no read proved the target.
   */
  outcome: "applied" | "duplicate" | "stale" | "inconclusive" | "faulted";
  attemptId: string | null;
  url: string | null;
  /** The first check that showed this status (ISO). `null` when no read proved the target. */
  occurredAt: string | null;
  deploy: VerifiedDeploy | null;
}

/**
 * A target that a relayed event names (ADR-0141 decision 9). The event is a pointer: it asks for a
 * check, and it proves no state.
 */
export interface VerifiedPullPointer<Target> {
  target: Target;
  /** The delivery of the newest event that names the target. */
  deliveredAt: Date;
}

/** One provider's half of the verified pull. `Session` is opaque to the driver. */
export interface VerifiedPullProvider<E extends VerifiedPullEvent, Target, Session, Names> {
  /**
   * The vocabulary of the target rows. Tied to the minted member, so a Railway minter cannot fill a
   * Vercel event.
   */
  vocabulary: E["provider"];
  /** The connection that reads the target, so each fact of the read names its source. */
  source: SourceIdentity;
  targetKind: string;
  attemptKeyKind: string;
  /**
   * Only triggers a read, never asserts a state. `null` for a provider whose relayed events point
   * at every failure, so a mail adds nothing.
   */
  digestSignalsFailure: ((items: readonly VerifiedPullTriggerItem[]) => boolean) | null;
  /**
   * The targets that recent relayed events name, the most urgent first. `null` for a provider with
   * no relay.
   */
  readPointers: ((userId: string) => Promise<VerifiedPullPointer<Target>[]>) | null;
  /** `null` for a row this build did not write. */
  targetFromRow(row: ObjectState): Target | null;
  /** Display and name lookup only. A repository can serve more than one project. */
  canonicalTargetId(target: Target): string | null;
  /** Same project-scoped key the reducer writes, including on bootstrap. */
  targetThing(target: Target): ThingKey | null;
  /** Bootstrap targets before any row exists. */
  discoverTargets(userId: string, limit: number): Promise<Target[]>;
  /** The session keeps `signal` for each of its calls. */
  openSession(userId: string, signal: AbortSignal | undefined): Promise<Session | null>;
  /** The account that the session reads through, so each fact of the read names it. */
  accountOf(session: Session): SourceAccount;
  /** Display names only, never identity. */
  resolveNames(session: Session): Promise<Map<string, Names>>;
  readStatus(session: Session, target: Target): Promise<VerifiedPullRead<PullReadingOf<E>>>;
  mintReceipt(target: Target, reading: PullReadingOf<E>, names: Names | null): E;
  labelOf(target: Target, names: Names | null): DeployTargetLabel;
  toActivityItem(result: VerifiedPullResult<Target, Names>): IntegrationActivityItem;
}

/** The verdict half of an activity line. The provider adds the rest. */
export interface VerifiedPullVerdict extends Pick<
  IntegrationActivityItem,
  "status" | "severity" | "occurredAt" | "url"
> {
  word: string;
}

const VERDICT_BY_STATUS = {
  success: { word: "succeeded", status: "succeeded", severity: "info" },
  failure: { word: "failed", status: "failed", severity: "warning" },
  pending: { word: "pending", status: "open", severity: "info" },
} as const satisfies Record<
  DeploymentStatus,
  Pick<VerifiedPullVerdict, "word" | "status" | "severity">
>;

const UNVERIFIED_VERDICT = {
  word: "unverified",
  status: "needs_attention",
  severity: "info",
} as const satisfies Pick<VerifiedPullVerdict, "word" | "status" | "severity">;

export function verifiedPullVerdict<Target, Names>(
  result: VerifiedPullResult<Target, Names>,
): VerifiedPullVerdict {
  return {
    ...(result.status ? VERDICT_BY_STATUS[result.status] : UNVERIFIED_VERDICT),
    occurredAt: result.occurredAt ?? new Date().toISOString(),
    ...(result.url && result.url.startsWith("https://") ? { url: result.url } : {}),
  };
}

export interface VerifiedPull {
  vocabulary: ObjectVocabulary;
  gather(args: {
    userId: string;
    digestItems: readonly VerifiedPullTriggerItem[];
  }): Promise<VerifiedPullOutcome>;
}

export const MAX_VERIFIED_PULL_TARGETS = 5;

/**
 * Pointed targets that one gather checks, apart from the rotation, so new deployments never take the
 * slot of a failed row. The rest wait for the next gather.
 */
const MAX_POINTED_TARGETS = 25;

/**
 * Absent reads in a row before the rotation skips a row. Old previews fall out of the provider's
 * deployment list and can never be read again, so without this they fill the slots.
 */
const DEMOTE_AFTER_ABSENT_READS = 3;

/** One read of a target, and the instant just before its request went out. */
interface VerifiedPullTimedRead<Reading extends VerifiedPullReading> {
  reading: VerifiedPullRead<Reading>;
  readAt: DeliveryInstant;
}

/** An open session of one provider. `read` never throws: a fault is a `null` reading. */
export interface VerifiedPullSession<Target, Session, Reading extends VerifiedPullReading> {
  session: Session;
  /** The account that the session reads through (ADR-0141 decision 1). */
  account: SourceAccount;
  read(target: Target, targetId: string): Promise<VerifiedPullTimedRead<Reading>>;
}

/**
 * Open one session of a provider for a set of reads. `null`: no grant, a refused grant, or a
 * fault. The gather pull and the loop verifier (`loop-verifiers.ts`) read through it.
 */
export async function openVerifiedPullSession<E extends VerifiedPullEvent, Target, Session, Names>(
  source: VerifiedPullProvider<E, Target, Session, Names>,
  userId: string,
  signal: AbortSignal | undefined,
): Promise<VerifiedPullSession<Target, Session, PullReadingOf<E>> | null> {
  const session = await source.openSession(userId, signal).catch((err: unknown) => {
    logger.warn({ err, provider: source.vocabulary }, "[verified-pull] session open failed");

    return null;
  });

  if (session === null) return null;

  return {
    session,
    account: source.accountOf(session),
    async read(target, targetId) {
      const calledAt = deliveryInstantNow();

      const reading = await source.readStatus(session, target).catch((err: unknown) => {
        logger.warn({ err, provider: source.vocabulary, targetId }, "[verified-pull] read failed");

        return null;
      });

      if (!provesState(reading)) return { reading, readAt: calledAt };

      return { reading, readAt: reading.requestedAt ?? calledAt };
    },
  };
}

/** A target that no read proved: no status, no attempt. */
function unverifiedResult<Target, Names>(
  target: Target,
  targetId: string,
  names: Names | null,
  outcome: "inconclusive" | "faulted",
): VerifiedPullResult<Target, Names> {
  return {
    target,
    targetId,
    names,
    status: null,
    outcome,
    attemptId: null,
    url: null,
    occurredAt: null,
    deploy: null,
  };
}

/**
 * Read and fold each target. Every proved read folds, and the store decides what it changes, so the
 * facts keep each confirmation and its source. `duplicate` is only a label on the result. The
 * verdict comes from the stored facts, so a stale read that lost never prints.
 */
async function pullVerifiedTargets<E extends VerifiedPullEvent, Target, Session, Names>(
  source: VerifiedPullProvider<E, Target, Session, Names>,
  userId: string,
  targets: readonly Target[],
): Promise<VerifiedPullResult<Target, Names>[]> {
  // The gather has no caller signal yet; each request keeps its own transport timeout.
  const opened = await openVerifiedPullSession(source, userId, undefined);

  // No session reads nothing, so each target is a fault, as a `null` reading is.
  if (opened === null) {
    return targets.map((target) =>
      unverifiedResult<Target, Names>(
        target,
        source.canonicalTargetId(target) ?? "",
        null,
        "faulted",
      ),
    );
  }

  const names = await source.resolveNames(opened.session).catch(() => new Map<string, Names>());

  const results: VerifiedPullResult<Target, Names>[] = [];
  const proved: { result: VerifiedPullResult<Target, Names>; identity: ThingKey }[] = [];

  for (const target of targets) {
    const targetId = source.canonicalTargetId(target);

    const identity = source.targetThing(target);

    if (!targetId || !identity) {
      results.push(unverifiedResult<Target, Names>(target, "", null, "inconclusive"));
      continue;
    }

    const { reading, readAt } = await opened.read(target, targetId);

    if (reading !== null && reading !== "unreadable") {
      // A lost count only delays demotion, so it must not drop the gather's lines.
      await objectStateStore
        .recordPullRead(userId, identity, reading === "absent" ? "absent" : "proved")
        .catch((err: unknown) => {
          logger.warn(
            { err, provider: source.vocabulary, targetId },
            "[verified-pull] read count write failed",
          );
        });
    }

    if (!provesState(reading)) {
      if (reading === "unreadable") {
        logger.warn(
          { provider: source.vocabulary, targetId },
          "[verified-pull] the newest deployment has a state that proves nothing",
        );
      }

      results.push(
        unverifiedResult(
          target,
          targetId,
          names.get(targetId) ?? null,
          reading === null ? "faulted" : "inconclusive",
        ),
      );
      continue;
    }

    const result: VerifiedPullResult<Target, Names> = {
      target,
      targetId,
      names: names.get(targetId) ?? null,
      status: reading.status,
      outcome: "applied",
      attemptId: reading.attemptId,
      url: reading.url,
      occurredAt: null,
      deploy: null,
    };

    // The reducer writes one attempt key per folded attempt.
    const folded = await objectStateStore.resolveByKey(
      userId,
      source.vocabulary,
      source.attemptKeyKind,
      reading.attemptId,
    );

    const current = folded ? await objectStateStore.getByIdentity(userId, identity) : null;

    // For the caller only. The read still folds: another source can have written the row, and then
    // this read is the first proof from the provider itself.
    if (
      current &&
      current.kind === source.targetKind &&
      current.deploymentId === reading.attemptId &&
      current.nativeState === reading.status
    ) {
      result.outcome = "duplicate";
    }

    await objectStateStore.applyEvent({
      userId,
      event: source.mintReceipt(target, reading, result.names),
      source: source.source,
      account: opened.account,
      // Each provider reads its API with no stored receipt (ADR-0141 slice 3).
      evidence: null,
      deliveredAt: readAt,
    });

    results.push(result);
    proved.push({ result, identity });
  }

  // The recency guard may refuse a stale read, so trust the facts of the row, not the read. The
  // status, its times and the failures come from one read, so they never describe two states.
  const rows = await objectStateStore.getByIdentities(
    userId,
    proved.map(({ identity }) => identity),
  );

  const histories = await readDeployHistories(userId, source.vocabulary, source.source, [
    ...rows.values(),
  ]);

  for (const { result, identity } of proved) {
    const row = rows.get(identity);
    const history = row?.kind === source.targetKind ? histories.get(row) : undefined;

    if (!history) {
      Object.assign(
        result,
        unverifiedResult(result.target, result.targetId, result.names, "inconclusive"),
      );
      continue;
    }

    if (history.status !== result.status || history.attemptId !== result.attemptId) {
      result.outcome = "stale";
    }

    result.status = history.status;
    result.attemptId = history.attemptId;
    result.url = history.url;
    result.occurredAt = history.since.toISOString();
    result.deploy = {
      ...history,
      ...source.labelOf(result.target, result.names),
      targetKey: identity.key,
    };
  }

  return results;
}

/**
 * The pointed targets that no check of the provider covers yet, also a target with no row and one
 * whose row is green. Only a check that started after the event covers it, so a failed read leaves
 * the pointer open for the next gather.
 */
async function uncheckedPointers<E extends VerifiedPullEvent, Target, Session, Names>(
  source: VerifiedPullProvider<E, Target, Session, Names>,
  userId: string,
  skip: ReadonlySet<string>,
): Promise<Target[]> {
  const pointers = ((await source.readPointers?.(userId)) ?? []).flatMap((pointer) => {
    const thing = source.targetThing(pointer.target);

    return thing && !skip.has(thing.key) ? [{ ...pointer, thing }] : [];
  });

  const rows = await objectStateStore.getByIdentities(
    userId,
    pointers.map(({ thing }) => thing),
  );

  const provider = canonicalJson(source.source);

  return pointers
    .filter(({ thing, deliveredAt }) => {
      const row = rows.get(thing);

      return !(
        row?.stateDeliveredAt &&
        canonicalJson(row.source) === provider &&
        row.stateDeliveredAt >= deliveredAt
      );
    })
    .slice(0, MAX_POINTED_TARGETS)
    .map(({ target }) => target);
}

/**
 * Pick targets in pull rotation: failed and active rows, then the targets that a relayed event
 * points at, or a bootstrap when there are none of these and no rows.
 * A failure mail adds resolved and demoted rows to the pool (#1357). The mail can be about a
 * target the pull last proved green, and a provider with no push has no other signal for it.
 * Never throws (ADR-0048-D). A fault is the `failed` outcome, so the gather can state that it
 * could not read the pull.
 */
async function gatherVerifiedPull<E extends VerifiedPullEvent, Target, Session, Names>(
  source: VerifiedPullProvider<E, Target, Session, Names>,
  args: { userId: string; digestItems: readonly VerifiedPullTriggerItem[] },
): Promise<VerifiedPullOutcome> {
  const read = (items: VerifiedPullItem[]): VerifiedPullOutcome => ({
    vocabulary: source.vocabulary,
    status: "read",
    items,
  });

  try {
    const failureMailed = source.digestSignalsFailure?.(args.digestItems) ?? false;

    const candidates = await objectStateStore.listPullCandidates(args.userId, source.vocabulary, {
      kind: source.targetKind,
      stateCategories: failureMailed ? ["failed", "active", "resolved"] : ["failed", "active"],
      limit: MAX_VERIFIED_PULL_TARGETS,
      demoteAfterAbsentReads: failureMailed ? null : DEMOTE_AFTER_ABSENT_READS,
    });

    // Stamp before the read, so a row that reads as unverified or throws still rotates (#1351).
    await objectStateStore.markPulled(
      args.userId,
      candidates.map((row) => row.objectId),
      new Date(),
    );

    const rotation = rowsToTargets(source, candidates);
    const keyOf = (target: Target) => source.targetThing(target)?.key ?? "";
    const pointed = await uncheckedPointers(source, args.userId, new Set(rotation.map(keyOf)));

    let targets = [...rotation, ...pointed];

    if (targets.length === 0) {
      const known = await objectStateStore.list(args.userId, source.vocabulary, {
        kind: source.targetKind,
        limit: 1,
      });

      if (known.length > 0) return read([]);

      targets = await source.discoverTargets(args.userId, MAX_VERIFIED_PULL_TARGETS);
    }

    if (targets.length === 0) return read([]);

    const results = await pullVerifiedTargets(source, args.userId, targets);
    const pointedKeys = new Set(pointed.map(keyOf));

    // A deployment that went well and never failed is not news. Its check is in the store.
    const reported = results.filter(
      ({ target, deploy }) =>
        !(
          pointedKeys.has(keyOf(target)) &&
          deploy?.status === "success" &&
          deploy.failures.length === 0
        ),
    );

    return read(
      reported.map((result): VerifiedPullItem => {
        const { deploy, outcome } = result;

        return deploy
          ? { check: "confirmed", item: source.toActivityItem(result), deploy }
          : { check: outcome === "faulted" ? "faulted" : "inconclusive" };
      }),
    );
  } catch (err) {
    logger.warn({ err, provider: source.vocabulary }, "[verified-pull] gather failed");

    return { vocabulary: source.vocabulary, status: "failed" };
  }
}

function rowsToTargets<E extends VerifiedPullEvent, Target, Session, Names>(
  source: VerifiedPullProvider<E, Target, Session, Names>,
  rows: readonly ObjectState[],
): Target[] {
  const targets: Target[] = [];

  for (const row of rows) {
    const target = source.targetFromRow(row);

    if (!target || !row.thing) continue;

    const thing = source.targetThing(target);

    if (thing?.domain === row.thing.domain && thing.key === row.thing.key) targets.push(target);
  }

  return targets;
}

/** Bind a provider to the driver for the registry. */
export function defineVerifiedPull<E extends VerifiedPullEvent, Target, Session, Names>(
  source: VerifiedPullProvider<E, Target, Session, Names>,
): VerifiedPull {
  return {
    vocabulary: source.vocabulary,
    gather: (args) => gatherVerifiedPull(source, args),
  };
}
