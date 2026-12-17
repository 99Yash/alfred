import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";

import { closesOpenAsk, type EventTypeForSource, getObjectDef } from "@alfred/contracts";
import { closeConnections, db } from "@alfred/db";
import { user } from "@alfred/db/schemas";
import { eq } from "drizzle-orm";

import {
  approvedMcpHealthExternalId,
  MCP_APPROVED_HEALTH_EVENT_TYPE,
  MCP_APPROVED_HEALTH_KIND,
  objectStateStore,
  parseReceiptEvent,
  VERIFIED_PULL_EVENT_TYPE,
} from "../src/connections/object-state";
import { deliveryInstantFromDate } from "../src/connections/object-state/test-support";
import { githubObjectStateAdapter } from "../src/connections/object-state/github-adapter";
import { reduceGithubEvent } from "../src/connections/object-state/github-reducer";
import { dbBackedSkip } from "./support/db-backed";

/**
 * Integration object-state memory (ADR-0062). A closing state closes a loop, an unknown one
 * never does, and a replay cannot reopen a merged PR (ADR-0048-D).
 */

const SHA_A = "a1b2c3d4".repeat(5); // 40 hex

const SHA_B = "f0e1d2c3".repeat(5);

function prPayload(
  number: number,
  sha: string,
  opts: { id?: number; merged?: boolean; repo?: string } = {},
) {
  return {
    pull_request: {
      id: opts.id ?? number,
      number,
      title: `PR ${number}`,
      html_url: `https://github.com/${opts.repo ?? "o/r"}/pull/${number}`,
      merged: opts.merged ?? false,
      head: { sha, ref: "feature" },
    },
    repository: {
      full_name: opts.repo ?? "o/r",
      html_url: `https://github.com/${opts.repo ?? "o/r"}`,
    },
  };
}

/** The fold path: the stored body goes through the one parse door, then the GitHub reducer. */
function reduceGithub(
  eventType: EventTypeForSource<"github">,
  action: string,
  payload: Partial<ReturnType<typeof prPayload>>,
) {
  const event = parseReceiptEvent("github", eventType, { ...payload, action });

  return event?.provider === "github" ? reduceGithubEvent(event) : [];
}

describe("github reducer (pure)", () => {
  test("opened / synchronize / reopened map to the open native state + head_sha key", () => {
    for (const action of ["opened", "synchronize", "reopened"]) {
      const [delta] = reduceGithub("pull_request", action, prPayload(7, SHA_A));
      assert.ok(delta, `${action} should produce a delta`);
      assert.equal(delta.kind, "pull_request");
      assert.equal(delta.externalId, "7");
      assert.equal(delta.nativeState, "open");
      assert.deepEqual(
        delta.keys.find((k) => k.keyKind === "head_sha"),
        { keyKind: "head_sha", keyValue: SHA_A },
      );
    }
  });

  test("closed collapses the merged boolean into merged vs closed", () => {
    assert.equal(
      reduceGithub("pull_request", "closed", prPayload(7, SHA_A, { merged: true }))[0]?.nativeState,
      "merged",
    );
    assert.equal(
      reduceGithub("pull_request", "closed", prPayload(7, SHA_A, { merged: false }))[0]
        ?.nativeState,
      "closed",
    );
  });

  test("externalId uses GitHub's global PR id, not the repo-scoped PR number", () => {
    const [first] = reduceGithub(
      "pull_request",
      "opened",
      prPayload(1, SHA_A, { id: 111, repo: "o/one" }),
    );

    const [second] = reduceGithub(
      "pull_request",
      "opened",
      prPayload(1, SHA_B, { id: 222, repo: "o/two" }),
    );

    assert.equal(first?.externalId, "111");
    assert.equal(second?.externalId, "222");
    assert.notEqual(first.externalId, second.externalId);
  });

  test("non-lifecycle actions and non-PR events are no-ops", () => {
    assert.deepEqual(reduceGithub("pull_request", "labeled", prPayload(7, SHA_A)), []);
    assert.deepEqual(reduceGithub("push", "created", prPayload(7, SHA_A)), []);
    assert.deepEqual(reduceGithub("pull_request", "opened", {}), []);
  });
});

