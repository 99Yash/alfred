import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";

import {
  isMergedToolName,
  mergedToolCall,
  toJsonValue,
  type MergedToolName,
  type StoredToolName,
} from "@alfred/contracts";
import { toStoredTranscript, type TranscriptMessage } from "@alfred/ai";
import { closeConnections, db } from "@alfred/db";
import { actionStagings, agentRuns, CHAT_TURN_WORKFLOW_SLUG, user } from "@alfred/db/schemas";
import { like } from "drizzle-orm";
import { z } from "zod";

import { appendChildResultNotes } from "../../src/execution/sub-agent-join";
import { withUserNoteChange } from "../../src/execution/transcript-notes";
import { registerBuiltinTools } from "../../src/tool-runtime/builtin-tools";
import { urlAppearsInPriorContext } from "../../src/tool-runtime/url-provenance";
import { dbBackedSkip } from "../support/db-backed";

/**
 * The URL provenance rule (ADR-0130 decision 3) over the transcript of a workflow, and over rows
 * that a server from before the merge wrote (run-surface.md decision 26). The rule lives in the
 * query, so the rows go through Postgres. Skipped without `DATABASE_URL`.
 */
const SKIP = dbBackedSkip("database");

const ID_PREFIX = "test-urlprov-merged-";

/**
 * A name that a server from before the merge wrote. `StoredToolName` does not hold a merged name,
 * so the seed parses the name into the column type.
 */
const oldStoredName = z.custom<StoredToolName>(isMergedToolName);

/** A run with one executed staging row of an old merged tool, whose result holds `url`. */
async function seedOldRow(name: MergedToolName, input: unknown, url: string) {
  const userId = `${ID_PREFIX}${randomUUID()}`;
  const runId = `run_${randomUUID().slice(0, 12)}`;
  const toolCallId = `tc_${randomUUID().slice(0, 8)}`;

  await db()
    .insert(user)
    .values({ id: userId, name: "Provenance Test", email: `${userId}@example.test` });
  await db().insert(agentRuns).values({
    id: runId,
    userId,
    workflowSlug: CHAT_TURN_WORKFLOW_SLUG,
    currentStep: "dispatch-tools",
  });
  await db()
    .insert(actionStagings)
    .values({
      userId,
      runId,
      stepId: "dispatch-tools",
      toolCallId,
      toolName: oldStoredName.parse(name),
      integration: "system",
      riskTier: "no_risk",
      proposedInput: toJsonValue(input),
      proposedInputHash: `hash_${toolCallId}`,
      effectKey: `eff:${runId}:${toolCallId}`,
      attemptKey: `eff:${runId}:${toolCallId}:1`,
      requestHash: `req_${toolCallId}`,
      requiresApproval: false,
      status: "executed",
      executeResult: { ok: true, text: `See ${url} for the details.` },
    });

  return { userId, runId, scratchpadRunId: runId, approvalThreadId: undefined };
}

describe("URL provenance (DB-backed)", { skip: SKIP }, () => {
  before(async () => {
    registerBuiltinTools();
    await db()
      .delete(user)
      .where(like(user.id, `${ID_PREFIX}%`));
  });

  after(async () => {
    await db()
      .delete(user)
      .where(like(user.id, `${ID_PREFIX}%`));
    await closeConnections();
  });

  test("each old input maps to a call of alfred.record.find", () => {
    // Without this, an input that does not parse would also not count, for the wrong reason.
    for (const [name, input] of [
      ["system.corpus_search", { query: "roadmap" }],
      ["system.search_context", { query: "roadmap" }],
      ["system.read_chat_history", { mode: "search", query: "roadmap" }],
    ] as const) {
      assert.equal(mergedToolCall(name, input).toolName, "alfred.record.find", name);
    }
  });

  test("an old system.corpus_search result is a fetch source", async () => {
    const url = "https://corpus.example.test/report";
    const run = await seedOldRow("system.corpus_search", { query: "roadmap" }, url);

    assert.equal(await urlAppearsInPriorContext(run, url), true);
  });

  test("an old system.search_context result is not a fetch source", async () => {
    const url = "https://context.example.test/report";
    const run = await seedOldRow("system.search_context", { query: "roadmap" }, url);

    assert.equal(await urlAppearsInPriorContext(run, url), false);
  });

  test("an old system.read_chat_history result is not a fetch source", async () => {
    const url = "https://history.example.test/report";

    const run = await seedOldRow(
      "system.read_chat_history",
      { mode: "search", query: "roadmap" },
      url,
    );

    assert.equal(await urlAppearsInPriorContext(run, url), false);
  });

  test("a workflow fetches a URL of its brief or its trigger, never of a runtime note", async () => {
    const userId = `${ID_PREFIX}${randomUUID()}`;
    const runId = `run_${randomUUID().slice(0, 12)}`;

    const opening: TranscriptMessage[] = [
      { role: "user", content: "Read https://brief.example.test/a" },
      { role: "user", content: "<trigger_event>https://trigger.example.test/b</trigger_event>" },
    ];

    const joined = appendChildResultNotes(opening, [
      { childRunId: "run_child", instruction: "Done.", evidence: "https://child.example.test/c" },
    ]);

    const { transcript } = withUserNoteChange(
      joined,
      { pinned: "", told: "" },
      { front: "https://note.example.test/d", text: "https://note.example.test/d" },
    );

    await db()
      .insert(user)
      .values({ id: userId, name: "Provenance Test", email: `${userId}@example.test` });
    await db()
      .insert(agentRuns)
      .values({
        id: runId,
        userId,
        workflowSlug: "user-authored-brief",
        currentStep: "boss-turn",
        transcript: toStoredTranscript(transcript),
      });

    const run = { userId, runId, scratchpadRunId: runId, approvalThreadId: undefined };
    const allowed = (url: string) => urlAppearsInPriorContext(run, url);

    assert.equal(await allowed("https://brief.example.test/a"), true);
    assert.equal(await allowed("https://trigger.example.test/b"), true);
    assert.equal(await allowed("https://child.example.test/c"), false);
    assert.equal(await allowed("https://note.example.test/d"), false);
  });
});
