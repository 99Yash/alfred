/**
 * A model outage must not hide a mail. The classify step stores the default label at the first
 * failure, so each reader sees the mail as unjudged, and it tries again until a model answers.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, mock, test } from "node:test";

import { _setRouteOverrideForTests } from "@alfred/ai/test-support";
import {
  TRIAGE_FALLBACK_MODEL,
  TRIAGE_WORKFLOW_SLUG,
  type TriageCategory,
} from "@alfred/contracts";
import { closeConnections, db } from "@alfred/db";
import { credentialBinding, credentialVault } from "@alfred/db/credential-vault";
import {
  agentRuns,
  documents,
  emailTriage,
  integrationCredentials,
  user,
} from "@alfred/db/schemas";
import { MockLanguageModelV4 } from "ai/test";
import { and, eq } from "drizzle-orm";

import type { StepContext, StepResult } from "../../src/execution/registry";
import { emailTriageWorkflow } from "../../src/triage/email-triage";
import type { EmailTriageOperationState } from "../../src/triage/workflow-operations";
import { dbBackedSkip } from "../support/db-backed";
import { applyServerEnvFixtures } from "../support/server-env";

const SKIP = dbBackedSkip("database");

const step = emailTriageWorkflow.steps.classify;

const NOW = new Date("2027-01-02T09:00:00.000Z");

/**
 * The policy, written out on purpose: a change of the schedule must change this list too. The
 * first three waits cover a short provider fault. The last two cover an outage that a person must
 * end, such as empty gateway credit, up to one night.
 */
const EXPECTED_WAITS_MS = [
  60_000, // 1 minute
  300_000, // 5 minutes
  1_200_000, // 20 minutes
  3_600_000, // 1 hour
  21_600_000, // 6 hours
];

type GenResult = Awaited<ReturnType<MockLanguageModelV4["doGenerate"]>>;

function verdict(category: TriageCategory): GenResult {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify({ category, confidence: 0.9, rationale: "A verdict." }),
      },
    ],
    finishReason: { unified: "stop", raw: "stop" },
    usage: {
      inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 1, text: 1, reasoning: 0 },
    },
    warnings: [],
  };
}

