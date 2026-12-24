import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";

import {
  closesOpenAsk,
  type DeploymentStatus,
  type EventTypeForSource,
  factPayloadSchema,
  getObjectDef,
} from "@alfred/contracts";
import { closeConnections, db } from "@alfred/db";
import { integrationObjects, observations, user } from "@alfred/db/schemas";
import { and, eq, sql } from "drizzle-orm";

import {
  approvedMcpHealthExternalId,
  checkFactReplay,
  type FACT_REPLAY_VERDICTS,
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

  function pullRequestFact(
    action: string,
    payload: ReturnType<typeof prPayload>,
    deliveredAt: Date,
  ) {
    const event = parseReceiptEvent("github", "pull_request", { ...payload, action });

    assert.ok(event, "a pull_request body parses");

    return {
      event,
      source: { kind: "integration", slug: "github" },
      account: { kind: "credential", accountId: "gh-test-account" },
      evidence: {
        kind: "event_receipt",
        receiptId: `evr-${payload.pull_request.id}-${deliveredAt.getTime()}`,
        documentId: "doc-test",
      },
      deliveredAt: deliveryInstantFromDate(deliveredAt),
    } as const;
  }

  async function apply(action: string, payload: ReturnType<typeof prPayload>, deliveredAt: Date) {
    await objectStateStore.applyEvent({
      userId,
      ...pullRequestFact(action, payload, deliveredAt),
    });
  }

  const vercelTarget = { repoFullName: "o/r", branch: "main", environment: "production" };

  function foldVercel(
    projectId: string,
    status: DeploymentStatus,
    at: Date,
    providerEventTime: Date | null = at,
  ) {
    return objectStateStore.applyEvent({
      userId,
      source: { kind: "integration", slug: "vercel" },
      account: { kind: "credential", accountId: "vercel-test-account" },
      evidence: null,
      deliveredAt: deliveryInstantFromDate(at),
      event: {
        provider: "vercel",
        eventType: VERIFIED_PULL_EVENT_TYPE,
        payload: {
          target: vercelTarget,
          reading: {
            projectId,
            status,
            attemptId: `deploy-${projectId}`,
            url: null,
            providerEventTime,
          },
        },
      },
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
    const kind = "deployment_target";

    await foldVercel("project-a", "failure", T1);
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

    await foldVercel("project-b", "success", T2);
    await foldVercel("project-a", "failure", T3);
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
          evidence: { kind: "mcp_invocation", invocationId: "mcpi-test" },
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

  /** The stored row of one pull request. */
  async function prRow(number: number) {
    const [row] = await db()
      .select()
      .from(integrationObjects)
      .where(
        and(
          eq(integrationObjects.userId, userId),
          eq(integrationObjects.kind, "pull_request"),
          eq(integrationObjects.externalId, String(number)),
        ),
      );

    assert.ok(row, `PR ${number} has a row`);

    return row;
  }

  /** Every fact of one pull request, from the root of its family to the head. */
  async function prFacts(number: number) {
    const rows = await db()
      .select({
        id: observations.id,
        supersedes: observations.supersedesObservationId,
        payload: observations.payload,
      })
      .from(observations)
      .where(
        and(
          eq(observations.userId, userId),
          eq(observations.kind, "fact"),
          sql`${observations.subjectIdentity} ->> 'value' = ${`github:pull_request:${number}`}`,
        ),
      );

    const next = new Map(rows.map((row) => [row.supersedes, row]));
    const chain: { id: string; payload: ReturnType<typeof factPayloadSchema.parse> }[] = [];

    for (let row = next.get(null); row; row = next.get(row.id)) {
      chain.push({ id: row.id, payload: factPayloadSchema.parse(row.payload) });
    }

    assert.equal(chain.length, rows.length, "the facts of one thing are one chain");

    return chain;
  }

  describe("fact rows (ADR-0141 decision 1)", () => {
    test("a fold writes one fact with its five provenance fields, and the row names it", async () => {
      await apply("opened", prPayload(201, SHA_B), T1);

      const facts = await prFacts(201);
      assert.equal(facts.length, 1);
      const [fact] = facts;
      assert.ok(fact);
      const { source, account, evidence, handler, run, ...statement } = fact.payload;

      assert.deepEqual(source, { kind: "integration", slug: "github" });
      assert.deepEqual(account, { kind: "credential", accountId: "gh-test-account" });
      assert.deepEqual(evidence, {
        kind: "event_receipt",
        receiptId: `evr-201-${T1.getTime()}`,
        documentId: "doc-test",
      });
      assert.deepEqual(handler, { name: "github-object-state", version: 1 });
      assert.equal(run.kind, "fold");
      assert.match(run.id, /^fold_/);
      assert.equal(statement.via, "push");
      assert.equal(statement.nativeState, "open");
      assert.equal(statement.observedAt, "2026-06-01T00:00:00.000000Z");
      assert.equal((await prRow(201)).stateFactId, fact.id);
    });

    test("a retried receipt and a repeated statement add no fact", async () => {
      await apply("opened", prPayload(202, SHA_B), T1);
      // A new receipt with the same statement: only the time of the row moves.
      await apply("synchronize", prPayload(202, SHA_B), T2);

      const [opened, ...repeated] = await prFacts(202);
      assert.ok(opened);
      assert.deepEqual(repeated, []);
      const confirmed = await prRow(202);
      assert.equal(confirmed.stateFactId, opened.id);
      assert.deepEqual(confirmed.stateDeliveredAt, T2);

      // The retry comes after a newer fact, so the current fact cannot stop it.
      await apply("closed", prPayload(202, SHA_B), T3);
      const beforeRetry = await prFacts(202);
      assert.equal(beforeRetry.length, 2);

      await apply("opened", prPayload(202, SHA_B), T1);
      await apply("closed", prPayload(202, SHA_B), T3);

      assert.deepEqual(await prFacts(202), beforeRetry);
      assert.equal((await prRow(202)).stateFactId, beforeRetry[1]?.id);
    });

    test("a refused older statement is stored, and the state does not change", async () => {
      await apply("closed", prPayload(203, SHA_B), T2);
      const closed = await prRow(203);

      await apply("opened", prPayload(203, SHA_B), T1);

      const facts = await prFacts(203);
      assert.deepEqual(
        facts.map(({ payload }) => [payload.nativeState, payload.observedAt]),
        [
          ["closed", "2026-06-02T00:00:00.000000Z"],
          ["open", "2026-06-01T00:00:00.000000Z"],
        ],
      );
      assert.equal(closed.nativeState, "closed");
      assert.equal(closed.stateFactId, facts[0]?.id);
      assert.deepEqual(await prRow(203), closed);
    });

    test("a row with no fact gets a migrated fact on the next fold", async () => {
      await apply("opened", prPayload(204, SHA_B), T1);
      const written = (await prRow(204)).stateFactId;
      assert.ok(written);
      // An older server writes a row and no fact.
      await db().delete(observations).where(eq(observations.id, written));
      assert.equal((await prRow(204)).stateFactId, null);

      await apply("closed", prPayload(204, SHA_B), T2);

      const [migrated, closed, ...rest] = await prFacts(204);
      assert.ok(migrated && closed);
      assert.deepEqual(rest, []);
      assert.equal(migrated.payload.via, "migrated");
      assert.equal(migrated.payload.nativeState, "open");
      assert.equal(migrated.payload.observedAt, "2026-06-01T00:00:00.000000Z");
      assert.equal(closed.payload.via, "push");
      assert.equal((await prRow(204)).stateFactId, closed.id);
    });

    test("a row that no longer holds its fact gets a migrated fact on the next fold", async () => {
      await apply("opened", prPayload(205, SHA_B), T1);
      // An older server moves the state and does not know `state_fact_id`.
      await db()
        .update(integrationObjects)
        .set({ nativeState: "closed", stateCategory: "abandoned", stateDeliveredAt: T2 })
        .where(eq(integrationObjects.id, (await prRow(205)).id));

      await apply("reopened", prPayload(205, SHA_B), T3);

      const facts = await prFacts(205);
      assert.deepEqual(
        facts.map(({ payload }) => [payload.via, payload.nativeState]),
        [
          ["push", "open"],
          ["migrated", "closed"],
          ["push", "open"],
        ],
      );
      const migrated = facts[1]?.payload;
      assert.ok(migrated?.via === "migrated");
      assert.equal(migrated.stateCategory, "abandoned");
      assert.equal(migrated.observedAt, "2026-06-02T00:00:00.000000Z");
      // The row does not say these, so the fact does not invent them.
      assert.deepEqual([migrated.evidence, migrated.handler, migrated.run], [null, null, null]);
      assert.equal((await prRow(205)).stateFactId, facts[2]?.id);
    });

    test("a failed transaction leaves no fact", async () => {
      await apply("opened", prPayload(206, SHA_B), T1);
      const rowBefore = await prRow(206);
      const factsBefore = await prFacts(206);
      let foldsRan = false;

      await assert.rejects(
        objectStateStore.applyEvents({
          userId,
          facts: [
            pullRequestFact("closed", prPayload(206, SHA_B), T2),
            pullRequestFact("opened", prPayload(207, SHA_B), T2),
          ],
          inTransaction: async (tx) => {
            const written = await tx
              .select({ id: observations.id })
              .from(observations)
              .where(
                and(
                  eq(observations.userId, userId),
                  sql`${observations.payload} -> 'evidence' ->> 'receiptId' in (${`evr-206-${T2.getTime()}`}, ${`evr-207-${T2.getTime()}`})`,
                ),
              );

            foldsRan = written.length === 2;
            throw new Error("the last write fails");
          },
        }),
        /the last write fails/,
      );

      assert.equal(foldsRan, true, "both facts were written before the failure");
      assert.equal(factsBefore.length, 1);
      assert.deepEqual(await prFacts(206), factsBefore);
      assert.deepEqual(await prRow(206), rowBefore);
      assert.deepEqual(await prFacts(207), []);
    });
  });

  describe("fact replay (ADR-0122 slice 2)", () => {
    async function vercelTargetRowId(projectId: string): Promise<string> {
      const rows = await objectStateStore.list(userId, "vercel", { kind: "deployment_target" });
      const row = rows.find(({ thing }) => thing?.key.startsWith(`${projectId}#`));
      assert.ok(row, `${projectId} has a target row`);

      return row.objectId;
    }

    /** Each scenario makes one row, and returns its id. */
    const scenarios = {
      match: async () => {
        await apply("opened", prPayload(301, SHA_B), T1);
        await apply("closed", prPayload(301, SHA_B), T2);

        return (await prRow(301)).id;
      },
      confirmed_later: async () => {
        await apply("opened", prPayload(302, SHA_B), T1);
        await apply("synchronize", prPayload(302, SHA_B), T2);

        return (await prRow(302)).id;
      },
      // The first read has no provider time, so the store orders the two by receipt. The replay
      // orders the second read by its provider time, which is before the first read.
      event_time_order: async () => {
        await foldVercel("replay-order", "failure", T2, null);
        await foldVercel("replay-order", "success", T3, T1);

        return vercelTargetRowId("replay-order");
      },
      // The repeated read at T3 has no fact. It is the reason that the row refused the close of T2.
      confirmation_not_in_facts: async () => {
        await apply("opened", prPayload(304, SHA_B), T1);
        await apply("synchronize", prPayload(304, SHA_B), T3);
        await apply("closed", prPayload(304, SHA_B), T2);

        return (await prRow(304)).id;
      },
      needs_migrated_fact: async () => {
        await apply("opened", prPayload(305, SHA_B), T1);
        const { id } = await prRow(305);
        await db()
          .update(integrationObjects)
          .set({ stateFactId: null })
          .where(eq(integrationObjects.id, id));

        return id;
      },
      // The category does not agree with the native state that the fact gives.
      fault: async () => {
        await apply("opened", prPayload(306, SHA_B), T1);
        const { id } = await prRow(306);
        await db()
          .update(integrationObjects)
          .set({ stateCategory: "resolved" })
          .where(eq(integrationObjects.id, id));

        return id;
      },
    } satisfies Record<(typeof FACT_REPLAY_VERDICTS)[number], () => Promise<string>>;

    for (const [verdict, seed] of Object.entries(scenarios)) {
      test(`the replay check gives ${verdict}`, async () => {
        const objectId = await seed();
        const results = await checkFactReplay(userId);

        assert.equal(results.find((result) => result.objectId === objectId)?.verdict, verdict);
      });
    }
  });
});
