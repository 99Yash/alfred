// Fixtures for the context-charter rules. A clean run of a check that cannot see a
// broken entry looks the same as a clean run of a check that works, so each
// must-catch case asserts the failure text, and each must-ignore case asserts no
// failure.
//
// `scripts/` has no CI test job, so `check-context-charter.mjs` runs this suite
// before it reads the tree, like the other check suites.

import { charterFailures, ENTRY_BYTE_LIMIT, parseGlossary } from "./context-charter.mjs";

const HEADER = "# Glossary\n\nThe charter. Dated 2026-01-01, see #1.\n\n---\n\n";

const NO_BASELINES = { oversize: new Map(), history: new Map(), tombstones: new Set() };

/**
 * The failures for a glossary body under the header.
 *
 * @param {string} body
 * @param {{ defined?: string[], corpus?: string[], baselines?: import("./context-charter.mjs").Baselines }} [options]
 */
function run(body, { defined = [], corpus = [], baselines = NO_BASELINES } = {}) {
  return charterFailures({
    text: HEADER + body,
    defined: new Set(defined),
    corpus,
    baselines,
  }).failures;
}

/** An entry whose full text is exactly `bytes` bytes long. */
function entryOfSize(term, bytes) {
  const lead = `**${term}.** `;

  return lead + "x".repeat(bytes - lead.length);
}

