import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";

import {
  STANDING_INSTRUCTION_SCHEMA_VERSION,
  standingInstructionTargetKey,
  SUPPRESSION_EFFECTS,
  standingInstructionValueSchema,
  getStringPath,
} from "@alfred/contracts";
import { closeConnections, db } from "@alfred/db";
import { observations, user, instructions } from "@alfred/db/schemas";
import { eq, inArray, like } from "drizzle-orm";

import { closeReplicachePokeBridge } from "@alfred/assistant/realtime";
import {
  editStandingInstruction,
  forgetStandingInstruction,
  listStandingInstructions,
} from "@alfred/assistant/knowledge";
// The v1 writer is not in the `knowledge` barrel.
import { rememberSenderSuppression } from "../../src/knowledge/sender-suppression";
// Internal constant, not in the `knowledge` barrel.
import { STANDING_INSTRUCTION_LIST_LIMIT } from "@alfred/assistant/knowledge/standing-instructions";
import { closeRedis } from "@alfred/db/redis";
import { TEST_USER_CLAIM, TEST_USER_CLAIM_COLUMNS } from "../support/claims";
import { dbBackedSkip } from "../support/db-backed";

const SKIP = dbBackedSkip("database");

const ID_PREFIX = "test-standing-manage-";

const createdUserIds: string[] = [];

async function seedUser(): Promise<string> {
  const userId = `${ID_PREFIX}${randomUUID()}`;
  createdUserIds.push(userId);
  await db()
    .insert(user)
    .values({ id: userId, name: "Manage Test User", email: `${userId}@example.test` });

  return userId;
}

async function remember(userId: string, email: string, label: string): Promise<string> {
  const result = await rememberSenderSuppression({
    userId,
    senderEmail: email,
    senderLabel: label,
    provenance: TEST_USER_CLAIM,
  });

  assert.equal(result.ok, true);

  return result.factId;
}

function instructionValue(email: string, label: string) {
  return standingInstructionValueSchema.parse({
    schemaVersion: STANDING_INSTRUCTION_SCHEMA_VERSION,
    action: "suppress",
    surface: "open_loop",
    target: {
      kind: "sender_email",
      email,
      label,
      accountId: null,
    },
    effects: [...SUPPRESSION_EFFECTS],
    directive: `Stop surfacing reminders and briefing items from ${label}.`,
    phrasing: `stop surfacing ${label}`,
  });
}

