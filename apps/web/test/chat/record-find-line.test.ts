import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { resolveToolCall, type RawToolCall } from "../../src/lib/chat/resolved-tool-call";
import { presentRecordFindLine } from "../../src/routes/-chat/evidence";

// Owner decision 2026-12-11: an `alfred.record.find` card shows the stored line when present,
// else the code line from the facts of the result. A call from before the merge keeps its card.

const resultPreview = JSON.stringify({
  ok: true,
  text: "[1] documents · Acme renewal terms",
  includedCount: 7,
  omittedCount: 3,
  truncated: false,
  sources: { documents: 4, chat: 3 },
});

function lineOf(raw: Partial<RawToolCall>): string | null {
  return presentRecordFindLine(
    resolveToolCall({
      toolCallId: "call_1",
      toolName: "alfred.record.find",
      status: "succeeded",
      segmentIndex: 0,
      ...raw,
    }),
  );
}

describe("presentRecordFindLine", () => {
  test("the model line, when the row has one", () => {
    assert.equal(
      lineOf({ resultPreview, cardLine: "Acme renewal terms in mail" }),
      "Acme renewal terms in mail",
    );
  });

  test("else the code line from the facts of the result", () => {
    assert.equal(lineOf({ resultPreview }), "7 results · documents, chat · 3 left out");
    assert.equal(
      lineOf({ resultPreview, cardLine: "" }),
      "7 results · documents, chat · 3 left out",
    );
  });

  test("a shared page has no preview, so it shows the published line", () => {
    assert.equal(
      lineOf({ cardLine: "7 results · documents, chat · 3 left out" }),
      "7 results · documents, chat · 3 left out",
    );
  });

  test("no line for a running or failed call, another tool, or an old merged name", () => {
    assert.equal(lineOf({ status: "started", resultPreview }), null);
    assert.equal(lineOf({ status: "failed", resultPreview, cardLine: "x" }), null);
    assert.equal(lineOf({ toolName: "alfred.todos.list", resultPreview, cardLine: "x" }), null);
    assert.equal(lineOf({ toolName: "system.search_context", resultPreview, cardLine: "x" }), null);
    assert.equal(lineOf({ toolName: "system.corpus_search", resultPreview }), null);
  });
});
