import assert from "node:assert/strict";
import { test } from "node:test";

import { lineDiff } from "../src/routes/-skills/detail/line-diff";

test("lineDiff marks each line as added, removed, or the same", () => {
  const lines = lineDiff("# Mail\n- old\n- keep", "# Mail\n- new\n- keep\n- last");

  assert.deepEqual(
    lines.map(({ kind, text }) => [kind, text]),
    [
      ["same", "# Mail"],
      ["removed", "- old"],
      ["added", "- new"],
      ["same", "- keep"],
      ["added", "- last"],
    ],
  );
  assert.equal(new Set(lines.map((line) => line.id)).size, lines.length);
});