describe("standing instruction management (DB-backed)", { skip: SKIP }, () => {
  before(async () => {
    await db()
      .delete(user)
      .where(like(user.id, `${ID_PREFIX}%`));
  });

  after(async () => {
    if (createdUserIds.length > 0) {
      await db().delete(user).where(inArray(user.id, createdUserIds));
    }

    await closeReplicachePokeBridge();
    await closeRedis();
    await closeConnections();
  });

  test("list returns active instructions with their factIds", async () => {
    const userId = await seedUser();
    const factId = await remember(userId, "noisy@example.com", "Noisy Sender");

    const listed = await listStandingInstructions(userId);
    const { instructions } = listed;
    assert.equal(listed.totalActive, 1);
    assert.equal(listed.truncated, false);
    assert.equal(instructions.length, 1);
    assert.equal(instructions[0]?.factId, factId);
    const [target] = instructions[0].instruction.targets;
    assert.ok(target);
    assert.equal(standingInstructionTargetKey(target), "sender_email:noisy@example.com");
    // A v1 row lists as v2, with the four effects it enforces (ADR-0113 plan decision 2).
    assert.equal(instructions[0].schemaVersion, 1);
    assert.deepEqual(instructions[0].instruction.effects.map((effect) => effect.kind).toSorted(), [
      "block_reply_draft",
      "block_todo_suggestion",
      "demote_demand",
      "exclude_briefing_priority",
    ]);
  });

  test("list caps model-facing instructions and reports truncation metadata", async () => {
    const userId = await seedUser();
    await db()
      .insert(instructions)
      .values(
        Array.from({ length: STANDING_INSTRUCTION_LIST_LIMIT + 101 }, (_, i) => ({
          userId,
          value: instructionValue(`sender-${i}@example.com`, `Sender ${i}`),
          status: "confirmed" as const,
          evidence: TEST_USER_CLAIM_COLUMNS.evidence,
          producer: TEST_USER_CLAIM_COLUMNS.producer,
          validFrom: new Date(Date.UTC(2026, 0, 1, 0, i)),
          validUntil: null,
        })),
      );

    const listed = await listStandingInstructions(userId);
    assert.equal(listed.instructions.length, STANDING_INSTRUCTION_LIST_LIMIT);
    assert.equal(listed.totalActive, STANDING_INSTRUCTION_LIST_LIMIT + 101);
    assert.equal(listed.truncated, true);
    assert.equal(listed.limit, STANDING_INSTRUCTION_LIST_LIMIT);
    assert.ok(
      listed.instructions.some(
        (i) =>
          i.instruction.targets[0] !== undefined &&
          standingInstructionTargetKey(i.instruction.targets[0]) ===
            "sender_email:sender-200@example.com",
      ),
    );
    assert.ok(
      !listed.instructions.some(
        (i) =>
          i.instruction.targets[0] !== undefined &&
          standingInstructionTargetKey(i.instruction.targets[0]) ===
            "sender_email:sender-0@example.com",
      ),
    );
  });

  test("forget soft-removes the instruction so it drops out of the active list", async () => {
    const userId = await seedUser();
    const factId = await remember(userId, "drop@example.com", "Drop Me");

    const result = await forgetStandingInstruction({
      userId,
      factId,
      reason: "user asked",
      exec: "own",
    });

    assert.equal(result.ok, true);

    assert.equal(result.status, "forgotten");

    const after = await listStandingInstructions(userId);
    assert.equal(after.instructions.length, 0);
  });

  test("forget refuses an already-retired instruction id", async () => {
    const userId = await seedUser();
    const factId = await remember(userId, "drop-twice@example.com", "Drop Twice");

    const first = await forgetStandingInstruction({
      userId,
      factId,
      reason: "user asked",
      exec: "own",
    });

    assert.equal(first.ok, true);

    assert.deepEqual(
      await forgetStandingInstruction({ userId, factId, reason: "again", exec: "own" }),
      {
        ok: false,
        status: "not_found",
      },
    );
  });

  test("forget refuses an id that isn't this user's standing instruction", async () => {
    const owner = await seedUser();
    const stranger = await seedUser();
    const factId = await remember(owner, "owned@example.com", "Owned");

    // Wrong user can't reach it.
    assert.deepEqual(await forgetStandingInstruction({ userId: stranger, factId, exec: "own" }), {
      ok: false,
      status: "not_found",
    });
    // Unknown id is a no-op too.
    assert.deepEqual(
      await forgetStandingInstruction({ userId: owner, factId: "fact_nope", exec: "own" }),
      {
        ok: false,
        status: "not_found",
      },
    );
    // The real instruction is untouched.
    assert.equal((await listStandingInstructions(owner)).instructions.length, 1);
  });

  test("edit supersedes the row, keeping exactly one active instruction with the new wording", async () => {
    const userId = await seedUser();
    const factId = await remember(userId, "reframe@example.com", "Old Label");

    const result = await editStandingInstruction({
      userId,
      factId,
      provenance: TEST_USER_CLAIM,
      directive: "Quietly ignore the reframed sender.",
      senderLabel: "New Label",
    });

    assert.equal(result.ok, true);

    assert.equal(result.status, "edited");
    assert.notEqual(result.factId, factId);
    assert.equal(result.previousFactId, factId);

    const active = (await listStandingInstructions(userId)).instructions;
    assert.equal(active.length, 1);
    assert.equal(active[0]?.factId, result.factId);
    assert.equal(active[0].instruction.directive, "Quietly ignore the reframed sender.");
    const [target] = active[0].instruction.targets;
    assert.ok(target);
    assert.equal(target.kind === "sender_email" ? target.label : undefined, "New Label");
    // Target sender is unchanged by a reframe.
    assert.equal(standingInstructionTargetKey(target), "sender_email:reframe@example.com");
  });

  test("management mutations append replayable standing-instruction observations", async () => {
    const userId = await seedUser();
    const factId = await remember(userId, "observed@example.com", "Observed Sender");

    const edited = await editStandingInstruction({
      userId,
      factId,
      provenance: TEST_USER_CLAIM,
      directive: "Use observed wording.",
    });

    assert.equal(edited.ok, true);

    if (edited.status !== "edited") throw new Error("unreachable");

    const forgotten = await forgetStandingInstruction({
      userId,
      factId: edited.factId,
      reason: "user asked",
      exec: "own",
    });

    assert.equal(forgotten.ok, true);

    const rows = await db()
      .select({
        source: observations.source,
        kind: observations.kind,
        payload: observations.payload,
      })
      .from(observations)
      .where(eq(observations.userId, userId));

    assert.equal(rows.length, 3);
    assert.ok(rows.every((row) => row.kind === "user_standing_instruction"));
    assert.ok(rows.every((row) => row.source === "user"));

    const operations = rows
      .map((row) => {
        const operation = getStringPath(row.payload, "operation");
        assert.ok(operation !== undefined, "each observation payload names its operation");

        return operation;
      })
      .toSorted();

    assert.deepEqual(operations, ["edit", "forget", "remember"]);
  });

  test("edit refuses the stale fact id after it has been superseded", async () => {
    const userId = await seedUser();
    const factId = await remember(userId, "stale-edit@example.com", "Stale Edit");

    const first = await editStandingInstruction({
      userId,
      factId,
      provenance: TEST_USER_CLAIM,
      directive: "Use this new wording.",
    });

    assert.equal(first.ok, true);

    if (first.status !== "edited") throw new Error("unreachable");

    assert.deepEqual(
      await editStandingInstruction({
        userId,
        factId,
        provenance: TEST_USER_CLAIM,
        directive: "This stale edit should not fork the chain.",
      }),
      { ok: false, status: "not_found" },
    );

    const active = (await listStandingInstructions(userId)).instructions;
    assert.equal(active.length, 1);
    assert.equal(active[0]?.factId, first.factId);
    assert.equal(active[0].instruction.directive, "Use this new wording.");
  });

  test("edit with no effective change returns unchanged without creating a successor", async () => {
    const userId = await seedUser();
    const factId = await remember(userId, "same@example.com", "Same Label");

    const result = await editStandingInstruction({
      userId,
      factId,
      provenance: TEST_USER_CLAIM,
      directive: "   ",
      senderLabel: "Same Label",
    });

    assert.equal(result.ok, true);

    assert.equal(result.status, "unchanged");
    assert.equal(result.factId, factId);
    assert.equal(
      standingInstructionTargetKey(result.instruction.target),
      "sender_email:same@example.com",
    );

    const rows = await db()
      .select({ id: instructions.id })
      .from(instructions)
      .where(eq(instructions.userId, userId));

    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.id, factId);
  });
});
