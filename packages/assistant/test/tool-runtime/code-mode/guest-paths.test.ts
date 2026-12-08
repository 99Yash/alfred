import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  runReadProgram,
  type HostBinding,
} from "../../../src/tool-runtime/code-mode/run-read-program";
import { newHostCallLedger } from "../../../src/tool-runtime/internal/dispatch/host-call-ledger";

function run(source: string, hosts: readonly HostBinding[]) {
  return runReadProgram({ source, hosts, ledger: newHostCallLedger(), runId: "run_paths" });
}

const now: HostBinding = { path: "alfred.run.now", value: () => "2026-12-08T00:00:00Z" };

const contactsSearch: HostBinding = {
  path: "integrations.contacts.search",
  read: async (args) => ({
    kind: "executed",
    value: { query: String(args[0]) },
    bytes: 0,
    call: {
      callId: "call_1",
      toolName: "integrations.contacts.search",
      input: null,
      stagingId: null,
    },
    evidence: undefined,
  }),
};

// A script calls each tool by its path (run-surface.md decision 16).
describe("Code Mode guest paths", () => {
  test("a script calls a nested path, and the ledger records the read under its path", async () => {
    const outcome = await run(
      "return [await alfred.run.now(), await integrations.contacts.search('ada')];",
      [now, contactsSearch],
    );

    assert.equal(outcome.status, "completed");
    assert.deepEqual(outcome.value, ["2026-12-08T00:00:00Z", { query: "ada" }]);
    assert.deepEqual(
      outcome.ledger.map((entry) => [entry.path, entry.kind]),
      [["integrations.contacts.search", "executed"]],
    );
  });

  test("each node of a path is frozen, so a script cannot change a path", async () => {
    const outcome = await run(
      "const frozen = [alfred, alfred.run].every(Object.isFrozen);" +
        " try { alfred.run.now = () => 'x'; } catch {}" +
        " return [frozen, await alfred.run.now()];",
      [now],
    );

    assert.equal(outcome.status, "completed");
    assert.deepEqual(outcome.value, [true, "2026-12-08T00:00:00Z"]);
  });

  test("a script can declare a name of its own that shadows a root", async () => {
    const outcome = await run("const alfred = 'mine'; return alfred;", [now]);

    assert.equal(outcome.status, "completed");
    assert.equal(outcome.value, "mine");
  });

  test("the prelude does not move the line numbers of the script", async () => {
    const source = "const a = 1;\nconst b = 2;\nreturn new Error('x').stack;\n";
    const bare = await run(source, []);
    const withPaths = await run(source, [now, contactsSearch]);

    assert.equal(bare.status, "completed");
    assert.equal(withPaths.status, "completed");
    assert.equal(withPaths.value, bare.value);
  });

  test("a path that collides with another path fails before the script runs", async () => {
    await assert.rejects(
      run("return 1;", [{ path: "alfred.run", value: () => 1 }, now]),
      (error: Error) => error.message.includes("collides"),
    );
  });
});
