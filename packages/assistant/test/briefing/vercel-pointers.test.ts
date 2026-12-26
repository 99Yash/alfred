import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, describe, test } from "node:test";

import { type DeploymentStatus, eventTypeName } from "@alfred/contracts";
import { closeConnections, db } from "@alfred/db";
import { documents, eventReceipts, user } from "@alfred/db/schemas";
import { inArray } from "drizzle-orm";

import { failedDeploys, splitVerifiedPullActivity } from "../../src/briefings/provenance";
import { objectStateStore, type VercelPullEvent } from "../../src/connections/object-state";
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
 * A relayed deployment event is a pointer (ADR-0141 decision 9). Each case stores real receipts and
 * runs the real pointer read, driver and store. Only the Vercel read is scripted.
 */

const SKIP = dbBackedSkip("database");

const KIND = eventTypeName("github", "repository_dispatch");

const HOUR_MS = 60 * 60 * 1000;

const createdUserIds: string[] = [];

/** What Vercel shows for each project. A project with no entry gives a failed read. */
type VercelShows = Readonly<Record<string, DeploymentStatus>>;

async function scenario() {
  const userId = `test-vercel-pointers-${randomUUID()}`;
  createdUserIds.push(userId);
  await db()
    .insert(user)
    .values({ id: userId, name: "Vercel Pointers Test", email: `${userId}@example.test` });

  return {
    /** Stores one relayed event, as the receive path does. */
    relay: async (projectId: string, action: string, { ageMs = 0, detail = "" } = {}) => {
      const id = `evr-${randomUUID()}`;
      const deliveredAt = new Date(Date.now() - ageMs);

      await db().insert(eventReceipts).values({
        id,
        provider: "github",
        providerDeliveryId: id,
        userId,
        eventType: KIND,
        deliveredAt,
      });
      await db()
        .insert(documents)
        .values({
          userId,
          source: "github",
          sourceId: id,
          accountId: "gh-test-account",
          title: "Deployment",
          content: "Deployment",
          contentHash: id,
          authoredAt: deliveredAt,
          ingestedAt: deliveredAt,
          metadata: { kind: KIND },
          raw: {
            action: `vercel.deployment.${action}`,
            client_payload: {
              id: `dpl_${id}`,
              environment: "production",
              git: { ref: "main" },
              project: { id: projectId, name: projectId },
              state: { detail },
            },
            repository: { full_name: "o/r" },
          },
        });
    },

    /** Runs one gather. Gives the projects that it read, in order, and what the briefing gets. */
    gather: async (shows: VercelShows) => {
      const read: string[] = [];

      const outcome = await defineVerifiedPull({
        ...vercelVerifiedPullProvider,
        discoverTargets: async () => [],
        openSession: async () => ({}),
        accountOf: () => ({ kind: "credential", accountId: "vercel-test-account" }),
        readStatus: async (_session, { projectId }) => {
          if (projectId === null) return null;

          read.push(projectId);
          const status = shows[projectId];

          return status === undefined
            ? null
            : {
                projectId,
                status,
                providerStatus: status,
                attemptId: `${userId}-${projectId}-${randomUUID()}`,
                url: null,
                attemptCreatedAt: new Date(),
              };
        },
      } satisfies VerifiedPullProvider<VercelPullEvent, VercelPullTarget, object, never>).gather({
        userId,
        digestItems: [],
      });

      const windowStart = new Date(Date.now() - HOUR_MS);

      return {
        read,
        lines: splitVerifiedPullActivity([outcome], windowStart).value.length,
        deploys: (failedDeploys([outcome], windowStart).deploys ?? []).map(
          ({ status, failures }) => [status, ...failures.map((failure) => failure.outcome)],
        ),
      };
    },

    /** The stored state of each target, with the source that set it. */
    states: async () => {
      const rows = await objectStateStore.list(userId, "vercel", { kind: "deployment_target" });

      return Object.fromEntries(
        rows.map(({ thing, nativeState, source }) => [
          thing?.key.split("#")[0] ?? "",
          [nativeState, source?.kind === "integration" ? source.slug : null],
        ]),
      );
    },
  };
}

describe("relayed Vercel events as pointers (DB-backed)", { skip: SKIP }, () => {
  after(async () => {
    await db().delete(user).where(inArray(user.id, createdUserIds));
    await closeConnections();
  });

  test("a new target stays open until a read proves it, and is then read no more", async () => {
    const { relay, gather, states } = await scenario();
    await relay("a", "success");

    assert.deepEqual((await gather({})).read, ["a"]);
    assert.deepEqual(await states(), {});

    // Green, and it never failed: the store has the check, and the briefing has no line.
    assert.deepEqual(await gather({ a: "success" }), { read: ["a"], lines: 0, deploys: [] });
    assert.deepEqual(await states(), { a: ["success", "vercel"] });
    assert.deepEqual((await gather({})).read, []);
  });

  test("a failure on a green target is read, and then its recovery", async () => {
    const { relay, gather, states } = await scenario();
    await relay("a", "success");
    await gather({ a: "success" });

    await relay("a", "failed");
    assert.deepEqual(await gather({ a: "failure" }), {
      read: ["a"],
      lines: 1,
      deploys: [["failure", "open"]],
    });

    await relay("a", "success");
    assert.deepEqual(await states(), { a: ["failure", "vercel"] });
    assert.deepEqual(await gather({ a: "success" }), {
      read: ["a"],
      lines: 1,
      deploys: [["success", "recovered"]],
    });
  });

  test("a claimed failure goes first, but the read decides the state", async () => {
    const { relay, gather, states } = await scenario();
    await relay("claimed", "failed", { ageMs: 2000 });
    await relay("newer", "success", { ageMs: 1000 });

    assert.deepEqual(await gather({ claimed: "success", newer: "success" }), {
      read: ["claimed", "newer"],
      lines: 0,
      deploys: [],
    });
    assert.deepEqual(await states(), {
      claimed: ["success", "vercel"],
      newer: ["success", "vercel"],
    });
  });

  test("a deletion, an old event and an event of another user point at nothing", async () => {
    const { relay, gather } = await scenario();
    const other = await scenario();
    await relay("deleted", "error", { detail: "deployment_deleted" });
    await relay("old", "failed", { ageMs: 8 * 24 * HOUR_MS });
    await other.relay("foreign", "failed");

    assert.deepEqual((await gather({})).read, []);
  });
});