describe("github registry normalize", () => {
  test("merged → resolved, closed → abandoned, open → active", () => {
    const def = getObjectDef("github");
    assert.equal(def.normalize("pull_request", "merged"), "resolved");
    assert.equal(def.normalize("pull_request", "closed"), "abandoned");
    assert.equal(def.normalize("pull_request", "open"), "active");
    assert.equal(def.normalize("pull_request", "garbage"), null);
  });

  test("a pull request closes an ask on merged/closed, never on failed", () => {
    assert.equal(
      closesOpenAsk("github", "pull_request", "resolved", "stored_projection"),
      "resolved",
    );
    assert.equal(
      closesOpenAsk("github", "pull_request", "abandoned", "stored_projection"),
      "abandoned",
    );
    assert.equal(closesOpenAsk("github", "pull_request", "failed", "stored_projection"), null);
    assert.equal(closesOpenAsk("github", "pull_request", "active", "stored_projection"), null);
  });

  test("an undeclared kind closes nothing: absence never closes", () => {
    assert.equal(closesOpenAsk("github", "deployment", "resolved", "stored_projection"), null);
  });
});

describe("githubObjectStateAdapter.proposeKeys", () => {
  test("about: pulls and dedupes 40-hex head shas from subject + body", () => {
    const keys = githubObjectStateAdapter.proposeKeys(
      {
        id: "mail-1",
        text: {
          subject: `Run failed for ${SHA_A}`,
          content: `commit ${SHA_A} on branch; see ${SHA_B}`,
        },
      },
      { reading: "about", sender: "notifications@github.com" },
    );

    assert.deepEqual(
      keys.map((k) => k.keyValue),
      [SHA_A, SHA_B],
    );
  });

  test("about: ignores short / non-hex tokens", () => {
    assert.deepEqual(
      githubObjectStateAdapter.proposeKeys(
        { id: "mail-2", text: { subject: "deadbeef", content: "no sha here" } },
        { reading: "about", sender: "notifications@github.com" },
      ),
      [],
    );
  });

  test("about: demands the github.com sender-domain gate", () => {
    const subject = {
      id: "mail-3",
      text: { subject: `Run failed for ${SHA_A}`, content: "" },
    };

    assert.ok(
      githubObjectStateAdapter.proposeKeys(subject, {
        reading: "about",
        sender: "GitHub <notifications@github.com>",
      }).length > 0,
    );
    assert.deepEqual(
      githubObjectStateAdapter.proposeKeys(subject, {
        reading: "about",
        sender: "spoof@notgithub.com",
      }),
      [],
    );
    assert.deepEqual(
      githubObjectStateAdapter.proposeKeys(subject, {
        reading: "about",
        sender: "GitHub <notifications@github.com.evil.test>",
      }),
      [],
    );
  });
});

const SKIP = dbBackedSkip("database");

