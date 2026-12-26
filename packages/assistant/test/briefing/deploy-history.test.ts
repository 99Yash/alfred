import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, describe, test } from "node:test";

import type { DayShapeDeploy, DeploymentStatus } from "@alfred/contracts";
import { closeConnections, db } from "@alfred/db";
import { user } from "@alfred/db/schemas";
import { inArray } from "drizzle-orm";

import { deliveryInstantFromDate } from "@alfred/assistant/connections/object-state/test-support";
import { failedDeploys, splitVerifiedPullActivity } from "../../src/briefings/provenance";
import type { VercelPullEvent } from "../../src/connections/object-state";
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

/** Runs each check in order. Gives what the last one puts in the briefing. */
async function briefingAfter(checks: readonly Check[]) {
  const userId = `test-deploy-history-${randomUUID()}`;
  createdUserIds.push(userId);
  await db()
    .insert(user)
    .values({ id: userId, name: "Deploy History Test", email: `${userId}@example.test` });

  let current = checks[0];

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

  let outcome = await pull.gather({ userId, digestItems: [] });

  for (const check of checks.slice(1)) {
    current = check;
    outcome = await pull.gather({ userId, digestItems: [] });
  }

  return {
    newActivity: splitVerifiedPullActivity([outcome], WINDOW_START).value.length,
    deploys: (failedDeploys([outcome], WINDOW_START).deploys ?? []).map(
      ({ status, attemptCreatedAt, failures }) => ({ status, attemptCreatedAt, failures }),
    ),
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
});
