import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";

import {
  registerSystemToolChatHistoryAdapter,
  searchChatHistory,
  type ChatHistorySearchRequest,
  type SystemToolChatHistoryAdapter,
} from "@alfred/assistant/tool-runtime";

// The seam only forwards `searchChatHistory` to the registered adapter. A missing registration
// throws.

const historyInput: ChatHistorySearchRequest = { query: "invoice", limit: 3 };

const historyArgs = { userId: "user_1", threadId: "thread_1", input: historyInput };

let unregister: (() => void) | undefined;

afterEach(() => {
  unregister?.();
  unregister = undefined;
});

describe("system-tool chat-history seam without a registered adapter", () => {
  test("searchChatHistory throws the boot-order error", () => {
    assert.throws(() => searchChatHistory(historyArgs), {
      message: "No system-tool chat-history adapter is registered",
    });
  });
});

describe("system-tool chat-history seam with a registered adapter", () => {
  test("forwards args verbatim and returns its result unchanged", async () => {
    let seen: Parameters<SystemToolChatHistoryAdapter["searchChatHistory"]>[0] | undefined;

    const historyResult = {
      ok: true,
      mode: "search",
      query: "invoice",
      matchCount: 0,
      results: [],
    } as const;

    const adapter: SystemToolChatHistoryAdapter = {
      searchChatHistory: (args) => {
        seen = args;

        return Promise.resolve(historyResult);
      },
      fetchChatHistory: () => Promise.reject(new Error("not called")),
    };

    unregister = registerSystemToolChatHistoryAdapter(adapter);

    assert.equal(await searchChatHistory(historyArgs), historyResult);
    assert.equal(seen, historyArgs);
  });

  test("a second distinct adapter is rejected", () => {
    const first: SystemToolChatHistoryAdapter = {
      searchChatHistory: () =>
        Promise.resolve({ ok: true, mode: "search", query: "x", matchCount: 0, results: [] }),
      fetchChatHistory: () =>
        Promise.resolve({
          ok: true,
          mode: "fetch",
          found: false,
          kind: "message",
          id: "x",
        } as const),
    };

    unregister = registerSystemToolChatHistoryAdapter(first);
    assert.throws(() => registerSystemToolChatHistoryAdapter({ ...first }), {
      message: "A system-tool chat-history adapter is already registered",
    });
    assert.doesNotThrow(() => registerSystemToolChatHistoryAdapter(first));
  });
});
