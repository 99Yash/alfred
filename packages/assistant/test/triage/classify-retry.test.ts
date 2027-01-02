/**
 * A model outage must not hide a mail as `fyi`. The classify step waits and tries again, and it
 * writes the default label only after the last retry.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";

import { _setRouteOverrideForTests } from "@alfred/ai/test-support";
import { TRIAGE_WORKFLOW_SLUG } from "@alfred/contracts";
import { closeConnections, db } from "@alfred/db";
import {
  agentRuns,
  documents,
  emailTriage,
  integrationCredentials,
  user,
} from "@alfred/db/schemas";
import { eq } from "drizzle-orm";

import type { StepContext } from "../../src/execution/registry";
import { emailTriageWorkflow } from "../../src/triage/email-triage";
import type { EmailTriageOperationState } from "../../src/triage/workflow-operations";
import { dbBackedSkip } from "../support/db-backed";
import { applyServerEnvFixtures } from "../support/server-env";
import { unsealedTestSecret } from "../support/unsealed-secret";

const SKIP = dbBackedSkip("database");

const step = emailTriageWorkflow.steps.classify;

describe("the classify step with a model that fails", { skip: SKIP }, () => {
  const userId = `test-classify-retry-${randomUUID()}`;
  const accountId = randomUUID();
  const documentId = `doc_${randomUUID().slice(0, 12)}`;
  let runId: string;
  let restoreRoute: () => void;

  before(async () => {
    applyServerEnvFixtures();
    restoreRoute = _setRouteOverrideForTests(["cheap"], {
      model: () => {
        throw new Error("the gateway credit is empty");
      },
      inputWindowTokens: async () => 100_000,
    });

    await db()
      .insert(user)
      .values({ id: userId, name: "Test User", email: `${userId}@example.test` });
    await db()
      .insert(integrationCredentials)
      .values({
        userId,
        provider: "google",
        accountId,
        accountLabel: `${userId}@example.test`,
        accessToken: unsealedTestSecret("access-token"),
        refreshToken: unsealedTestSecret("refresh-token"),
        expiresAt: new Date(Date.now() + 3_600_000),
        scopes: [],
        status: "active",
      });
    await db()
      .insert(documents)
      .values({
        id: documentId,
        userId,
        accountId,
        source: "gmail",
        sourceId: `msg_${randomUUID()}`,
        sourceThreadId: `thread_${randomUUID()}`,
        title: "Invoice due today",
        content: "Your invoice is due today.",
        contentHash: randomUUID(),
        authoredAt: new Date(),
        metadata: { from: "Billing <billing@vendor.example>", labelIds: ["INBOX"] },
      });

    const [run] = await db()
      .insert(agentRuns)
      .values({ userId, workflowSlug: TRIAGE_WORKFLOW_SLUG, currentStep: "classify", attempt: 1 })
      .returning({ id: agentRuns.id });

    assert.ok(run);
    runId = run.id;
  });

  after(async () => {
    restoreRoute();
    await db().delete(user).where(eq(user.id, userId));
    await closeConnections();
  });

  const storedRows = () => db().select().from(emailTriage).where(eq(emailTriage.userId, userId));

  const classify = (state: EmailTriageOperationState) => {
    const ctx: StepContext<EmailTriageOperationState> = {
      runId,
      userId,
      idempotencyKey: randomUUID(),
      attempt: 1,
      fence: { generation: 0 },
      state,
      transcript: [],
      log: async () => {},
      trace: () => {},
    };

    return step.run(ctx);
  };

  test("it waits longer each time and stores no label, then it stores the default", async () => {
    let state: EmailTriageOperationState = { documentId };
    let result = await classify(state);
    const waits: number[] = [];

    while (result.kind === "defer") {
      assert.deepEqual(await storedRows(), [], "a mail that waits has no label");
      waits.push(result.retryAt.getTime() - Date.now());
      assert.ok(waits.length < 20, "the retries must end");
      state = result.state;
      result = await classify(state);
    }

    assert.ok(waits.length > 0, "the first failure must not store a label");
    assert.deepEqual(
      waits,
      waits.toSorted((a, b) => a - b),
    );

    const total = waits.reduce((sum, wait) => sum + wait, 0);
    assert.ok(total > 6 * 3_600_000, "the retries must last longer than an outage of some hours");

    assert.equal(result.kind, "next", "the run goes on after the last retry");
    const [row, ...others] = await storedRows();
    assert.equal(others.length, 0);
    assert.equal(row?.model, "fallback");
    assert.match(row.rationale ?? "", /gateway credit is empty/);
  });
});
