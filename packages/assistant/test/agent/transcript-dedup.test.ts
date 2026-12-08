import type { TranscriptMessage } from "@alfred/ai";
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  appendModelResponseMessages,
  isSynthesizedToolDup,
} from "@alfred/assistant/execution/transcript-dedup";

/**
 * On a schema-invalid input the SDK adds its own tool result, and our dispatcher
 * adds one too. Two results for one toolCallId is an Anthropic 400, so drop the SDK's.
 */

function toolMessage(...toolCallIds: string[]): TranscriptMessage {
  return {
    role: "tool",
    content: toolCallIds.map((id) => ({
      type: "tool-result",
      toolCallId: id,
      toolName: "integrations.vercel.redeploy",
      output: { type: "json", value: { status: "invalid_input" } },
    })),
  };
}

describe("isSynthesizedToolDup", () => {
  test("drops a tool message whose every result targets a call made this turn", () => {
    assert.equal(isSynthesizedToolDup(toolMessage("tc_1"), new Set(["tc_1"])), true);
  });

  test("keeps a tool result for some other call id (not produced this turn)", () => {
    assert.equal(isSynthesizedToolDup(toolMessage("tc_other"), new Set(["tc_1"])), false);
  });

  test("keeps a mixed tool message (some parts target other call ids)", () => {
    assert.equal(isSynthesizedToolDup(toolMessage("tc_1", "tc_other"), new Set(["tc_1"])), false);
  });

  test("ignores non-tool messages and empty content", () => {
    assert.equal(
      isSynthesizedToolDup({ role: "assistant", content: "hi" }, new Set(["tc_1"])),
      false,
    );
    assert.equal(isSynthesizedToolDup({ role: "tool", content: [] }, new Set(["tc_1"])), false);
  });
});

describe("appendModelResponseMessages", () => {
  test("filters the synthesized dup but keeps the assistant tool-call message", () => {
    const transcript: TranscriptMessage[] = [{ role: "user", content: "send it" }];

    const assistant: TranscriptMessage = {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          toolCallId: "tc_1",
          toolName: "integrations.vercel.redeploy",
          input: {},
        },
      ],
    };

    const messages = [assistant, toolMessage("tc_1")];

    const out = appendModelResponseMessages(transcript, messages, new Set(["tc_1"]));
    assert.equal(out.length, 2, "user + assistant; the synthesized tool dup is dropped");
    assert.equal(out[1], assistant);
  });

  test("empty stepCallIds filters nothing (a turn with no tool calls)", () => {
    const transcript: TranscriptMessage[] = [];
    const messages: TranscriptMessage[] = [{ role: "assistant", content: "final answer" }];
    const out = appendModelResponseMessages(transcript, messages, new Set());
    assert.deepEqual(out, messages);
  });
});
