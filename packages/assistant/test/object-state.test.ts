import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { setTimeout } from "node:timers/promises";

import {
  closesOpenAsk,
  type DeploymentStatus,
  type EventTypeForSource,
  factPayloadSchema,
  getObjectDef,
} from "@alfred/contracts";
import { closeConnections, db } from "@alfred/db";
import {
  integrationObjects,
  mcpCatalogRevisions,
  mcpConnections,
  mcpHealthMapping,
  mcpServers,
  observations,
  user,
} from "@alfred/db/schemas";
import { and, eq, sql } from "drizzle-orm";

import {
  approvedMcpHealthExternalId,
  checkFactReplay,
  type FACT_REPLAY_VERDICTS,
  listFactReplayUsers,
  MCP_APPROVED_HEALTH_EVENT_TYPE,
  MCP_APPROVED_HEALTH_KIND,
  objectStateStore,
  parseReceiptEvent,
  type VercelPullEvent,
  VERIFIED_PULL_EVENT_TYPE,
} from "../src/connections/object-state";
import { deliveryInstantFromDate } from "../src/connections/object-state/test-support";
import { githubObjectStateAdapter } from "../src/connections/object-state/github-adapter";
import { reduceGithubEvent } from "../src/connections/object-state/github-reducer";
import {
  defineVerifiedPull,
  type VerifiedPullProvider,
} from "../src/connections/verified-pull/driver";
import { verifyApprovedMcpHealth } from "../src/connections/verified-pull/health";
import {
  vercelVerifiedPullProvider,
  type VercelPullTarget,
} from "../src/connections/verified-pull/vercel";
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
  opts: {
    id?: number;
    merged?: boolean;
    repo?: string;
    /** The provider times of the payload, for example `closed_at`. */
    times?: Partial<Record<"created_at" | "updated_at" | "closed_at" | "merged_at", string>>;
  } = {},
) {
  return {
    pull_request: {
      id: opts.id ?? number,
      number,
      title: `PR ${number}`,
      html_url: `https://github.com/${opts.repo ?? "o/r"}/pull/${number}`,
      merged: opts.merged ?? false,
      head: { sha, ref: "feature" },
      ...opts.times,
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

  function foldVercel(args: {
    projectId: string;
    status: DeploymentStatus;
    at: Date;
    eventTime?: Date | null;
    attemptId?: string;
    targetName?: string | undefined;
  }) {
    const {
      projectId,
      status,
      at,
      targetName,
      eventTime = at,
      attemptId = `deploy-${projectId}`,
    } = args;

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
            providerStatus: status,
            attemptId,
            url: null,
            attemptCreatedAt: eventTime,
            targetName,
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

    await foldVercel({ projectId: "project-a", status: "failure", at: T1 });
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

    await foldVercel({ projectId: "project-b", status: "success", at: T2 });
    await foldVercel({ projectId: "project-a", status: "failure", at: T3 });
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

  test("a deployment target keeps its name when a later read gives none", async () => {
    const named = { projectId: "project-named", targetName: "storefront" };

    await foldVercel({ ...named, status: "failure", at: T1, attemptId: "named-1" });
    await foldVercel({
      ...named,
      targetName: undefined,
      status: "success",
      at: T2,
      attemptId: "named-2",
    });

    const rows = (await objectStateStore.list(userId, "vercel")).filter(({ thing }) =>
      thing?.key.startsWith("project-named#"),
    );

    const target = rows.find(({ kind }) => kind === "deployment_target");

    assert.equal(target?.title, "storefront");
    assert.equal(target.nativeState, "success");
    // An attempt is history, so the name must not find it.
    assert.deepEqual(
      rows.filter(({ title }) => title !== null).map(({ kind }) => kind),
      ["deployment_target"],
    );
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
          sql`${observations.payload} -> 'object' ->> 'kind' = 'pull_request'`,
          sql`${observations.payload} -> 'object' ->> 'externalId' = ${String(number)}`,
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

  async function vercelTargetRow(projectId: string) {
    const rows = await objectStateStore.list(userId, "vercel", { kind: "deployment_target" });
    const row = rows.find(({ thing }) => thing?.key.startsWith(`${projectId}#`));
    assert.ok(row, `${projectId} has a target row`);

    return row;
  }

  async function verdictOf(objectId: string) {
    return (await checkFactReplay(userId)).find((result) => result.objectId === objectId)?.verdict;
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

    test("a repeated statement writes a fact, and a retried receipt changes nothing", async () => {
      await apply("opened", prPayload(202, SHA_B), T1);
      // A new receipt with the same statement.
      await apply("synchronize", prPayload(202, SHA_B), T2);

      const [, repeated, ...rest] = await prFacts(202);
      assert.ok(repeated);
      assert.deepEqual(rest, []);
      const confirmed = await prRow(202);
      assert.equal(confirmed.stateFactId, repeated.id);
      assert.deepEqual(confirmed.stateDeliveredAt, T2);

      await apply("closed", prPayload(202, SHA_B), T3);
      const factsBefore = await prFacts(202);
      const rowBefore = await prRow(202);
      assert.equal(factsBefore.length, 3);

      // Each retry comes after a newer fact, also the retry of the repeat.
      await apply("opened", prPayload(202, SHA_B), T1);
      await apply("synchronize", prPayload(202, SHA_B), T2);
      await apply("closed", prPayload(202, SHA_B), T3);

      assert.deepEqual(await prFacts(202), factsBefore);
      assert.deepEqual(await prRow(202), rowBefore);
    });

    test("a retry cannot win against a row that its first fold lost to", async () => {
      const at = (time: string) => new Date(`2026-06-05T${time}:00Z`);

      // Without a provider time the receipt orders, and with one it does not. So A loses to B, B to
      // C, and a second run of the guards would let A win against C.
      const retried = () =>
        foldVercel({ projectId: "cycle", status: "failure", at: at("12:10"), eventTime: null });

      await retried();
      await foldVercel({
        projectId: "cycle",
        status: "success",
        at: at("12:20"),
        eventTime: at("11:00"),
        attemptId: "deploy-b",
      });
      await foldVercel({
        projectId: "cycle",
        status: "success",
        at: at("12:05"),
        eventTime: at("12:00"),
        attemptId: "deploy-c",
      });
      const before = await vercelTargetRow("cycle");
      assert.equal(before.deploymentId, "deploy-c");

      await retried();

      assert.deepEqual(await vercelTargetRow("cycle"), before);
    });

    test("a close and a reopen in the opposite order leave the pull request open", async () => {
      const closed = { closed_at: "2026-06-01T10:00:00Z", updated_at: "2026-06-01T10:00:00Z" };

      await apply(
        "reopened",
        prPayload(208, SHA_B, { times: { updated_at: "2026-06-01T10:05:00Z" } }),
        T2,
      );
      await apply("closed", prPayload(208, SHA_B, { times: closed }), T3);

      assert.equal((await prRow(208)).nativeState, "open");
      assert.deepEqual(
        (await prFacts(208)).map(({ payload }) => [payload.nativeState, payload.eventTime]),
        [
          ["open", "2026-06-01T10:05:00.000Z"],
          ["closed", "2026-06-01T10:00:00.000Z"],
        ],
      );
      assert.equal(await verdictOf((await prRow(208)).id), "match");
    });

    test("a push payload that already holds the merge does not outrank the merge", async () => {
      const merged = "2026-06-01T10:00:00Z";
      // GitHub built this payload after the merge and after a later comment.
      const late = { updated_at: "2026-06-01T10:01:00Z", closed_at: merged };

      await apply("synchronize", prPayload(209, SHA_B, { times: late }), T1);
      await apply(
        "closed",
        prPayload(209, SHA_B, { merged: true, times: { closed_at: merged, merged_at: merged } }),
        T2,
      );

      assert.equal((await prRow(209)).nativeState, "merged");
    });

    test("an older server that changes an inherited field gets a migrated fact", async () => {
      await apply("opened", prPayload(210, SHA_A), T1);
      // This statement does not name the head sha, so the row keeps it from the first fact.
      await objectStateStore.applyEvent({
        userId,
        event: {
          provider: "github",
          eventType: "pull_request_read",
          payload: {
            githubId: 210,
            nativeState: "open",
            providerEventTime: null,
            title: "PR 210",
            url: "https://github.com/o/r/pull/210",
            repoFullName: "o/r",
            number: 210,
          },
        },
        source: { kind: "integration", slug: "github" },
        account: { kind: "credential", accountId: "gh-test-account" },
        evidence: null,
        deliveredAt: deliveryInstantFromDate(T2),
      });
      const { id, attributes } = await prRow(210);
      const middle = new Date("2026-06-02T12:00:00Z");
      await db()
        .update(integrationObjects)
        .set({
          attributes: sql`${JSON.stringify(attributes)}::jsonb || ${JSON.stringify({ head_sha: SHA_B })}::jsonb`,
          stateDeliveredAt: middle,
        })
        .where(eq(integrationObjects.id, id));
      assert.equal(await verdictOf(id), "needs_migrated_fact");

      await apply("synchronize", prPayload(210, "c".repeat(40)), T3);

      const migrated = (await prFacts(210)).find(({ payload }) => payload.via === "migrated");
      assert.equal(migrated?.payload.attributes["head_sha"], SHA_B);
      assert.equal(await verdictOf(id), "match");
    });

    test("a pointer to a fact of another thing is not a proof, and the repair replaces it", async () => {
      await apply("opened", prPayload(211, SHA_B), T1);
      await apply("opened", prPayload(212, SHA_B), T1);
      const { id } = await prRow(211);
      const foreign = (await prRow(212)).stateFactId;
      await db()
        .update(integrationObjects)
        .set({ stateFactId: foreign })
        .where(eq(integrationObjects.id, id));
      assert.equal(await verdictOf(id), "needs_migrated_fact");

      assert.equal(await objectStateStore.repairStateFact(userId, id), true);
      assert.equal(await verdictOf(id), "match");
      assert.equal(await objectStateStore.repairStateFact(userId, id), false);
    });

    test("a fold that waits for the row lock reads the fact of the new version", async () => {
      await apply("opened", prPayload(213, SHA_B), T1);
      let waiting: Promise<void> | undefined;

      await objectStateStore.applyEvents({
        userId,
        facts: [pullRequestFact("synchronize", prPayload(213, SHA_B), T2)],
        inTransaction: async (tx) => {
          waiting = apply("closed", prPayload(213, SHA_B), T3);

          // Commit only when the second fold waits for this transaction.
          for (let blocked = false; !blocked; ) {
            const { rows } = await tx.execute(
              sql`select 1 from pg_stat_activity where pg_backend_pid() = any(pg_blocking_pids(pid))`,
            );

            blocked = rows.length > 0;
          }
        },
      });
      await waiting;

      assert.deepEqual(
        (await prFacts(213)).map(({ payload }) => [payload.via, payload.nativeState]),
        [
          ["push", "open"],
          ["push", "open"],
          ["push", "closed"],
        ],
      );
    });

    test("an id longer than an identity value still folds, and two projects differ", async () => {
      const attemptId = "d".repeat(1100);

      for (const projectId of ["long-a", "long-b"]) {
        await foldVercel({ projectId, status: "failure", at: T1, attemptId });
      }

      const subjects = await db()
        .select({ subject: observations.subjectIdentity })
        .from(observations)
        .where(
          and(
            eq(observations.userId, userId),
            sql`${observations.payload} -> 'object' ->> 'kind' = 'deployment_target'`,
            sql`${observations.payload} -> 'attributes' ->> 'deployment_id' = ${attemptId}`,
          ),
        );

      assert.equal(subjects.length, 2);
      assert.notDeepEqual(subjects[0], subjects[1]);
    });

    test("the payload refuses the evidence of another route", async () => {
      await apply("opened", prPayload(214, SHA_B), T1);
      const [push] = await prFacts(214);
      assert.ok(push?.payload.via === "push");
      const { evidence: receipt, ...rest } = push.payload;
      const invocation = { kind: "mcp_invocation", invocationId: "mcpi-test" };
      const connection = { kind: "mcp_connection", connectionId: "mcpc-test" };

      const accepts = (payload: Record<string, unknown>) =>
        factPayloadSchema.safeParse(payload).success;

      assert.equal(accepts({ ...rest, evidence: receipt }), true);
      assert.equal(accepts({ ...rest, evidence: invocation }), false);
      assert.equal(accepts({ ...rest, evidence: null }), false);
      assert.equal(accepts({ ...rest, via: "read", evidence: null }), true);
      assert.equal(accepts({ ...rest, via: "read", evidence: receipt }), false);
      assert.equal(accepts({ ...rest, via: "read", evidence: invocation }), false);
      assert.equal(
        accepts({ ...rest, via: "read", evidence: invocation, account: connection }),
        true,
      );
    });

    test("a relayed event sets no state, and the direct read that it starts does", async () => {
      const reading = {
        projectId: "confirm",
        status: "failure",
        providerStatus: "ERROR",
        attemptId: "dpl_confirm",
        url: "https://confirm.vercel.app",
        attemptCreatedAt: T1,
      } as const;

      const relayed = parseReceiptEvent("github", "repository_dispatch", {
        action: "vercel.deployment.error",
        client_payload: {
          id: reading.attemptId,
          url: reading.url,
          environment: vercelTarget.environment,
          git: { ref: vercelTarget.branch },
          project: { id: reading.projectId, name: "confirm" },
        },
        repository: { full_name: vercelTarget.repoFullName },
      });

      assert.equal(relayed, null);

      const outcomes: string[] = [];

      await defineVerifiedPull({
        ...vercelVerifiedPullProvider,
        readPointers: async () => [
          { target: { ...vercelTarget, projectId: reading.projectId }, deliveredAt: T2 },
        ],
        openSession: async () => ({}),
        accountOf: () => ({ kind: "credential", accountId: "vercel-test-account" }),
        readStatus: async (_session, target) =>
          target.projectId === reading.projectId ? reading : null,
        toActivityItem: (result) => {
          if (result.target.projectId === reading.projectId) outcomes.push(result.outcome);

          return {
            id: "test",
            provider: "vercel",
            source: "direct_api",
            activityCategory: "deploy",
            providerKind: "vercel.deployment_status",
            title: "test",
            occurredAt: T1.toISOString(),
          };
        },
      } satisfies VerifiedPullProvider<VercelPullEvent, VercelPullTarget, object, never>).gather({
        userId,
        digestItems: [],
      });

      assert.deepEqual(outcomes, ["applied"]);

      const { objectId } = await vercelTargetRow("confirm");

      const [row] = await db()
        .select()
        .from(integrationObjects)
        .where(eq(integrationObjects.id, objectId));

      assert.equal(row?.source, "vercel");
      assert.equal(row.accountId, "vercel-test-account");
      // The creation time of the deployment does not date its failure (ADR-0141 decision 8).
      assert.equal(row.providerEventAt, null);
    });

    test("an MCP health fact has the time before its read", async () => {
      const endpoint = new URL(`https://mcp-${randomUUID()}.example.test/mcp`);

      const [server] = await db()
        .insert(mcpServers)
        .values({
          userId,
          canonicalResource: endpoint.href,
          endpointUrl: endpoint.href,
          endpointOrigin: endpoint.origin,
        })
        .returning();

      assert.ok(server);

      const [connection] = await db()
        .insert(mcpConnections)
        .values({
          userId,
          serverId: server.id,
          instanceKey: "default",
          label: "Tracker",
          status: "ready",
        })
        .returning();

      assert.ok(connection);

      const [catalog] = await db()
        .insert(mcpCatalogRevisions)
        .values({
          connectionId: connection.id,
          revisionHash: "sha256:catalog",
          descriptors: [],
          descriptorHashes: { list_items: "sha256:items" },
          readOnlyHints: { list_items: true },
          toolCount: 1,
        })
        .returning();

      assert.ok(catalog);
      await db()
        .update(mcpConnections)
        .set({ currentCatalogRevisionId: catalog.id })
        .where(eq(mcpConnections.id, connection.id));
      await db()
        .insert(mcpHealthMapping)
        .values({
          userId,
          connectionId: connection.id,
          remoteName: "list_items",
          descriptorHash: "sha256:items",
          definition: {
            itemsPath: "items",
            identityProvider: "linear",
            fields: { identity: "id", state: "state", title: "", url: "" },
            stateMappings: [{ token: "Done", state: "resolved" }],
            arguments: {},
          },
        });

      let sentAt = Number.NaN;

      const [result] = await verifyApprovedMcpHealth(
        {
          userId,
          loops: [
            {
              documentId: "doc-health",
              subject: "ENG-482 Fix the export",
              from: "Linear <notifications@linear.app>",
            },
          ],
        },
        {
          async callApprovedHealthRead() {
            sentAt = Date.now();
            await setTimeout(50);

            return {
              invocationId: "mcpi-health",
              envelope: {
                connectionId: connection.id,
                toolName: "list_items",
                catalogRevision: catalog.revisionHash,
                outcome: "completed",
                provenance: {
                  isError: false,
                  hasStructuredContent: true,
                  outputSchemaValidated: false,
                  contentBlockCount: 0,
                  contentKinds: {},
                },
                result: {
                  content: [],
                  structuredContent: { items: [{ id: "issue:eng-482", state: "Done" }] },
                },
              },
            };
          },
        },
      );

      const readAt = result?.state?.stateDeliveredAt;
      assert.ok(readAt, result?.detail ?? "no result");
      assert.ok(readAt.getTime() <= sentAt);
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
    /** Each scenario makes one row, and returns its id. */
    const scenarios = {
      match: async () => {
        await apply("opened", prPayload(301, SHA_B), T1);
        await apply("closed", prPayload(301, SHA_B), T2);

        return (await prRow(301)).id;
      },
      // One creation time is unknown, so the pairs give a cycle: `newer` beats `older` by creation,
      // `unknown` beats `newer` by check, and `older` beats `unknown` by check. The store compares
      // only with the held row, and it keeps `newer`. The replay drops `older` first, so `unknown`
      // wins.
      event_time_order: async () => {
        const projectId = "replay-order";

        const fold = (
          attemptId: string,
          status: DeploymentStatus,
          at: Date,
          created: Date | null,
        ) => foldVercel({ projectId, attemptId, status, at, eventTime: created });

        await fold("older", "failure", T3, new Date("2026-05-01T00:00:00Z"));
        await fold("unknown", "failure", T2, null);
        await fold("newer", "success", T1, new Date("2026-05-02T00:00:00Z"));

        return (await vercelTargetRow(projectId)).objectId;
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
        assert.equal(await verdictOf(await seed()), verdict);
      });
    }

    test("a repeat that kept a late statement out is in the facts", async () => {
      await apply("opened", prPayload(304, SHA_B), T1);
      await apply("synchronize", prPayload(304, SHA_B), T3);
      await apply("closed", prPayload(304, SHA_B), T2);

      const { id, nativeState } = await prRow(304);
      assert.equal(nativeState, "open");
      assert.equal(await verdictOf(id), "match");
    });

    const impossible = {
      "a delivery time that moves back": { stateDeliveredAt: new Date("2026-05-01T00:00:00Z") },
      "a state that changes with no new time": {
        nativeState: "closed",
        stateCategory: "abandoned",
      },
      "the thing key of another pull request": { key: "https://github.com/o/r/pull/444" },
    } satisfies Record<string, Partial<typeof integrationObjects.$inferInsert>>;

    for (const [index, [name, change]] of Object.entries(impossible).entries()) {
      test(`${name} is a fault`, async () => {
        const number = 310 + index;
        await apply("opened", prPayload(number, SHA_B), T1);
        const { id } = await prRow(number);
        await db().update(integrationObjects).set(change).where(eq(integrationObjects.id, id));

        assert.equal(await verdictOf(id), "fault");
      });
    }

    test("a user with only orphan facts is in the default report", async () => {
      const orphan = `${userId}-orphan`;
      await db()
        .insert(user)
        .values({ id: orphan, name: "Orphan", email: `${orphan}@example.test` });

      try {
        await objectStateStore.applyEvent({
          userId: orphan,
          ...pullRequestFact("opened", prPayload(320, SHA_B), T1),
        });
        await db().delete(integrationObjects).where(eq(integrationObjects.userId, orphan));

        assert.ok((await listFactReplayUsers()).includes(orphan));
        assert.deepEqual(
          (await checkFactReplay(orphan)).map(({ objectId, verdict }) => [objectId, verdict]),
          [[null, "fault"]],
        );
      } finally {
        await db().delete(user).where(eq(user.id, orphan));
      }
    });
  });
});
