import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, describe, test } from "node:test";

import type { DayShapeDeploy, DeploymentStatus } from "@alfred/contracts";
import { closeConnections, db } from "@alfred/db";
import { observations, user } from "@alfred/db/schemas";
import { and, eq, inArray, sql } from "drizzle-orm";

import { deliveryInstantFromDate } from "@alfred/assistant/connections/object-state/test-support";
import { failedDeploys, splitVerifiedPullActivity } from "../../src/briefings/provenance";
import {
  objectStateStore,
  readStateChangeTimes,
  type VercelPullEvent,
} from "../../src/connections/object-state";
import {
  defineVerifiedPull,
  type VerifiedPullProvider,
} from "../../src/connections/verified-pull/driver";
import {
  vercelVerifiedPullProvider,
  type VercelPullTarget,
} from "../../src/connections/verified-pull/vercel";
import { dbBackedSkip } from "../support/db-backed";

/**
 * The deploy facts of a briefing (ADR-0117, amendments 2026-12-25 and 2026-12-26). Each case runs the real driver
 * and store over scripted provider reads, then selects what the composer gets.
 */

const SKIP = dbBackedSkip("database");

const TARGET: VercelPullTarget = {
  repoFullName: "o/r",
  branch: "main",
  environment: "production",
  projectId: "prj_history",
};

const day = (date: number) => new Date(Date.UTC(2026, 5, date));

const WINDOW_START = day(20);

/** One check: the status that the provider gave, and the deployment that it is about. */
interface Check {
  at: Date;
  status: DeploymentStatus;
  attempt: string;
  /** `null`: the check gave no creation time, like a migrated fact. */
  createdAt: Date | null;
}

const createdUserIds: string[] = [];

/** A new user with one deploy target. `check` runs one gather. `null`: the read of it failed. */
async function deployTarget() {
  const userId = `test-deploy-history-${randomUUID()}`;
  createdUserIds.push(userId);
  await db()
    .insert(user)
    .values({ id: userId, name: "Deploy History Test", email: `${userId}@example.test` });

  let current: Check | null = null;

  const pull = defineVerifiedPull({
    ...vercelVerifiedPullProvider,
    // A failure mail keeps a target that recovered in the pull (#1357).
    digestSignalsFailure: () => true,
    readPointers: null,
    discoverTargets: async () => [TARGET],
    openSession: async () => ({}),
    accountOf: () => ({ kind: "credential", accountId: "vercel-test-account" }),
    readStatus: async () =>
      current
        ? {
            projectId: "prj_history",
            status: current.status,
            providerStatus: current.status,
            attemptId: `${userId}-${current.attempt}`,
            url: null,
            attemptCreatedAt: current.createdAt,
            requestedAt: deliveryInstantFromDate(current.at),
          }
        : null,
  } satisfies VerifiedPullProvider<VercelPullEvent, VercelPullTarget, object, never>);

  return {
    userId,
    check: async (next: Check | null) => {
      current = next;
      const outcome = await pull.gather({ userId, digestItems: [] });
      const activity = splitVerifiedPullActivity([outcome], WINDOW_START);

      return {
        newActivity: activity.value.length,
        /** Whether the briefing can see the deploys. */
        coverage: activity.provenance[0].state,
        deploys: failedDeploys([outcome], WINDOW_START).deploys ?? [],
      };
    },
  };
}

/** Runs each check in order. Gives what the last one puts in the briefing. */
async function briefingAfter(checks: readonly [Check, ...Check[]]) {
  const target = await deployTarget();
  const [first, ...rest] = checks;
  let seen = await target.check(first);

  for (const check of rest) seen = await target.check(check);

  return {
    newActivity: seen.newActivity,
    deploys: seen.deploys.map(({ status, attemptCreatedAt, failures }) => ({
      status,
      attemptCreatedAt,
      failures,
    })),
  };
}

function facts(
  status: DeploymentStatus,
  seen: Date,
  created: Date,
  recovered: Date | null,
  latestCreated: Date = created,
): Pick<DayShapeDeploy, "status" | "attemptCreatedAt" | "failures"> {
  const failure = {
    firstSeenAt: seen.toISOString(),
    createdAt: created.toISOString(),
    providerStatus: "failure",
  };

  return {
    status,
    attemptCreatedAt: latestCreated.toISOString(),
    failures: [
      recovered === null
        ? { ...failure, outcome: "open" }
        : { ...failure, outcome: "recovered", recoveredAt: recovered.toISOString() },
    ],
  };
}