export function contextCharterSelfTestFailures() {
  const failures = [];

  const mustCatch = (label, report, needles) => {
    if (report.length === 0) {
      failures.push(`${label}: expected a failure, received none`);

      return;
    }

    const joined = report.join("\n");

    for (const needle of needles) {
      if (!joined.includes(needle)) {
        failures.push(`${label}: expected ${JSON.stringify(needle)} in ${JSON.stringify(joined)}`);
      }
    }
  };

  const mustIgnore = (label, report) => {
    if (report.length > 0)
      failures.push(`${label}: expected no failure, received ${JSON.stringify(report)}`);
  };

  // Size.
  mustCatch(
    "an entry over the byte budget",
    run(`## S\n\n${entryOfSize("Big", ENTRY_BYTE_LIMIT + 1)}\n`),
    ['"Big"', `${ENTRY_BYTE_LIMIT + 1} bytes`, "over ENTRY_BYTE_LIMIT"],
  );
  mustIgnore(
    "an entry at the byte budget",
    run(`## S\n\n${entryOfSize("Edge", ENTRY_BYTE_LIMIT)}\n`),
  );

  // History and build-order markers.
  const history = [
    ["a locked date", "**T.** Scope locked 2026-05-11, then shipped.", '"2026-05-11"'],
    ["a year and month", "**T.** Settled in 2026-12 by the owner.", '"2026-12"'],
    ["a PR number", "**T.** The fix landed in PR #123.", '"#123"'],
    ["an issue in a cite", "**T.** Closes a loop. (#212, ADR-0048)", '"#212"'],
    ["a milestone id", "**T.** The m12 scope is authoring only.", '"m12"'],
    ["a ticket id", "**T.** The MEET-001 scope mirrors the briefing.", '"MEET-001"'],
    ["a build slice", "**T.** Triage slice 4b builds it.", '"slice 4b"'],
    ["a build phase", "**T.** This reverses the Phase 6 rename.", '"Phase 6"'],
  ];

  for (const [label, entry, needle] of history) {
    mustCatch(label, run(`## S\n\n${entry}\n`), [needle, "history or build-order marker"]);
  }

  mustCatch(
    "a date in a section heading",
    run("## Memory (settled 2026-12-03)\n\n**T.** Text.\n"),
    ['"§ Memory (settled 2026-12-03)"', '"2026-12-03"'],
  );
  mustIgnore(
    "an ADR cite and an ADR item number",
    run("## S\n\n**T.** The ADR is the record (ADR-0123). The recap line (ADR-0048 #5).\n"),
  );
  mustIgnore(
    "a date in a code span and in a link target",
    run(
      "## S\n\n**T.** The key is `run:2026-01-01:#12`. See [the evidence](./docs/research/gate-2026-10-18.md).\n",
    ),
  );
  mustIgnore(
    "words that look like markers",
    run(
      "## S\n\n**T.** Hash with SHA-256 over UTF-8 text; a derived slice such as the cache; &#123; is an entity; 5m is a time.\n",
    ),
  );
  mustIgnore("the header", run("## S\n\n**T.** Text.\n"));

  // The entry grammar.
  {
    const { units } = parseGlossary(
      HEADER +
        "## S\n\nIntro text.\n\n**A.** One.\n\n- **Not a term.** A list item.\n\n**Note:** a colon lead is not a term.\n\nA later paragraph.\n\n**B.** Two.\n",
    );

    const terms = units.map((unit) => unit.term).join("|");

    if (terms !== "§ S|A|B")
      failures.push(`grammar: expected units "§ S|A|B", received "${terms}"`);

    const a = units.find((unit) => unit.term === "A");

    if (!a?.body.includes("A later paragraph.")) {
      failures.push("grammar: a later paragraph must belong to the entry above it");
    }
  }

  mustCatch("a term with two homes", run("## S\n\n**T.** One.\n\n## R\n\n**T.** Two.\n"), [
    'the term "T" is also at line',
  ]);
  mustCatch("a file with no entry", run("## S\n\nOnly prose.\n"), ["found no `**Term.**` entry"]);

  // "Not built" labels.
  const twoBuiltNames = { defined: ["coldStartRun", "extract_facts"] };

  mustCatch(
    "an entry labelled not built whose names exist",
    run(
      "## S\n\n**Shape (designed, not built).** Runs `coldStartRun` then `extract_facts`.\n",
      twoBuiltNames,
    ),
    ['"Shape (designed, not built)"', "`coldStartRun`", "Remove the label"],
  );
  mustCatch(
    "an entry under a not-built banner whose names exist",
    run(
      "## S\n\n> **Designed, not built.** All of it.\n\n**Shape.** Runs `coldStartRun` then `extract_facts`.\n",
      twoBuiltNames,
    ),
    ['"Shape"', "is labelled not built"],
  );
  mustIgnore(
    "a not-built entry with one name that exists",
    run("## S\n\n**Shape (deferred).** Runs `coldStartRun`.\n", twoBuiltNames),
  );
  mustIgnore(
    "a not-built entry with a name that does not exist",
    run("## S\n\n**Shape (deferred).** Runs `coldStartRun` then `futureThing`.\n", twoBuiltNames),
  );
  mustIgnore(
    "a not-built entry that reuses names a built entry owns",
    run(
      "## S\n\n**Table.** Rows in `coldStartRun` and `extract_facts`.\n\n**Shape (deferred).** Reads `coldStartRun` and `extract_facts`.\n",
      twoBuiltNames,
    ),
  );

  // Tombstones.
  mustCatch(
    "a tombstone whose word nothing uses",
    run("## S\n\n**Check job (superseded).** ADR-0137 folds it in.\n", { corpus: ["no use here"] }),
    ['"Check job (superseded)"', '"Check job"', "Delete the entry"],
  );
  mustIgnore(
    "a tombstone whose word code still uses",
    run("## S\n\n**Check job (superseded).** ADR-0137 folds it in.\n", {
      corpus: ["const checkJobs = [];"],
    }),
  );
  mustIgnore(
    "a tombstone with two words, one in use",
    run("## S\n\n**Journal entry, pre-briefing pass (superseded).** Replaced.\n", {
      corpus: ["the pre-briefing pass runs"],
    }),
  );

  // Baselines can only shrink.
  const big = `## S\n\n${entryOfSize("Big", ENTRY_BYTE_LIMIT + 10)}\n`;

  mustIgnore(
    "an oversize entry at its ceiling",
    run(big, {
      baselines: { ...NO_BASELINES, oversize: new Map([["Big", ENTRY_BYTE_LIMIT + 10]]) },
    }),
  );
  mustCatch(
    "an oversize entry over its ceiling",
    run(big, {
      baselines: { ...NO_BASELINES, oversize: new Map([["Big", ENTRY_BYTE_LIMIT + 5]]) },
    }),
    ["over its OVERSIZE_BASELINE ceiling"],
  );
  mustCatch(
    "a baselined entry inside the budget",
    run(`## S\n\n**Big.** Short now.\n`, {
      baselines: { ...NO_BASELINES, oversize: new Map([["Big", ENTRY_BYTE_LIMIT + 10]]) },
    }),
    ["Delete its row from OVERSIZE_BASELINE"],
  );
  mustCatch(
    "a baseline row with no entry",
    run(`## S\n\n**Other.** Text.\n`, {
      baselines: { ...NO_BASELINES, history: new Map([["Gone", ["slice 1"]]]) },
    }),
    ['HISTORY_BASELINE names "Gone"'],
  );

  const sliced = "## S\n\n**T.** Slice 1 stopped it; slice 3 removed it.\n";

  mustIgnore(
    "baselined markers",
    run(sliced, {
      baselines: { ...NO_BASELINES, history: new Map([["T", ["Slice 1", "slice 3"]]]) },
    }),
  );
  mustCatch(
    "a new marker on a baselined entry",
    run(sliced, { baselines: { ...NO_BASELINES, history: new Map([["T", ["Slice 1"]]]) } }),
    ['"slice 3"', "history or build-order marker"],
  );
  mustCatch(
    "a removed marker still in the baseline",
    run(sliced, {
      baselines: { ...NO_BASELINES, history: new Map([["T", ["Slice 1", "slice 3", "#12"]]]) },
    }),
    ['no longer carries "#12"'],
  );
  mustCatch(
    "a baselined tombstone in use again",
    run("## S\n\n**Check job (superseded).** Folded in.\n", {
      corpus: ["check job"],
      baselines: { ...NO_BASELINES, tombstones: new Set(["Check job (superseded)"]) },
    }),
    ["Delete its row from TOMBSTONE_BASELINE"],
  );

  return failures;
}
