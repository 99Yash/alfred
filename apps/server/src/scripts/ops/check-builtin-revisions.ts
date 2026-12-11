/**
 * Fail when the hash of a built-in revision changes and its `definitionVersion` does not increase
 * (workflows.md §4, owner 2026-12-11). The hash is `builtinRevisionContentHash`, the one that the
 * seeder writes. It covers the prompt constants, the step ids, and the seeded fields. Thus a prompt
 * edit must raise the version, and the runs after the deploy name a new revision.
 *
 * The baseline `apps/server/src/builtins/revision-baseline.json` records the version and the hash of each seeded module.
 * The check also fails:
 * - when a seeded module does not declare `definitionPrompts`, because the hash then covers no prompt
 * - when the baseline and the registry differ in any way, so the baseline stays current
 * - when no module is seeded, because the check then compares nothing
 *
 * Usage:
 *   pnpm check:builtin-revisions          # check
 *   pnpm check:builtin-revisions --write  # record a raised version (refused for a hash-only change)
 */

import { readFileSync, writeFileSync } from "node:fs";
import { parseJsonWith } from "@alfred/contracts";
import { z } from "zod";
import { builtinRevisionContentHash } from "@alfred/assistant/automation/seeder";
import { listSeededWorkflows } from "@alfred/assistant/execution";
import { registerBuiltinWorkflows } from "~/builtins/index";

const BASELINE_PATH = new URL("../../builtins/revision-baseline.json", import.meta.url);

const baselineSchema = z.record(
  z.string(),
  z.object({ definitionVersion: z.number().int().positive(), contentHash: z.string() }),
);

type Baseline = z.infer<typeof baselineSchema>;

function currentRevisions(): Baseline {
  registerBuiltinWorkflows();
  const seeded = listSeededWorkflows().toSorted((a, b) => a.slug.localeCompare(b.slug));

  return Object.fromEntries(
    seeded.map((wf) => [
      wf.slug,
      { definitionVersion: wf.definitionVersion, contentHash: builtinRevisionContentHash(wf) },
    ]),
  );
}

function missingPrompts(): string[] {
  return listSeededWorkflows()
    .filter((wf) => wf.definitionPrompts === undefined)
    .map(
      (wf) => `${wf.slug}: declare \`definitionPrompts\` (use [] for a module with no model call)`,
    );
}

function compare(baseline: Baseline, current: Baseline) {
  const blocking: string[] = [];
  const stale: string[] = [];

  for (const [slug, now] of Object.entries(current)) {
    const before = baseline[slug];

    if (!before) {
      stale.push(`${slug}: new seeded module`);
      continue;
    }

    if (
      before.contentHash === now.contentHash &&
      before.definitionVersion === now.definitionVersion
    ) {
      continue;
    }

    if (now.definitionVersion <= before.definitionVersion) {
      blocking.push(
        `${slug}: the revision hash changed, but definitionVersion is ${now.definitionVersion} (baseline ${before.definitionVersion}). Raise it.`,
      );
      continue;
    }

    stale.push(
      `${slug}: definitionVersion ${before.definitionVersion} -> ${now.definitionVersion}`,
    );
  }

  for (const slug of Object.keys(baseline)) {
    if (!(slug in current)) stale.push(`${slug}: no longer seeded`);
  }

  return { blocking, stale };
}

function main(): void {
  const write = process.argv.includes("--write");
  const current = currentRevisions();

  if (Object.keys(current).length === 0) {
    console.error(
      "check-builtin-revisions: no seeded module is registered, so nothing is checked.",
    );
    process.exit(1);
  }

  const baseline = parseJsonWith(readFileSync(BASELINE_PATH, "utf8"), baselineSchema);

  if (baseline === null) {
    console.error("check-builtin-revisions: revision-baseline.json does not parse.");
    process.exit(1);
  }

  const { blocking, stale } = compare(baseline, current);
  const blockingAll = [...missingPrompts(), ...blocking];

  if (blockingAll.length > 0) {
    console.error("check-builtin-revisions failed:\n");

    for (const line of blockingAll) console.error(`  ${line}`);
    process.exit(1);
  }

  if (stale.length > 0 && !write) {
    console.error("check-builtin-revisions: the baseline is not current:\n");

    for (const line of stale) console.error(`  ${line}`);
    console.error("\nRun `pnpm check:builtin-revisions --write` and commit the baseline.");
    process.exit(1);
  }

  if (write && stale.length > 0) {
    writeFileSync(BASELINE_PATH, `${JSON.stringify(current, null, 2)}\n`);
    console.log(`check-builtin-revisions: wrote ${Object.keys(current).length} modules.`);

    return;
  }

  console.log(
    `check-builtin-revisions: ${Object.keys(current).length} seeded modules match the baseline.`,
  );
}

main();
