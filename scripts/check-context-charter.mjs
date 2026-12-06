// Fails when an entry in CONTEXT.md breaks the charter in the file's header: an entry over the byte budget, a date, issue number, milestone, or build slice in an entry, a "not built" label on names that exist in the code, or a tombstone whose word nothing uses.
//
// The rules and the entry grammar live in ./context-charter.mjs. This file holds
// the baselines and reads the tree. A baseline lists the entries that broke a rule
// when this gate came in. It can only get shorter: the check fails when a listed
// entry no longer breaks its rule, so the list cannot go stale. Cut an entry from
// the owner's direction, then delete its row.
//
// The byte budget comes from the measurement of the 181 entries at the time this
// gate came in: p50 452, p75 676, p90 905, p95 1170, max 2803. The audit named the
// ADR-0122 and ADR-0137 sections as the target shape, and their largest entry is
// 853 bytes. ENTRY_BYTE_LIMIT (1000) holds them, with room, and 15 entries were
// over it.
//
// Usage:
//   node scripts/check-context-charter.mjs           check
//   node scripts/check-context-charter.mjs --report  also print the size percentiles and the largest entries

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { charterFailures, ENTRY_BYTE_LIMIT } from "./context-charter.mjs";
import { contextCharterSelfTestFailures } from "./context-charter.selftest.mjs";
import { listGitSourceFiles } from "./git-source-files.mjs";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

const REPORT = process.argv.includes("--report");

/** term → the byte ceiling. The entry may get shorter, never longer. */
const OVERSIZE_BASELINE = new Map([
  ["Policy mode", 1170],
  ["Action staging", 1082],
  ["Active tool surface", 1414],
  ["Run grounding", 1196],
  ["Event source + type", 1095],
  ["Raw receipt", 1470],
  ["`<trigger_event>` message", 1066],
  ["Triage override floor", 1484],
  ["Thread state (triage)", 1931],
  ["Briefing reference", 1024],
  ["Todo-worthiness rubric", 1437],
  ["Standing instruction", 1098],
  ["Standing instruction schema", 1456],
  ["Instruction application model (designed, not built)", 2803],
  ["Suppression standing instruction", 1938],
]);

/**
 * term → the markers it still carries. A new marker fails; a removed one must
 * leave the row. These markers carry meaning in their sentence (an amendment
 * date, a slice that a sentence depends on), so only the owner can reword them.
 */
const HISTORY_BASELINE = new Map([
  ["Chat", ["Phase 6", "2026-08-16"]],
  ["User directives vs decisions", ["2026-06-01"]],
  ["Explicit-DAG workflow (retired, ADR-0017 amendment 2026-11-17)", ["2026-11-17"]],
  ["Content-at-rest posture", ["slice 0b"]],
  ["Sender prior", ["slice 1"]],
  ["Observation layer", ["slice 1"]],
  ["Thread state (triage)", ["slice 3", "slice 7"]],
  ["Todo-worthiness rubric", ["slice 3", "slice 7"]],
  ["Meeting prep packet", ["MEET-001", "MEET-002"]],
  ["Memory rationale", ["SEARCH-001"]],
  ["Standing instruction", ["2026-12-05"]],
  ["Standing instruction schema", ["2026-12-05"]],
  ["Instruction application model (designed, not built)", ["2026-06-17", "2026-12-05"]],
  ["Suppression standing instruction", ["slice 4a", "slice 4b"]],
  ["Target disambiguation (resolve-at-write)", ["slice 4b"]],
  ["Standing instructions surface (designed, not built)", ["2026-06-17"]],
]);

/** Terms of tombstones whose words no tracked file outside CONTEXT.md and the ADRs uses. */
const TOMBSTONE_BASELINE = new Set([
  // Only the HIL gate entry of CONTEXT.md and ADR-0017 use the word.
  "Explicit-DAG workflow (retired, ADR-0017 amendment 2026-11-17)",
]);

