/**
 * A workflow activation card that waits from before the rename holds the old name,
 * `system.activate_workflow` (run-surface.md decision 16). An approve click must take the
 * activation path: the saved contract is checked and refreshed, not approved as sent.
 * Skipped without `DATABASE_URL`.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, describe, test } from "node:test";

import { closeConnections, db } from "@alfred/db";
import { closeRedis } from "@alfred/db/redis";
import { actionStagings, agentRuns, user } from "@alfred/db/schemas";
import { eq, inArray } from "drizzle-orm";

import { prepareStagedApproval } from "../../src/automation/approval-activation";
import { postgresStagingStore } from "../../src/tool-runtime/internal/dispatch/staging-store";
import { dbBackedSkip } from "../support/db-backed";

const SKIP = dbBackedSkip("database");

const ID_PREFIX = "test-activation-rename-";

const createdUserIds: string[] = [];

describe("an activation card from before the tool rename", { skip: SKIP }, () => {
  after(async () => {
    if (createdUserIds.length > 0) {
      await db().delete(user).where(inArray(user.id, createdUserIds));
    }

    await closeRedis();
    await closeConnections();
  });

  test("an approve click checks its contract, as for a card under the path", async () => {
    const userId = `${ID_PREFIX}${randomUUID()}`;
    createdUserIds.push(userId);
    await db()
      .insert(user)
      .values({ id: userId, name: "Rename User", email: `${userId}@example.test` });
    const runId = `run_${randomUUID().slice(0, 12)}`;

    await db().insert(agentRuns).values({
      id: runId,
      userId,
      workflowSlug: "chat",
      currentStep: "dispatch-tools",
      status: "waiting",
    });

    // The old server staged it. The saved input is not a valid contract.
    const { row } = await postgresStagingStore.upsertStaging({
      userId,
      runId,
      stepId: "dispatch-tools",
      toolCallId: `tc_${randomUUID().slice(0, 12)}`,
      toolName: "system.activate_workflow",
      integration: "system",
      riskTier: "high",
      proposedInput: {},
      displayInput: {},
      proposedInputHash: `hash_${randomUUID()}`,
      requestHash: `req_${randomUUID()}`,
      requiresApproval: true,
      status: "pending",
    });

    const [saved] = await db()
      .select({ rowVersion: actionStagings.rowVersion })
      .from(actionStagings)
      .where(eq(actionStagings.id, row.id));

    assert.ok(saved, "the card is saved");

    const prepared = await prepareStagedApproval({
      userId,
      stagingId: row.id,
      expectedRowVersion: saved.rowVersion,
      editedInput: undefined,
    });

    assert.deepEqual(prepared, {
      kind: "invalid",
      message: "The workflow activation contract is invalid.",
    });
  });
});
