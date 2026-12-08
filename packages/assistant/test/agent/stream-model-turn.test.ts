import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type { publishEvent } from "@alfred/assistant/triggers";
import { sanitizeVoice } from "@alfred/ai/voice";
import { streamModelTurn, type StreamTurnState } from "@alfred/assistant/chat/stream-model-turn";
import type { TurnStopController } from "@alfred/assistant/chat/turn-stop-controller";
import type { TextStreamPart, ToolSet } from "ai";
import { asTestDouble } from "../support/test-double";

/** The live-stream drain against a fake stream and a capturing `publish` sink. */

interface CapturedEvent {
  kind: string;
  payload: Record<string, unknown>;
}

interface CapturedPublish {
  events: CapturedEvent[];
  publish: typeof publishEvent;
}

function capture(): CapturedPublish {
  const events: CapturedEvent[] = [];

  const publish = (async (args: { kind: string; payload: Record<string, unknown> }) => {
    events.push({ kind: args.kind, payload: args.payload });
  }) as typeof publishEvent;

  return { events, publish };
}

type StreamArg = Parameters<typeof streamModelTurn>[0]["stream"];

/** A stream result that carries only `stream`, the one member `streamModelTurn` reads. */
function makeStream(parts: TextStreamPart<ToolSet>[]): StreamArg {
  const stream = new ReadableStream<TextStreamPart<ToolSet>>({
    start(controller) {
      for (const part of parts) controller.enqueue(part);
      controller.close();
    },
  });

  return asTestDouble<StreamArg>({ stream });
}

/** The `text` of a captured delta. A delta without a string `text` fails the test. */
function deltaText(event: CapturedEvent): string {
  const text = event.payload["text"];
  assert.ok(typeof text === "string", `${event.kind} payload has no string text`);

  return text;
}

function makeState(over?: Partial<StreamTurnState>): StreamTurnState {
  return {
    threadId: "thread-1",
    messageId: "msg-1",
    activeTools: [],
    segmentIndex: 0,
    reissuePending: false,
    assistantText: "",
    reasoningText: "",
    reasoningMs: 0,
    deltaSeq: 0,
    reasoningSeq: 0,
    ...over,
  };
}

/** `checkStop` runs once per part, so `stopAfter` parts are processed before the stop. */
function stubStop(opts?: { stopAfter?: number }): TurnStopController {
  let count = 0;
  let stopped = false;

  return {
    signal: new AbortController().signal,
    get stopped() {
      return stopped;
    },
    checkStop: async () => {
      count += 1;

      if (opts?.stopAfter !== undefined && count > opts.stopAfter) stopped = true;

      return stopped;
    },
    startPolling: () => () => {},
    // `streamModelTurn` never calls `wait`, so no timer is needed.
    wait: async () => (stopped ? "stopped" : "elapsed"),
  };
}

/** The `artifactStream` values the artifact tools declare in `tools/system.ts`. */
function artifactStreamMode(toolName: string): "replace" | "append" | null {
  if (toolName === "alfred.artifacts.create" || toolName === "alfred.artifacts.update") {
    return "replace";
  }

  return toolName === "system.append_artifact_section" ? "append" : null;
}

const ctx = {
  userId: "user-1",
  runId: "run-1",
  attempt: 1,
  state: { deltaSeq: 0, reasoningSeq: 0 },
};