/** Source whose identifiers prove that a name exists in the code. */
const SOURCE_FILE = /^(?:packages|apps)\/.*\.(?:ts|tsx|mjs|js|sql)$/;

/** Text files that can still use a superseded word. */
const TEXT_FILE = /\.(?:ts|tsx|mjs|js|sql|md|json|ya?ml|txt|sh|html|css)$/;

/**
 * Files that do not count as a use of a superseded word: the glossary itself, the
 * ADRs (they are the history), the lockfile, and this gate (its baseline and
 * fixtures name the words).
 */
const NOT_A_USE = [
  /^CONTEXT\.md$/,
  /^decisions\.md$/,
  /^docs\/decisions\//,
  /^pnpm-lock\.yaml$/,
  /^scripts\/(?:check-)?context-charter(?:\.selftest)?\.mjs$/,
];

// A check that cannot see a broken entry passes a clean file like one that works.
// Run the fixtures first, so "no failures" means the rules were applied.
const selfTest = contextCharterSelfTestFailures();

if (selfTest.length > 0) {
  console.error("context-charter self-test failed:\n");

  for (const failure of selfTest) console.error(`  ${failure}`);
  console.error("\nFix the rules in scripts/context-charter.mjs before you trust this check.");
  process.exit(1);
}

const files = listGitSourceFiles(["."], ROOT);

const defined = new Set();

for (const file of files.filter((name) => SOURCE_FILE.test(name))) {
  for (const token of readFileSync(join(ROOT, file), "utf8").matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)) {
    defined.add(token[0]);
  }
}

const corpus = files
  .filter((name) => TEXT_FILE.test(name) && !NOT_A_USE.some((pattern) => pattern.test(name)))
  .map((name) => readFileSync(join(ROOT, name), "utf8"));

// An empty walk is a moved tree, not a clean file.
if (defined.size === 0 || corpus.length === 0) {
  console.error(
    "check-context-charter: the walk found no source under packages/ or apps/, or no text file, so it checked nothing.",
  );
  process.exit(1);
}

const { failures, units } = charterFailures({
  text: readFileSync(join(ROOT, "CONTEXT.md"), "utf8"),
  defined,
  corpus,
  baselines: {
    oversize: OVERSIZE_BASELINE,
    history: HISTORY_BASELINE,
    tombstones: TOMBSTONE_BASELINE,
  },
});

const entries = units.filter((unit) => unit.kind === "entry");

if (REPORT) {
  const sizes = entries.map((entry) => entry.bytes).toSorted((a, b) => a - b);
  const percentile = (p) => sizes[Math.min(sizes.length - 1, Math.floor((p / 100) * sizes.length))];

  console.log(`${entries.length} entries, ${sizes.reduce((a, b) => a + b, 0)} bytes in all.`);
  console.log(
    [50, 75, 90, 95, 99].map((p) => `p${p} ${percentile(p)}`).join(", ") + `, max ${sizes.at(-1)}`,
  );
  console.log("The 10 largest entries:");

  for (const entry of entries.toSorted((a, b) => b.bytes - a.bytes).slice(0, 10)) {
    console.log(`  ${entry.bytes}  CONTEXT.md:${entry.line}  ${entry.term}`);
  }

  console.log("");
}

if (failures.length > 0) {
  console.error("CONTEXT.md breaks the charter in its header:\n");

  for (const failure of failures) console.error(`- ${failure}`);
  console.error(
    "\nAn entry holds the definition of a term and the non-obvious reason for its shape." +
      "\nDo not add a row to a baseline in scripts/check-context-charter.mjs to pass:" +
      "\nthe baselines may only get shorter.",
  );
  process.exit(1);
}

console.log(
  `check-context-charter: ${entries.length} entries keep the charter; ` +
    `${OVERSIZE_BASELINE.size} over ${ENTRY_BYTE_LIMIT} bytes, ` +
    `${HISTORY_BASELINE.size} with history markers, and ${TOMBSTONE_BASELINE.size} dead tombstones stay in the baselines.`,
);
