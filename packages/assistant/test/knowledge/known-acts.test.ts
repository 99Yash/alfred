import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";

import { credentialActService } from "@alfred/contracts";
import { closeConnections, db } from "@alfred/db";
import { actionStagings, agentRuns, user, type NewActionStaging } from "@alfred/db/schemas";
import { inArray } from "drizzle-orm";

import { openConnect, recordConnectionAct } from "../../src/connections/connection-acts";
import { ensureConnection } from "../../src/connections/mcp/persistence";
import { readKnownActs } from "../../src/knowledge/known-acts";
import { seedMcpInvocationForTests } from "../../src/tool-runtime/mcp/test-support";
import { dbBackedSkip } from "../support/db-backed";
import { applyServerEnvFixtures } from "../support/server-env";

/** DB-backed: the one reader of the known acts (#2061). */
const SKIP = dbBackedSkip("database");

const mailAt = new Date();

const minutes = (offset: number) => new Date(mailAt.getTime() + offset * 60_000);

describe("readKnownActs", { skip: SKIP }, () => {
  const userId = `test-known-acts-${randomUUID()}`;
  const otherId = `${userId}-other`;
  let runId: string;

  /** An autonomous write on Vercel that succeeded two minutes before the mail. */
  async function stage(values: Partial<NewActionStaging> = {}): Promise<string> {
    const key = randomUUID();

    const [row] = await db()
      .insert(actionStagings)
      .values({
        userId,
        runId,
        stepId: "dispatch-tools",
        toolCallId: key,
        toolName: "vercel.redeploy",
        integration: "vercel",
        riskTier: "high",
        proposedInput: {},
        proposedInputHash: key,
        effectKey: key,
        attemptKey: key,
        requestHash: key,
        requiresApproval: false,
        status: "executed",
        outcome: "succeeded",
        createdAt: minutes(-3),
        executedAt: minutes(-2),
        ...values,
      })
      .returning({ id: actionStagings.id });

    assert.ok(row);

    return row.id;
  }

  async function stageMcp(remoteName: string, endpoint: string, sent: boolean): Promise<void> {
    const connection = await ensureConnection({
      userId,
      label: `label of ${remoteName}`,
      instanceKey: "default",
      canonicalResource: endpoint,
      endpoint: new URL(endpoint),
    });

    await seedMcpInvocationForTests({
      userId,
      stagingId: await stage({ toolName: "mcp.call", integration: "mcp" }),
      connectionId: connection.id,
      remoteName,
      argsHash: randomUUID(),
      deliveryPossibleAt: sent ? minutes(-3) : null,
    });
  }

  before(async () => {
    applyServerEnvFixtures();
    await db()
      .insert(user)
      .values(
        [userId, otherId].map((id) => ({ id, name: "Test User", email: `${id}@example.test` })),
      );

    const [run] = await db()
      .insert(agentRuns)
      .values({ userId, workflowSlug: "chat", currentStep: "dispatch-tools" })
      .returning({ id: agentRuns.id });

    assert.ok(run);
    runId = run.id;
  });

  after(async () => {
    await db()
      .delete(user)
      .where(inArray(user.id, [userId, otherId]));
    await closeConnections();
  });

  const read = (at: Date) => readKnownActs({ userId, window: { start: at, end: at } });

  test("it returns the acts that can explain a mail, and no others", async () => {
    await openConnect({ userId, service: credentialActService("google") });
    await openConnect({ userId: otherId, service: credentialActService("google") });
    await recordConnectionAct(
      {
        userId,
        kind: "disconnect",
        service: credentialActService("vercel"),
        account: { kind: "credential", accountId: "team_1" },
        accountLabel: "team one",
        startedAt: minutes(-50),
      },
      "own",
    );

    // The user approved it hours after the proposal, so the time of the approval counts.
    await stage({ createdAt: minutes(-600), decidedAt: minutes(-20) });
    // An attempt claimed the call and stopped. The user then refused to run it again.
    await stage({
      outcome: "refused",
      status: "rejected",
      dispatchClaimedAt: minutes(-10),
      executedAt: null,
    });
    await stage({ outcome: "failed", createdAt: minutes(-4) });
    await stageMcp("sentry_write", "https://mcp.sentry.dev/mcp", true);

    // None of these is a known act near the mail.
    await stageMcp("never_sent", "https://tools.example.test/mcp", false);
    await stage({ outcome: "awaiting_approval", status: "pending", executedAt: null });
    await stage({ outcome: "refused", status: "rejected", executedAt: null });
    await stage({ riskTier: "low" });
    await stage({ integration: "system" });
    await stage({ createdAt: minutes(-120), executedAt: minutes(-119) });

    const { acts, capped } = await read(mailAt);

    assert.equal(capped, false);
    assert.deepEqual(
      acts.map((act) => [
        act.actor === "alfred" ? act.tool : act.act,
        act.serviceName,
        act.accountLabel,
        act.outcome,
      ]),
      [
        ["disconnect", "Vercel", "team one", "done"],
        ["vercel.redeploy", "Vercel", null, "done"],
        ["vercel.redeploy", "Vercel", null, "unknown"],
        ["vercel.redeploy", "Vercel", null, "failed"],
        ["sentry_write", "Sentry", "label of sentry_write", "done"],
        ["connect", "Google", null, null],
      ],
    );
  });

  test("the cap keeps the newest acts and says that it cut the list", async () => {
    const later = minutes(300);

    await Promise.all(
      Array.from({ length: 51 }, (_, index) => {
        const at = new Date(later.getTime() - index * 1000);

        return stage({ createdAt: at, executedAt: at });
      }),
    );

    const { acts, capped } = await read(later);

    assert.equal(capped, true);
    assert.equal(acts.length, 50);
    assert.deepEqual(acts.at(-1)?.startedAt, later);
  });
});