describe("objectStateStore contract (DB-backed)", { skip: SKIP }, () => {
  const userId = `test-objstate-${randomUUID()}`;
  const T1 = new Date("2026-06-01T00:00:00Z");
  const T2 = new Date("2026-06-02T00:00:00Z");
  const T3 = new Date("2026-06-03T00:00:00Z");

  before(async () => {
    await db()
      .insert(user)
      .values({ id: userId, name: "Test User", email: `${userId}@example.test` });
  });

  after(async () => {
    // integration_objects / _keys cascade on the user FK.
    await db().delete(user).where(eq(user.id, userId));
    await closeConnections();
  });

  async function apply(action: string, payload: ReturnType<typeof prPayload>, deliveredAt: Date) {
    const event = parseReceiptEvent("github", "pull_request", { ...payload, action });

    assert.ok(event, "a pull_request body parses");
    await objectStateStore.applyEvent({
      userId,
      event,
      source: { kind: "integration", slug: "github" },
      account: { kind: "credential", accountId: "gh-test-account" },
      deliveredAt: deliveryInstantFromDate(deliveredAt),
    });
  }

  test("a merged PR resolves by head_sha → closing state (loop closeable)", async () => {
    await apply("opened", prPayload(101, SHA_A), T1);
    await apply("synchronize", prPayload(101, SHA_A), T2);
    await apply("closed", prPayload(101, SHA_A, { merged: true }), T3);

    const ref = await objectStateStore.resolveByKey(userId, "github", "head_sha", SHA_A);
    assert.ok(ref, "head_sha should resolve to the PR");
    assert.equal(ref.externalId, "101");

    const state = await objectStateStore.getState(userId, ref);
    assert.equal(state?.stateCategory, "resolved");
    assert.equal(state.nativeState, "merged");
    assert.equal(
      closesOpenAsk("github", "pull_request", state.stateCategory, "stored_projection"),
      "resolved",
    );
  });

  test("absence never closes: an unseen head_sha resolves to nothing", async () => {
    const ref = await objectStateStore.resolveByKey(userId, "github", "head_sha", SHA_B);
    assert.equal(ref, null);
  });

  test("monotonic: replaying a stale opened delivery cannot regress a merged PR", async () => {
    // A delayed duplicate can arrive after the merge, so a resolved PR stays resolved.
    await apply("opened", prPayload(101, SHA_A), new Date("2026-06-04T00:00:00Z"));

    const ref = await objectStateStore.resolveByKey(userId, "github", "head_sha", SHA_A);
    assert.ok(ref);
    const state = await objectStateStore.getState(userId, ref);
    assert.equal(state?.stateCategory, "resolved", "out-of-order replay must not reopen");

    const objects = await objectStateStore.list(userId, "github", { kind: "pull_request" });
    assert.equal(objects.length, 1);
  });

  test("two Vercel projects keep separate states when a stored reference names both", async () => {
    const target = { repoFullName: "o/r", branch: "main", environment: "production" };
    const kind = "deployment_target";

    function fold(projectId: string, status: "success" | "failure", at: Date) {
      return objectStateStore.applyEvent({
        userId,
        source: { kind: "integration", slug: "vercel" },
        account: { kind: "credential", accountId: "vercel-test-account" },
        deliveredAt: deliveryInstantFromDate(at),
        event: {
          provider: "vercel",
          eventType: VERIFIED_PULL_EVENT_TYPE,
          payload: {
            target,
            reading: {
              projectId,
              status,
              attemptId: `deploy-${projectId}`,
              url: null,
              providerEventTime: at,
            },
          },
        },
      });
    }

    await fold("project-a", "failure", T1);
    const [first] = await objectStateStore.list(userId, "vercel", { kind });
    assert.ok(first?.thing);
    const identity = { provider: "vercel", kind, externalId: first.externalId };
    assert.equal(
      (await objectStateStore.getByIdentity(userId, identity))?.objectId,
      first.objectId,
    );

    const resolveTarget = () =>
      objectStateStore.resolveByKey(userId, "vercel", kind, first.externalId);

    assert.equal((await resolveTarget())?.objectId, first.objectId);

    await fold("project-b", "success", T2);
    await fold("project-a", "failure", T3);
    const rows = await objectStateStore.list(userId, "vercel", { kind });
    assert.equal(rows.length, 2);
    assert.equal(rows.find((row) => row.objectId === first.objectId)?.nativeState, "failure");
    const second = rows.find((row) => row.objectId !== first.objectId);
    assert.ok(second?.thing);
    assert.equal(second.nativeState, "success");
    assert.notDeepEqual(second.thing, first.thing);
    assert.equal(second.externalId, first.externalId);
    assert.equal(await resolveTarget(), null);
    assert.equal(await objectStateStore.getByIdentity(userId, identity), null);
    assert.equal((await objectStateStore.getByIdentities(userId, [identity])).size, 0);

    await objectStateStore.markPulled(
      userId,
      [first.objectId, second.objectId],
      new Date(Date.now() + 1000),
    );
    await objectStateStore.recordPullRead(userId, identity, "absent");

    const candidates = await objectStateStore.listPullCandidates(userId, "vercel", {
      kind,
      stateCategories: ["failed", "resolved"],
      limit: 2,
      demoteAfterAbsentReads: 1,
    });

    assert.equal(candidates.length, 2);
  });

  test("concurrent health reads keep one MCP row and the latest state", async () => {
    const connectionId = "health-connection";
    const externalId = approvedMcpHealthExternalId({ connectionId, loopKey: "ENG-123" });
    assert.ok(externalId);

    await Promise.all(
      [T1, T2, T3].map((at) =>
        objectStateStore.applyEvent({
          userId,
          source: { kind: "integration", slug: "github" },
          account: { kind: "mcp_connection", connectionId },
          deliveredAt: deliveryInstantFromDate(at),
          event: {
            provider: "mcp",
            eventType: MCP_APPROVED_HEALTH_EVENT_TYPE,
            payload: {
              externalId,
              state: at === T3 ? "resolved" : "active",
              title: null,
              url: null,
            },
          },
        }),
      ),
    );

    const rows = await objectStateStore.list(userId, "mcp", { kind: MCP_APPROVED_HEALTH_KIND });
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.externalId, externalId);
    assert.equal(rows[0].thing, null);
    assert.equal(rows[0].stateCategory, "resolved");
  });
});
