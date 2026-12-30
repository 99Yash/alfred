import assert from "node:assert/strict";
import { test } from "node:test";

import {
  parseIanaTimezone,
  type NoteDetailOutput,
  type NoteOutput,
  type NotePage,
  type ToolName,
} from "@alfred/contracts";
import { toolExecuteContext } from "@alfred/assistant/tool-runtime/context";
import { historyReaders, type HistoryReads } from "@alfred/assistant/tool-runtime/history-reads";

import { historyTools } from "../../../src/tool-runtime/internal/tools/history";
import { asTestDouble } from "../../support/test-double";

/**
 * The coverage that the Notes tools report. The worst error is a gap that the evidence hides,
 * because a script can return only the data. The readers are doubles, so this needs no database.
 */
const CONTEXT = toolExecuteContext({
  runId: "run_1",
  scratchpadRunId: "run_1",
  stepId: "step_1",
  toolCallId: "call_1",
  userId: "user_1",
  timezone: parseIanaTimezone("UTC"),
  caller: "boss",
  runContext: { caller: "boss", interaction: "background" },
  activeTools: [],
});

const HEAD: Omit<NoteOutput, "keys" | "statements" | "statementsCurrent"> = {
  ref: "note_1",
  source: "notes",
  author: "alfred",
  happenedAt: "2026-12-30T00:00:00.000Z",
  happenedAtLocal: "2026-12-30 00:00:00 +00:00 (Wednesday)",
  kind: "user",
  title: "The user",
  names: [],
  matterStatus: null,
};

const NEXT = "notev_000000000000";

/** A Note in a list that gives 1 of its `current` statements. */
const hit = (current: number): NoteOutput => ({
  ...HEAD,
  keys: [],
  statementsCurrent: current,
  statements: [{ id: "st_1", text: "Allergy: peanut.", mark: "said_by_user" }],
});

/** A page with 1 of the 120 statements of a Note. */
const DETAIL: NoteDetailOutput = {
  ...HEAD,
  keys: [],
  thingKind: null,
  matterOrigin: null,
  matterWords: null,
  statementsTotal: 120,
  statements: [
    {
      id: "st_1",
      text: "Allergy: peanut.",
      mark: "said_by_user",
      status: "active",
      trueFrom: null,
      trueUntil: null,
      citations: [],
    },
  ],
};

async function coverageOf(name: ToolName, input: unknown, reads: Partial<HistoryReads>) {
  const uninstall = historyReaders.install(asTestDouble<HistoryReads>(reads));

  try {
    const binding = historyTools.find((tool) => tool.name === name)?.bind(input);
    assert.ok(binding?.success);
    const { evidence } = (await binding.call.execute(CONTEXT)).effects;
    assert.equal(evidence?.refs.length, 1);

    return evidence.coverage;
  } finally {
    uninstall();
  }
}

test("the evidence of a Notes read reports each gap, and no gap that is not there", async () => {
  const get = (next: string | null) =>
    coverageOf(
      "alfred.notes.get",
      { ref: "note_1" },
      { getNote: async () => ({ status: "found", note: DETAIL, next }) },
    );

  assert.deepEqual(await get(`${NEXT}.50`), { morePages: true, returned: 1, total: 120 });
  // The last page gives fewer statements than the total, and nothing comes after it.
  assert.equal(await get(null), undefined);

  const pageOf = (current: number, next: string | null) => async (): Promise<NotePage> => ({
    status: "listed",
    items: [hit(current)],
    next,
  });

  const reads = [
    (current: number, next: string | null) =>
      coverageOf("alfred.notes.list", {}, { listNotes: pageOf(current, next) }),
    (current: number, next: string | null) =>
      coverageOf("alfred.notes.find", { query: "peanut" }, { findNotes: pageOf(current, next) }),
  ];

  for (const read of reads) {
    assert.deepEqual((await read(1, null)) ?? {}, {});
    assert.deepEqual(await read(9, null), { truncated: true });
    assert.deepEqual(await read(1, NEXT), { morePages: true, returned: 1 });
    assert.deepEqual(await read(9, NEXT), { morePages: true, returned: 1, truncated: true });
  }
});
