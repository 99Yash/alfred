import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { runSummary } from "../../src/routes/-chat/run-summary";
import { resolveToolCall, type ResolvedToolCall } from "../../src/lib/chat/resolved-tool-call";

const call = (
  toolName: string,
  status: ResolvedToolCall["status"],
  toolCallId = toolName,
): ResolvedToolCall => resolveToolCall({ toolCallId, toolName, status, segmentIndex: 0 });

describe("runSummary", () => {
  test("describes what landed, not what was attempted", () => {
    assert.equal(runSummary([call("google_calendar.list_events", "succeeded")]).length > 0, true);
    // A failed call is not done work; the trail's failure marker reports it.
    assert.notEqual(
      runSummary([call("google_calendar.list_events", "failed")]),
      runSummary([call("google_calendar.list_events", "succeeded")]),
    );
  });

  test("a run where everything failed says so instead of claiming work", () => {
    assert.equal(
      runSummary([
        call("integrations.contacts.search", "failed"),
        call("github.search", "failed", "c2"),
      ]),
      "Couldn't finish that",
    );
  });

  test("a failed step does not inflate the count of a mixed run", () => {
    const mixed = [
      call("integrations.contacts.search", "succeeded"),
      call("github.search", "failed", "c2"),
      call("linear.search", "failed", "c3"),
    ];

    // Only one source succeeded, so the summary must not count all three calls.
    assert.equal(mixed.filter((t) => t.status === "succeeded").length, 1);
    assert.notEqual(runSummary(mixed), "Searched multiple sources");
    assert.equal(
      runSummary(mixed),
      runSummary([call("integrations.contacts.search", "succeeded")]),
    );
  });

  test("a still-running step is not counted as landed", () => {
    assert.equal(runSummary([call("integrations.contacts.search", "started")]), "Worked on it");
  });
});
