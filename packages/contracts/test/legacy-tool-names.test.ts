import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { z } from "zod";
import {
  historyToolNameList,
  hashToolInput,
  hashToolRequest,
  savedToolEntryList,
  savedToolNameList,
  storedToolNameSchema,
  toolNameSchema,
} from "@alfred/contracts";

// A stored row from before the rename holds an old name (run-surface.md decision 16).
describe("a stored tool name", () => {
  test("an old name parses to its path, and a path stays", () => {
    assert.equal(storedToolNameSchema.parse("system.list_todos"), "alfred.todos.list");
    assert.equal(storedToolNameSchema.parse("vercel.redeploy"), "integrations.vercel.redeploy");
    assert.equal(storedToolNameSchema.parse("alfred.todos.list"), "alfred.todos.list");
  });

  test("a name that no tool has fails", () => {
    assert.equal(storedToolNameSchema.safeParse("system.nope").success, false);
  });

  test("new input stays strict: an old name fails", () => {
    assert.equal(toolNameSchema.safeParse("system.list_todos").success, false);
  });
});

describe("a saved list of tool names", () => {
  const list = savedToolNameList(3);

  test("a path stays, a retired name drops, and an old name fails", () => {
    assert.deepEqual(list.parse(["alfred.todos.list", "system.await_sub_agent"]), [
      "alfred.todos.list",
    ]);
    assert.equal(list.safeParse(["system.list_todos"]).success, false);
  });

  test("a list in a row of history maps an old name to its path", () => {
    assert.deepEqual(
      historyToolNameList(3).parse([
        "system.list_todos",
        "system.await_sub_agent",
        "alfred.run.ask",
      ]),
      ["alfred.todos.list", "alfred.run.ask"],
    );
  });

  test("an unknown name fails, and the max still holds", () => {
    assert.equal(list.safeParse(["system.nope"]).success, false);
    assert.equal(
      list.safeParse([
        "alfred.todos.list",
        "alfred.run.ask",
        "alfred.run.now",
        "alfred.todos.suggest",
      ]).success,
      false,
    );
  });
});

describe("a saved list of tool entries", () => {
  const list = savedToolEntryList(z.object({ tool: toolNameSchema, limit: z.number() }), 5);

  test("an entry with a path stays, and a retired entry drops", () => {
    assert.deepEqual(
      list.parse([{ tool: "alfred.todos.list", limit: 2 }, { tool: "system.await_sub_agent" }]),
      [{ tool: "alfred.todos.list", limit: 2 }],
    );
  });

  test("an entry with an old name or an unknown name fails", () => {
    assert.equal(list.safeParse([{ tool: "system.list_todos", limit: 1 }]).success, false);
    assert.equal(list.safeParse([{ tool: "system.nope", limit: 1 }]).success, false);
  });
});

// A retry key must not change when a tool is renamed: the old server wrote the row, and the new
// server must find it (AWS, "Making retries safe with idempotent APIs").
describe("a retry key across the rename", () => {
  const input = { spreadsheetId: "sheet_1", range: "Sheet1!A1", values: [["x"]] };

  test("the hashes of a renamed tool equal the hashes that the old server wrote", () => {
    // `main` at 44ac953e8 gave these values for `sheets.append_values`.
    assert.equal(
      hashToolInput("integrations.sheets.appendValues", input),
      "fnv1a64:a9978ff37b956ba8",
    );
    assert.equal(
      hashToolRequest("integrations.sheets.appendValues", input, "acct_1"),
      "req:fnv1a64:cad53765e67111e3",
    );
  });
});
