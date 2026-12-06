import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { untrustedText } from "@alfred/ai";
import { MODEL_RESULT_MAX_BYTES } from "@alfred/contracts";
import {
  joinSpawnedChildren,
  type JoinSpawnedChildrenDeps,
} from "@alfred/assistant/execution/sub-agent-join";
import { AWAIT_SUB_AGENT_CEILING_MS } from "@alfred/assistant/execution/sub-agent-join-wake-queue";
import type { ChildRunOutcome } from "@alfred/assistant/execution/sub-agent-children";

const args = { parentRunId: "run_parent", userId: "user_1", foldedChildRunIds: [] };

const NOW = new Date("2026-11-22T00:00:00.000Z");

const running = {
  kind: "live",
  status: "running",
  deadlineAt: new Date(NOW.getTime() + AWAIT_SUB_AGENT_CEILING_MS),
} satisfies ChildRunOutcome;

function dependencies(outcome: ChildRunOutcome, calls: string[]): JoinSpawnedChildrenDeps {
  return {
    listChildren: () => Promise.resolve([{ id: "run_child", parentRunId: "run_parent", outcome }]),
    scheduleWake: (request) => {
      calls.push(`schedule:${request.childRunId}:${request.delayMs}`);

      return Promise.resolve();
    },
    now: () => NOW,
  };
}

describe("sub-agent join park safety", () => {
  test("schedules the dead-man wake before returning a park result", async () => {
    const calls: string[] = [];
    const join = await joinSpawnedChildren(args, dependencies(running, calls));

    assert.deepEqual(calls, [`schedule:run_child:${AWAIT_SUB_AGENT_CEILING_MS}`]);
    assert.equal(join.park?.name, "sub_agent_done:run_child");
    assert.deepEqual(join.notes, []);
  });

  test("folds a terminal child without scheduling a wake", async () => {
    const calls: string[] = [];

    const outcome = {
      kind: "ended",
      status: "completed",
      output: { answer: 42 },
      error: null,
    } satisfies ChildRunOutcome;

    const join = await joinSpawnedChildren(args, dependencies(outcome, calls));

    assert.equal(join.park, null);
    assert.deepEqual(join.foldedChildRunIds, ["run_child"]);
    assert.match(join.notes[0]?.instruction ?? "", /finished — it completed/);
    assert.deepEqual(calls, []);
  });
});

function ended(status: "completed" | "failed", value: unknown): ChildRunOutcome {
  return status === "completed"
    ? { kind: "ended", status, output: value, error: null }
    : { kind: "ended", status, output: null, error: value };
}

async function evidenceOf(outcome: ChildRunOutcome): Promise<string> {
  const join = await joinSpawnedChildren(args, dependencies(outcome, []));
  const evidence = join.notes[0]?.evidence;

  assert.ok(evidence, "a finished child gives evidence");

  return evidence;
}

const CUT_RECORD = /\n\[This result was cut to fit: \{.*\}\. The whole result is not stored\.\]$/;

describe("sub-agent result size bound", () => {
  // Each value fits the JSON bound, but the escape makes its rendered copy larger than the budget.
  const escapeHeavy = [
    { name: "60 KB of ampersands", status: "completed", value: "&".repeat(60_000) },
    { name: "20 KB of angle brackets", status: "completed", value: "<".repeat(20_000) },
    {
      name: "a large list with escapes",
      status: "completed",
      value: {
        items: Array.from({ length: 1500 }, (_, index) => ({ id: index, title: "&&&& <<<< >>>>" })),
        cursor: "next",
      },
    },
    { name: "an escape-heavy error", status: "failed", value: { message: "&<>".repeat(15_000) } },
  ] as const;

  for (const { name, status, value } of escapeHeavy) {
    test(`cuts ${name} until the rendered copy fits, with a cut record`, async () => {
      assert.ok(Buffer.byteLength(JSON.stringify(value)) <= MODEL_RESULT_MAX_BYTES);

      const evidence = await evidenceOf(ended(status, value));

      assert.ok(
        Buffer.byteLength(evidence) <= MODEL_RESULT_MAX_BYTES,
        `the rendered copy is ${Buffer.byteLength(evidence)} bytes`,
      );
      assert.match(evidence.slice(-1000), CUT_RECORD);
    });
  }

  test("passes a small object unchanged, with no cut record", async () => {
    const output = { answer: 42, note: "a & b" };
    const evidence = await evidenceOf(ended("completed", output));

    assert.equal(
      evidence,
      untrustedText({ source: "model", field: "sub_agent_output" }, JSON.stringify(output)),
    );
    assert.doesNotMatch(evidence, /cut to fit/);
  });
});
