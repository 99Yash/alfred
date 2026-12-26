import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { railwayVerifiedPullProvider } from "../../src/connections/verified-pull/railway";
import { vercelVerifiedPullProvider } from "../../src/connections/verified-pull/vercel";
import { asTestDouble } from "../support/test-double";

/**
 * Which deployment a provider read takes as the current state (ADR-0117, amendment 2026-12-26). A
 * newest deployment that proves nothing must not make an older failure look current.
 */

/** A deployment in the list of the provider: its status there, and its creation time. */
type Listed = readonly [status: string, createdAt: number];

const OLDER = Date.UTC(2026, 5, 1);

const NEWER = Date.UTC(2026, 5, 2);

const idOf = ([status, createdAt]: Listed) => `${status}-${createdAt}`;

async function readVercel(listed: readonly Listed[]) {
  type Session = Parameters<typeof vercelVerifiedPullProvider.readStatus>[0];

  const session = asTestDouble<Session>({
    deployments: new Map(),
    client: {
      deployments: async () =>
        listed.map((deployment) => ({
          uid: idOf(deployment),
          state: deployment[0],
          createdAt: deployment[1],
          environment: "production",
          git: { org: "o", repo: "r", ref: "main" },
          url: null,
        })),
    },
  });

  return vercelVerifiedPullProvider.readStatus(session, {
    repoFullName: "o/r",
    branch: "main",
    environment: "production",
    projectId: "prj_reads",
  });
}

async function readRailway(listed: readonly Listed[]) {
  type Session = Parameters<typeof railwayVerifiedPullProvider.readStatus>[0];

  const deployments = listed.map((deployment) => ({
    id: idOf(deployment),
    status: deployment[0],
    createdAt: new Date(deployment[1]).toISOString(),
    url: null,
  }));

  const session = asTestDouble<Session>({
    connectionId: "conn_reads",
    prepared: {
      catalog: { revision: "rev_reads" },
      call: async () => ({ outcome: "completed", result: { structuredContent: { deployments } } }),
    },
  });

  return railwayVerifiedPullProvider.readStatus(session, {
    projectId: "prj_reads",
    serviceId: "svc_reads",
    environmentId: "env_reads",
  });
}

/** The status and the deployment of a read that proves a state, else the word of the read. */
function verdict(read: Awaited<ReturnType<typeof readVercel | typeof readRailway>>) {
  return read === null || typeof read === "string" ? read : [read.status, read.attemptId];
}

describe("the current deployment of a Vercel target", () => {
  test("a newest deployment that is BLOCKED makes the target unreadable", async () => {
    assert.equal(
      verdict(
        await readVercel([
          ["BLOCKED", NEWER],
          ["ERROR", OLDER],
        ]),
      ),
      "unreadable",
    );
  });

  test("an older BLOCKED deployment does not hide a newer failure", async () => {
    const failed: Listed = ["ERROR", NEWER];

    assert.deepEqual(verdict(await readVercel([failed, ["BLOCKED", OLDER]])), [
      "failure",
      idOf(failed),
    ]);
  });
});

describe("the current deployment of a Railway target", () => {
  test("SKIPPED passes over to the deployment before it", async () => {
    const failed: Listed = ["FAILED", OLDER];

    assert.deepEqual(verdict(await readRailway([["SKIPPED", NEWER], failed])), [
      "failure",
      idOf(failed),
    ]);
  });

  test("a list of only SKIPPED does not prove that the target is absent", async () => {
    assert.equal(verdict(await readRailway([["SKIPPED", NEWER]])), "unreadable");
  });

  for (const status of ["SLEEPING", "REMOVED", "A_STATUS_THIS_BUILD_DOES_NOT_KNOW"]) {
    test(`a newest deployment with the status ${status} makes the target unreadable`, async () => {
      assert.equal(
        verdict(
          await readRailway([
            [status, NEWER],
            ["FAILED", OLDER],
          ]),
        ),
        "unreadable",
      );
    });
  }

  test("an older REMOVED deployment does not hide the newest one", async () => {
    const crashed: Listed = ["CRASHED", NEWER];

    assert.deepEqual(verdict(await readRailway([["REMOVED", OLDER], crashed])), [
      "failure",
      idOf(crashed),
    ]);
  });
});