describe("deploy history in the briefing (DB-backed)", { skip: SKIP }, () => {
  after(async () => {
    await db().delete(user).where(inArray(user.id, createdUserIds));
    await closeConnections();
  });

  test("the first sight of an old failure is new activity, with the old creation time", async () => {
    const seen = await briefingAfter([
      { at: day(21), status: "failure", attempt: "a", createdAt: day(1) },
    ]);

    assert.deepEqual(seen, {
      newActivity: 1,
      deploys: [facts("failure", day(21), day(1), null)],
    });
  });

  test("a repeated failure keeps its first time and is not new activity", async () => {
    const seen = await briefingAfter([
      { at: day(16), status: "failure", attempt: "a", createdAt: day(15) },
      { at: day(18), status: "failure", attempt: "a", createdAt: day(15) },
      { at: day(21), status: "failure", attempt: "a", createdAt: day(15) },
    ]);

    assert.deepEqual(seen, {
      newActivity: 0,
      deploys: [facts("failure", day(16), day(15), null)],
    });
  });

  test("a later check of the same deployment gives the creation time that the first one lacks", async () => {
    const seen = await briefingAfter([
      { at: day(16), status: "failure", attempt: "a", createdAt: null },
      { at: day(21), status: "failure", attempt: "a", createdAt: day(1) },
    ]);

    assert.deepEqual(seen, {
      newActivity: 0,
      deploys: [facts("failure", day(16), day(1), null)],
    });
  });

  test("a new build does not end a failure", async () => {
    const seen = await briefingAfter([
      { at: day(16), status: "failure", attempt: "a", createdAt: day(15) },
      { at: day(21), status: "pending", attempt: "b", createdAt: day(20) },
    ]);

    assert.deepEqual(seen.deploys, [facts("pending", day(16), day(15), null, day(20))]);
  });

  test("a recovery in the window is stated, and one before the window is not", async () => {
    const failure: Check = { at: day(16), status: "failure", attempt: "a", createdAt: day(15) };

    const inside = await briefingAfter([
      failure,
      { at: day(21), status: "success", attempt: "b", createdAt: day(17) },
    ]);

    const earlier = await briefingAfter([
      failure,
      { at: day(18), status: "success", attempt: "b", createdAt: day(17) },
      { at: day(21), status: "success", attempt: "b", createdAt: day(17) },
    ]);

    assert.deepEqual(inside.deploys, [facts("success", day(16), day(15), day(21), day(17))]);
    assert.deepEqual(earlier, { newActivity: 0, deploys: [] });
  });

  test("a late read of an earlier deployment does not end a failure", async () => {
    const seen = await briefingAfter([
      { at: day(18), status: "failure", attempt: "b", createdAt: day(17) },
      { at: day(21), status: "success", attempt: "a", createdAt: day(15) },
    ]);

    assert.deepEqual(seen.deploys, [facts("failure", day(18), day(17), null)]);
  });

  test("a failure after a recovery starts a new history", async () => {
    const seen = await briefingAfter([
      { at: day(14), status: "failure", attempt: "a", createdAt: day(13) },
      { at: day(16), status: "success", attempt: "b", createdAt: day(15) },
      { at: day(21), status: "failure", attempt: "c", createdAt: day(20) },
    ]);

    assert.deepEqual(seen.deploys, [facts("failure", day(21), day(20), null)]);
  });

  test("a success that was read before the failure ends it with no time", async () => {
    const seen = await briefingAfter([
      { at: day(22), status: "failure", attempt: "a", createdAt: day(19) },
      // A slow read of a later deployment: its request went out before the check above.
      { at: day(21), status: "success", attempt: "b", createdAt: day(20) },
    ]);

    assert.deepEqual(
      seen.deploys.map(({ status, failures }) => [status, failures]),
      [
        [
          "success",
          [
            {
              firstSeenAt: day(22).toISOString(),
              createdAt: day(19).toISOString(),
              providerStatus: "failure",
              outcome: "recovered",
              recoveredAt: null,
            },
          ],
        ],
      ],
    );
  });

  test("a new failure does not hide one that recovered in the same window", async () => {
    const seen = await briefingAfter([
      { at: day(21), status: "failure", attempt: "a", createdAt: day(20) },
      { at: day(22), status: "success", attempt: "b", createdAt: day(21) },
      { at: day(23), status: "failure", attempt: "c", createdAt: day(22) },
    ]);

    const [recovered] = facts("failure", day(21), day(20), day(22)).failures;
    const [open] = facts("failure", day(23), day(22), null).failures;

    assert.deepEqual(
      seen.deploys.map(({ failures }) => failures),
      [[recovered, open]],
    );
  });

  test("a check that is not readable does not join the failures on its two sides", async () => {
    const target = await deployTarget();
    const last: Check = { at: day(22), status: "failure", attempt: "c", createdAt: day(21) };

    await target.check({ at: day(16), status: "failure", attempt: "a", createdAt: day(15) });
    await target.check({ at: day(18), status: "success", attempt: "b", createdAt: day(17) });
    await target.check(last);

    const broken = await db()
      .update(observations)
      .set({ payload: sql`${observations.payload} - 'via'` })
      .where(
        and(
          eq(observations.userId, target.userId),
          sql`${observations.payload} -> 'object' ->> 'kind' = 'deployment_target'`,
          sql`${observations.payload} ->> 'nativeState' = 'success'`,
        ),
      )
      .returning({ id: observations.id });

    assert.equal(broken.length, 1);

    const { deploys } = await target.check({ ...last, at: day(23) });

    assert.deepEqual(
      deploys.map(({ historyComplete, failures }) => ({ historyComplete, failures })),
      [
        {
          historyComplete: false,
          failures: facts("failure", day(22), day(21), null).failures,
        },
      ],
    );
  });

  test("a read that failed is not activity, and the briefing does not see the deploys", async () => {
    const target = await deployTarget();

    await target.check({ at: day(21), status: "failure", attempt: "a", createdAt: day(20) });

    assert.deepEqual(await target.check(null), {
      newActivity: 0,
      coverage: "unavailable",
      deploys: [],
    });
  });

  test("a repeated check does not move the time at which the state changed", async () => {
    const target = await deployTarget();

    await target.check({ at: day(16), status: "failure", attempt: "a", createdAt: day(15) });
    await target.check({ at: day(18), status: "success", attempt: "b", createdAt: day(17) });
    await target.check({ at: day(21), status: "success", attempt: "b", createdAt: day(17) });

    const rows = await objectStateStore.list(target.userId, "vercel", {
      kind: "deployment_target",
    });

    assert.deepEqual(
      rows.map(({ stateDeliveredAt }) => stateDeliveredAt),
      [day(21)],
    );
    assert.deepEqual([...(await readStateChangeTimes(target.userId, rows)).values()], [day(18)]);
  });
});