describe("the classify step with a model that fails", { skip: SKIP }, () => {
  const userId = `test-classify-retry-${randomUUID()}`;
  const accountId = randomUUID();
  let restoreRoute: () => void;
  /** What the model does on the next call. A string is the message of the error that it throws. */
  let answer: TriageCategory | { error: string };
  /** The labels that Gmail gives for each message now. */
  let liveLabels: string[];

  before(async () => {
    applyServerEnvFixtures();
    mock.timers.enable({ apis: ["Date"], now: NOW });
    mock.method(globalThis, "fetch", async () =>
      Response.json({ id: "msg", threadId: "thread", labelIds: liveLabels }),
    );

    const model = new MockLanguageModelV4({
      provider: "mock",
      modelId: "mock-triage",
      doGenerate: async () => {
        if (typeof answer === "object") throw new Error(answer.error);

        return verdict(answer);
      },
    });

    restoreRoute = _setRouteOverrideForTests(["cheap"], {
      model: () => model,
      inputWindowTokens: async () => 100_000,
    });

    await db()
      .insert(user)
      .values({ id: userId, name: "Test User", email: `${userId}@example.test` });
    // The live label read opens the token, so it must be sealed.
    const credential = { id: randomUUID(), userId };

    const seal = (field: "accessToken" | "refreshToken") =>
      credentialVault().seal(field, credentialBinding(integrationCredentials[field], credential));

    await db()
      .insert(integrationCredentials)
      .values({
        id: credential.id,
        userId,
        provider: "google",
        accountId,
        accountLabel: `${userId}@example.test`,
        accessToken: seal("accessToken"),
        refreshToken: seal("refreshToken"),
        expiresAt: new Date(NOW.getTime() + 86_400_000),
        scopes: [],
        status: "active",
      });
  });

  beforeEach(() => {
    answer = { error: "the gateway credit is empty" };
    liveLabels = ["INBOX"];
  });

  after(async () => {
    restoreRoute();
    mock.restoreAll();
    mock.timers.reset();
    await db().delete(user).where(eq(user.id, userId));
    await closeConnections();
  });

  async function seedMail(mail: { threadId?: string; content?: string; authoredAt?: Date } = {}) {
    const threadId = mail.threadId ?? `thread_${randomUUID()}`;
    const documentId = `doc_${randomUUID().slice(0, 12)}`;
    await db()
      .insert(documents)
      .values({
        id: documentId,
        userId,
        accountId,
        source: "gmail",
        sourceId: `msg_${randomUUID()}`,
        sourceThreadId: threadId,
        title: "Invoice due today",
        content: mail.content ?? "Your invoice is due today.",
        contentHash: randomUUID(),
        authoredAt: mail.authoredAt ?? NOW,
        metadata: { from: "Billing <billing@vendor.example>", labelIds: ["INBOX"] },
      });

    return { threadId, documentId };
  }

  /** One run of the workflow. `attempt` rises for each call, as the executor raises it. */
  async function startRun(initial: EmailTriageOperationState) {
    const [run] = await db()
      .insert(agentRuns)
      .values({ userId, workflowSlug: TRIAGE_WORKFLOW_SLUG, currentStep: "classify", attempt: 0 })
      .returning({ id: agentRuns.id });

    assert.ok(run);
    const runId = run.id;
    let state = initial;
    let attempt = 0;

    return {
      runId,
      async classify(): Promise<StepResult<EmailTriageOperationState>> {
        attempt += 1;
        await db().update(agentRuns).set({ attempt }).where(eq(agentRuns.id, runId));

        const ctx: StepContext<EmailTriageOperationState> = {
          runId,
          userId,
          idempotencyKey: randomUUID(),
          attempt,
          fence: { generation: 0 },
          state,
          transcript: [],
          log: async () => {},
          trace: () => {},
        };

        const result = await step.run(ctx);
        state = result.state;

        return result;
      },
    };
  }

  async function storedRow(threadId: string) {
    const [row, ...others] = await db()
      .select()
      .from(emailTriage)
      .where(and(eq(emailTriage.userId, userId), eq(emailTriage.sourceThreadId, threadId)));

    assert.ok(row, "the thread must have a row");
    assert.equal(others.length, 0);

    return row;
  }

  test("it waits on the schedule with an unjudged row, then the default label stays", async () => {
    const { threadId, documentId } = await seedMail();
    const run = await startRun({ documentId });
    const waits: number[] = [];
    let result = await run.classify();

    while (result.kind === "defer" && waits.length <= EXPECTED_WAITS_MS.length) {
      waits.push(result.retryAt.getTime() - NOW.getTime());
      const waiting = await storedRow(threadId);
      assert.equal(waiting.model, TRIAGE_FALLBACK_MODEL);
      assert.equal(waiting.category, "fyi");
      result = await run.classify();
    }

    assert.deepEqual(waits, EXPECTED_WAITS_MS);
    assert.equal(result.kind, "next", "the run goes on after the last retry");
    const row = await storedRow(threadId);
    assert.equal(row.category, "fyi");
    assert.equal(row.model, TRIAGE_FALLBACK_MODEL);
    assert.match(row.rationale ?? "", /gateway credit is empty/);
  });

  test("a retry that reaches the model replaces the default with the verdict", async () => {
    const { threadId, documentId } = await seedMail();
    const run = await startRun({ documentId });
    assert.equal((await run.classify()).kind, "defer");

    answer = "urgent";
    const result = await run.classify();

    assert.equal(result.kind, "next");
    assert.equal(result.state.category, "urgent");
    const row = await storedRow(threadId);
    assert.equal(row.category, "urgent");
    assert.notEqual(row.model, TRIAGE_FALLBACK_MODEL);
  });

  test("a new mail that waits does not keep the verdict of an older mail in the thread", async () => {
    const older = await seedMail({ authoredAt: new Date(NOW.getTime() - 3_600_000) });
    answer = "news";
    await (await startRun({ documentId: older.documentId })).classify();
    assert.equal((await storedRow(older.threadId)).category, "news");

    answer = { error: "the gateway credit is empty" };
    const newer = await seedMail({ threadId: older.threadId });
    const result = await (await startRun({ documentId: newer.documentId })).classify();

    assert.equal(result.kind, "defer");
    const row = await storedRow(older.threadId);
    assert.equal(row.documentId, newer.documentId);
    assert.equal(row.category, "fyi", "the rail hides `news`, so it must not stay");
  });

  test("a forced run that waited ends when another run judged the mail", async () => {
    const { threadId, documentId } = await seedMail();
    const waiting = await startRun({ documentId, reason: "reply", force: true });
    assert.equal((await waiting.classify()).kind, "defer");

    answer = "action";
    const other = await startRun({ documentId, reason: "reply", force: true });
    assert.equal((await other.classify()).kind, "next");

    answer = "promo";
    const result = await waiting.classify();

    assert.equal(result.kind, "done");
    const row = await storedRow(threadId);
    assert.equal(row.category, "action");
    assert.equal(row.runId, other.runId);
  });

  test("a forced run that fails keeps the verdict that the mail has, and a retry updates it", async () => {
    const { threadId, documentId } = await seedMail();
    answer = "reply";
    await (await startRun({ documentId })).classify();

    answer = { error: "the gateway credit is empty" };
    const forced = await startRun({ documentId, reason: "reply", force: true });
    assert.equal((await forced.classify()).kind, "defer");
    assert.equal((await storedRow(threadId)).category, "reply");

    answer = "done";
    assert.equal((await forced.classify()).kind, "next");
    assert.equal((await storedRow(threadId)).category, "done");
  });

  test("a forced run that uses all its retries reports the verdict that stands", async () => {
    const { threadId, documentId } = await seedMail();
    answer = "reply";
    await (await startRun({ documentId })).classify();

    answer = { error: "the gateway credit is empty" };
    const forced = await startRun({ documentId, reason: "reply", force: true });
    let result = await forced.classify();

    for (const _ of EXPECTED_WAITS_MS) result = await forced.classify();

    assert.equal(result.kind, "next");
    assert.equal(result.state.category, "reply");
    assert.equal((await storedRow(threadId)).category, "reply");
  });

  test("an exposed secret is urgent at once, with no model", async () => {
    const { threadId, documentId } = await seedMail({
      content: "Your API key was leaked in a public repository.",
    });

    const result = await (await startRun({ documentId })).classify();

    assert.equal(result.kind, "next", "the security check does not wait");
    assert.equal(result.state.category, "urgent");
    assert.equal((await storedRow(threadId)).category, "urgent");
  });

  test("an error with a NUL character still stores the row", async () => {
    answer = { error: "bad \u0000 body" };
    const { threadId, documentId } = await seedMail();

    assert.equal((await (await startRun({ documentId })).classify()).kind, "defer");
    assert.equal((await storedRow(threadId)).model, TRIAGE_FALLBACK_MODEL);
  });

  test("a mail that left the inbox during the wait gets no verdict", async () => {
    const { threadId, documentId } = await seedMail();
    const run = await startRun({ documentId });
    await run.classify();

    liveLabels = ["SPAM"];
    answer = "action";
    const result = await run.classify();

    assert.equal(result.kind, "done");
    assert.equal((await storedRow(threadId)).model, TRIAGE_FALLBACK_MODEL);
  });
});