describe("streamModelTurn", () => {
  test("coalesces reply text into a single sequenced chat.delta", async () => {
    const { events, publish } = capture();
    const state = makeState();
    await streamModelTurn({
      stream: makeStream([
        { type: "text-delta", id: "text-1", text: "Hello " },
        { type: "text-delta", id: "text-1", text: "world" },
      ]),
      state,
      ctx,
      stopController: stubStop(),
      artifactStreamMode,
      publish,
    });

    const deltas = events.filter((e) => e.kind === "chat.delta");
    assert.equal(deltas.length, 1);
    const [delta] = deltas;
    assert.ok(delta);
    assert.equal(delta.payload.text, "Hello world");
    assert.equal(delta.payload.seq, 1);
    assert.equal(delta.payload.segmentIndex, 0);
    assert.equal(state.assistantText, "Hello world");
    assert.equal(state.deltaSeq, 1);
  });

  test("emits reasoning as chat.reasoning and closes the duration", async () => {
    const { events, publish } = capture();
    const state = makeState();
    await streamModelTurn({
      stream: makeStream([
        { type: "reasoning-delta", id: "reasoning-1", text: "let me think" },
        { type: "reasoning-end", id: "reasoning-1" },
      ]),
      state,
      ctx,
      stopController: stubStop(),
      artifactStreamMode,
      publish,
    });

    const reasoning = events.filter((e) => e.kind === "chat.reasoning");
    assert.equal(reasoning.length, 1);
    const [thought] = reasoning;
    assert.ok(thought);
    assert.equal(thought.payload.text, "let me think");
    assert.equal(thought.payload.seq, 1);
    assert.equal(state.reasoningText, "let me think");
    assert.ok(state.reasoningMs >= 0);
  });

  test("surfaces a started tool card only for an active tool", async () => {
    const toolName = "integrations.web.fetch";
    const { events, publish } = capture();
    await streamModelTurn({
      stream: makeStream([
        { type: "tool-call", toolCallId: "call-1", toolName, input: { url: "https://x" } },
      ]),
      state: makeState({ activeTools: [toolName] }),
      ctx,
      stopController: stubStop(),
      artifactStreamMode,
      publish,
    });

    const tools = events.filter((e) => e.kind === "chat.tool");
    assert.equal(tools.length, 1);
    const [card] = tools;
    assert.ok(card);
    assert.equal(card.payload.toolCallId, "call-1");
    assert.equal(card.payload.toolName, toolName);
    assert.equal(card.payload.status, "started");
    assert.equal(typeof card.payload.argsPreview, "string");
  });

  test("does not surface a card for an inactive tool", async () => {
    const { events, publish } = capture();
    await streamModelTurn({
      stream: makeStream([
        {
          type: "tool-call",
          toolCallId: "call-1",
          toolName: "integrations.web.fetch",
          input: {},
        },
      ]),
      state: makeState({ activeTools: [] }),
      ctx,
      stopController: stubStop(),
      artifactStreamMode,
      publish,
    });
    assert.equal(events.filter((e) => e.kind === "chat.tool").length, 0);
  });

  test("streams a document artifact's markdown as artifact.delta with its title", async () => {
    const { events, publish } = capture();
    await streamModelTurn({
      stream: makeStream([
        { type: "tool-input-start", id: "art-1", toolName: "alfred.artifacts.create" },
        {
          type: "tool-input-delta",
          id: "art-1",
          delta: JSON.stringify({ title: "Plan", markdown: "hello body" }),
        },
        {
          type: "tool-call",
          toolCallId: "art-1",
          toolName: "alfred.artifacts.create",
          input: { title: "Plan", markdown: "hello body" },
        },
      ]),
      state: makeState(),
      ctx,
      stopController: stubStop(),
      artifactStreamMode,
      publish,
    });

    const artifactDeltas = events.filter((e) => e.kind === "artifact.delta");
    assert.ok(artifactDeltas.length >= 1);
    const body = artifactDeltas.map((e) => deltaText(e)).join("");
    assert.equal(body, "hello body");
    const [firstDelta] = artifactDeltas;
    assert.ok(firstDelta);
    assert.equal(firstDelta.payload.mode, "replace");
    assert.equal(firstDelta.payload.title, "Plan");
    assert.equal(firstDelta.payload.toolCallId, "art-1");
  });

  test("chunks an oversized artifact body under the event cap", async () => {
    const CHAT_DELTA_MAX = 16_000;
    const bigBody = "x".repeat(CHAT_DELTA_MAX + 1);
    const { events, publish } = capture();
    await streamModelTurn({
      stream: makeStream([
        { type: "tool-input-start", id: "art-1", toolName: "alfred.artifacts.update" },
        {
          type: "tool-input-delta",
          id: "art-1",
          delta: JSON.stringify({ markdown: bigBody }),
        },
        {
          type: "tool-call",
          toolCallId: "art-1",
          toolName: "alfred.artifacts.update",
          input: { markdown: bigBody },
        },
      ]),
      state: makeState(),
      ctx,
      stopController: stubStop(),
      artifactStreamMode,
      publish,
    });

    const artifactDeltas = events.filter((e) => e.kind === "artifact.delta");
    assert.ok(artifactDeltas.length >= 2, "an over-cap body must split into multiple deltas");

    for (const delta of artifactDeltas) {
      assert.ok(deltaText(delta).length <= CHAT_DELTA_MAX);
    }

    assert.equal(artifactDeltas.map((e) => deltaText(e)).join(""), bigBody);
  });

  test("strips em-dashes on the live stream to match the persisted bubble", async () => {
    const input = "Alfred — the assistant";
    const { events, publish } = capture();
    await streamModelTurn({
      stream: makeStream([{ type: "text-delta", id: "text-1", text: input }]),
      state: makeState(),
      ctx,
      stopController: stubStop(),
      artifactStreamMode,
      publish,
    });

    const streamed = events
      .filter((e) => e.kind === "chat.delta")
      .map((e) => deltaText(e))
      .join("");

    assert.ok(!streamed.includes("—"), "no em-dash reaches the live stream");
    assert.equal(streamed, sanitizeVoice(input), "streamed text matches the reconciled bubble");
  });

  test("withholds the reply while a reissue is pending, then releases it in one call", async () => {
    const { events, publish } = capture();
    const state = makeState({ reissuePending: true });

    const { releaseWithheldReply } = await streamModelTurn({
      stream: makeStream([{ type: "text-delta", id: "text-1", text: "reissue lead-in" }]),
      state,
      ctx,
      stopController: stubStop(),
      artifactStreamMode,
      publish,
    });

    assert.equal(events.filter((e) => e.kind === "chat.delta").length, 0);
    assert.equal(state.assistantText, "reissue lead-in");

    // Mirrors `crossFinalizeBoundary`: clear the flag, then release.
    state.reissuePending = false;
    await releaseWithheldReply();
    const deltas = events.filter((e) => e.kind === "chat.delta");
    assert.equal(deltas.length, 1);
    assert.equal(deltas[0]?.payload.text, "reissue lead-in");
  });

  test("breaks the drain when a stop is observed mid-stream", async () => {
    const { events, publish } = capture();
    const state = makeState();
    await streamModelTurn({
      stream: makeStream([
        { type: "text-delta", id: "text-1", text: "before" },
        { type: "text-delta", id: "text-1", text: "after" },
      ]),
      state,
      ctx,
      stopController: stubStop({ stopAfter: 1 }),
      artifactStreamMode,
      publish,
    });

    assert.equal(state.assistantText, "before", "the post-stop part is never processed");

    const streamed = events
      .filter((e) => e.kind === "chat.delta")
      .map((e) => deltaText(e))
      .join("");

    assert.ok(!streamed.includes("after"));
  });
});
