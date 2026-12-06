// Fails when a plan under `docs/plans/` has no valid `status:` in its front matter,
// or when the plan sits in the wrong folder for its status.
//
// A plan is a snapshot (docs/plans/README.md), and its status is the one line a
// reader trusts to say whether the work is still open. `vercel-mcp-retirement.md`
// read "proposed" for three weeks after #1259 had swapped the transport it
// proposed, and work was planned from it. So the status is front matter with a closed
// vocabulary, and a plan without one fails the build. The check cannot tell
// whether the value is still true; it makes the claim exist and keeps it greppable.
//
// A finished plan is a record, not a current spec. When finished plans sat beside
// live ones, a reader had to open each file to know which was current. So the folder
// follows the status: a live plan is in `docs/plans/`, and a finished plan is in
// `docs/plans/archive/`.
//
// Usage: node scripts/check-plan-status.mjs

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { listGitSourceFiles } from "./git-source-files.mjs";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

const LIVE_STATUSES = ["proposed", "in-progress"];

const FINISHED_STATUSES = ["done", "superseded"];

const PLAN_STATUSES = [...LIVE_STATUSES, ...FINISHED_STATUSES];

const LIVE_DIR = "docs/plans";

const ARCHIVE_DIR = "docs/plans/archive";

/** The `status:` value when the text opens with a `---` block holding a known one, else the reason. */
function readPlanStatus(text) {
  const frontMatter = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);

  if (!frontMatter) return { reason: "no front matter (the file must open with a `---` block)" };

  const line = frontMatter[1].split(/\r?\n/).find((entry) => entry.startsWith("status:"));

  if (!line) return { reason: "the front matter has no `status:` line" };

  const value = line.slice("status:".length).trim();

  return PLAN_STATUSES.includes(value)
    ? { status: value }
    : { reason: `\`status: ${value}\` is not one of ${PLAN_STATUSES.join(", ")}` };
}

/** `null` when the plan's folder matches its status, else the reason and the move that corrects it. */
function placementFailure(file, status) {
  const folder = dirname(file);
  const name = file.slice(folder.length + 1);

  if (folder === LIVE_DIR) {
    return LIVE_STATUSES.includes(status)
      ? null
      : `\`status: ${status}\` is finished, so the plan belongs in the archive. Run \`git mv ${file} ${ARCHIVE_DIR}/${name}\``;
  }

  if (folder === ARCHIVE_DIR) {
    return FINISHED_STATUSES.includes(status)
      ? null
      : `\`status: ${status}\` is live, so the plan belongs beside the live plans. Run \`git mv ${file} ${LIVE_DIR}/${name}\``;
  }

  return `a plan is in ${LIVE_DIR}/ (live) or ${ARCHIVE_DIR}/ (finished), not in ${folder}/`;
}

/** `null` when the plan has a valid status and sits in the folder for it, else the reason. */
function planFailure(file, text) {
  const read = readPlanStatus(text);

  return read.reason ?? placementFailure(file, read.status);
}

// A matcher that accepts everything passes a clean tree like one that works.
// Drive it on fixtures first, so "no failures" means the rule was applied.
// Each fixture is a folder, the plan text, and whether the check accepts it.
const FIXTURES = [
  [ARCHIVE_DIR, "---\nstatus: done\n---\n# Plan\n", true],
  [LIVE_DIR, "---\ntitle: x\nstatus: in-progress\n---\n", true],
  [LIVE_DIR, "---\nstatus: proposed\n---\n", true],
  [ARCHIVE_DIR, "---\nstatus: superseded\n---\n", true],
  [LIVE_DIR, "# Plan\n\nstatus: done\n", false],
  [LIVE_DIR, "---\ntitle: x\n---\nstatus: done\n", false],
  [LIVE_DIR, "---\nstatus: shipped\n---\n", false],
  [LIVE_DIR, "---\nstatus:\n---\n", false],
  [LIVE_DIR, "---\nstatus: done\n---\n", false],
  [LIVE_DIR, "---\nstatus: superseded\n---\n", false],
  [ARCHIVE_DIR, "---\nstatus: in-progress\n---\n", false],
  [ARCHIVE_DIR, "---\nstatus: proposed\n---\n", false],
  [`${LIVE_DIR}/old`, "---\nstatus: done\n---\n", false],
];

const selfTest = FIXTURES.flatMap(([folder, text, valid], index) =>
  (planFailure(`${folder}/fixture.md`, text) === null) === valid
    ? []
    : [`fixture ${index} should be ${valid ? "valid" : "refused"}`],
);

if (selfTest.length > 0) {
  console.error("plan-status self-test failed:\n");

  for (const failure of selfTest) console.error(`  ${failure}`);
  process.exit(1);
}

// A git pathspec `*` also matches `/`, so this walk reaches the archive and any deeper folder.
const plans = listGitSourceFiles([`${LIVE_DIR}/*.md`], ROOT).filter(
  (file) => file !== `${LIVE_DIR}/README.md`,
);

// An empty walk is a moved directory, not a clean tree.
for (const folder of [LIVE_DIR, ARCHIVE_DIR]) {
  if (!plans.some((file) => dirname(file) === folder)) {
    console.error(`check-plan-status: found no plan in ${folder}/, so it checked nothing there.`);
    process.exit(1);
  }
}

const failures = plans.flatMap((file) => {
  const reason = planFailure(file, readFileSync(join(ROOT, file), "utf8"));

  return reason ? [`${file}: ${reason}`] : [];
});

if (failures.length > 0) {
  console.error("Plans without a valid status, or in the wrong folder for their status:\n");

  for (const failure of failures) console.error(`- ${failure}`);
  console.error(
    "\nOpen each plan with front matter that sets `status:` to one of " +
      `${PLAN_STATUSES.join(", ")}.` +
      "\nSet it from evidence (merged PRs, the code), not from the plan's own prose." +
      `\nA ${LIVE_STATUSES.join(" or ")} plan is in ${LIVE_DIR}/.` +
      ` A ${FINISHED_STATUSES.join(" or ")} plan is in ${ARCHIVE_DIR}/.` +
      "\nAfter a move, repair the links to the plan and the relative links inside it.",
  );
  process.exit(1);
}

const archived = plans.filter((file) => dirname(file) === ARCHIVE_DIR).length;

console.log(
  `check-plan-status: ${plans.length} plans carry a valid status; ` +
    `${plans.length - archived} live in ${LIVE_DIR}/, ${archived} finished in ${ARCHIVE_DIR}/.`,
);
