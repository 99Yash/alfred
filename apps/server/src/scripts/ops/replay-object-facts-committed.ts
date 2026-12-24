/**
 * Rebuild each `integration_objects` row from its fact rows, and report each difference (ADR-0122
 * slice 2, ADR-0141 decision 8). It writes nothing by default.
 *
 * The verdicts are in `FACT_REPLAY_VERDICTS`. The exit code is 1 for a `fault`, and for a
 * `needs_migrated_fact` that is still there at the end. `event_time_order` is expected.
 *
 * Usage, from `apps/server`:
 *   pnpm exec tsx --env-file=.env src/scripts/ops/replay-object-facts-committed.ts
 *   ... --user <id>   # one user
 *   ... --commit      # write a `migrated` fact for each row that an older server wrote
 *
 * Read the report before `--commit`: a migrated fact accepts the row as it is, and the report shows
 * each field that differs from the last fact.
 */

import { parseArgs } from "node:util";
import {
  checkFactReplay,
  FACT_REPLAY_VERDICTS,
  type FactReplayResult,
  listFactReplayUsers,
  objectStateStore,
} from "@alfred/assistant/connections";
import { toMessage } from "@alfred/contracts";
import { closeScriptResources } from "../script-runtime";

const { values } = parseArgs({
  options: { user: { type: "string" }, commit: { type: "boolean", default: false } },
});

function report(userId: string, results: readonly FactReplayResult[]): boolean {
  const byVerdict = Map.groupBy(results, (result) => result.verdict);

  console.log(`user ${userId}: ${results.length} rows and families`);

  for (const verdict of FACT_REPLAY_VERDICTS) {
    const found = byVerdict.get(verdict) ?? [];

    console.log(`  ${verdict}: ${found.length}`);

    if (verdict === "match") continue;

    for (const result of found) {
      console.log(`    ${result.objectId ?? result.familyKey} ${result.detail ?? ""}`.trimEnd());

      for (const { field, stored, replayed } of result.differences) {
        console.log(`      ${field}: ${JSON.stringify(stored)} -> ${JSON.stringify(replayed)}`);
      }
    }
  }

  return !byVerdict.has("fault") && !byVerdict.has("needs_migrated_fact");
}

async function main(): Promise<void> {
  const users = values.user ? [values.user] : await listFactReplayUsers();

  let clean = true;

  for (const userId of users) {
    let results = await checkFactReplay(userId);

    if (values.commit) {
      let repaired = 0;

      for (const { objectId, verdict } of results) {
        if (objectId === null || verdict !== "needs_migrated_fact") continue;

        if (await objectStateStore.repairStateFact(userId, objectId)) repaired += 1;
      }

      // The first report shows what each migrated fact accepted.
      if (repaired > 0) report(userId, results);
      console.log(`user ${userId}: wrote ${repaired} migrated facts`);
      results = await checkFactReplay(userId);
    }

    clean = report(userId, results) && clean;
  }

  if (!clean) process.exitCode = 1;
}

try {
  await main();
} catch (err) {
  console.error(toMessage(err));
  process.exitCode = 1;
} finally {
  await closeScriptResources();
}
