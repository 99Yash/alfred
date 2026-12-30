/**
 * Write the first Notes from the claims that the user said or confirmed (ADR-0137 decision 9,
 * docs/theory/memory.md section 9). The unreviewed proposals do not move. `user_facts` does not
 * change, because its readers stay until the last step.
 *
 * Each claim gets one disposition: a statement, `source_owned` (a connected account holds the
 * value), or the reason that blocks it. One blocked claim stops the user, so no import is partial.
 * The work for one user is one transaction, and fact writes wait for it.
 *
 * `planClaimNotes` holds the rule, and each write of the memory page uses it too. So a second run
 * finds nothing to write, unless a claim changed by a different path. A blocked claim or an error
 * gives exit code 1.
 *
 * Run it with `--commit` after the deploy is live and the old instances are gone, not before the
 * merge. An old instance writes the claim only, so a Note from before its last write can be stale.
 * Until the script runs, a prompt has no user Note, or the one that a page write of the new server
 * made. After a rollback and a new deploy, run it again.
 *
 * The output has ids, counts, and codes only. `--preview` also prints the private text, so use it
 * only on a local terminal. Bundled for prod. Dry by default; `--commit` writes.
 *
 *   node dist/scripts/ops/seed-notes-committed.js
 *   node dist/scripts/ops/seed-notes-committed.js --preview
 *   node dist/scripts/ops/seed-notes-committed.js --commit
 */
import {
  claimProducer,
  holdFactWrites,
  planClaimNotes,
  writeClaimNotes,
  type DisposedClaim,
} from "@alfred/assistant/knowledge";
import { assertNever, toDisplayText } from "@alfred/contracts";
import { db, warmPool, type DbTransaction } from "@alfred/db";
import { runAtomic } from "@alfred/db/helpers";
import { pgErrorChain } from "@alfred/db/pg-errors";
import { user } from "@alfred/db/schemas";
import { asc } from "drizzle-orm";
import { closeScriptResources } from "../script-runtime";

const COMMIT = process.argv.includes("--commit");

const PREVIEW = process.argv.includes("--preview");

const PIPELINE = "seed-notes";

function printClaim({ claim, disposition, sameTextAsAccount }: DisposedClaim): void {
  if (sameTextAsAccount) {
    console.log(`  ${claim.id} ? same text as a connected account, but the key does not name it`);

    // A key can be free text.
    if (PREVIEW) console.log(`      ${claim.key}`);
  }

  switch (disposition.kind) {
    case "kept":
    case "added": {
      const { id, mark, citations, text } = disposition.statement;
      const cites = citations.map((citation) => citation.kind).join(",");
      console.log(`  ${claim.id} -> ${disposition.kind} ${id} [${mark}] cites=${cites}`);

      if (PREVIEW) console.log(`      ${disposition.about ?? "The user"} | ${text}`);
      break;
    }

    case "blocked":
      console.log(`  ${claim.id} -> blocked: ${disposition.reason}`);

      if (PREVIEW) console.log(`      ${claim.key} | ${toDisplayText(claim.value)}`);
      break;
    case "source_owned":
      console.log(`  ${claim.id} -> source_owned`);

      if (PREVIEW) console.log(`      ${claim.key} | ${toDisplayText(claim.value)}`);
      break;
    default:
      assertNever(disposition, "disposition");
  }
}

/** The result is false when the owner must act. */
async function seedUser(tx: DbTransaction, userId: string): Promise<boolean> {
  // From here a write of the memory page waits for the end of this transaction. This lock comes
  // before the lock of the plan, as in a page write, so the two cannot deadlock.
  await holdFactWrites(tx);
  const plan = await planClaimNotes(tx, userId);

  const count = (kind: DisposedClaim["disposition"]["kind"]) =>
    plan.claims.filter((one) => one.disposition.kind === kind).length;

  const blocked = count("blocked");

  console.log(
    `  claims=${plan.claims.length} added=${count("added")} kept=${count("kept")} ` +
      `ended=${plan.ended.length} blocked=${blocked} source_owned=${count("source_owned")} ` +
      `expired=${plan.expired} ` +
      `same_text_as_account=${plan.claims.filter((one) => one.sameTextAsAccount).length}`,
  );

  for (const one of plan.claims) printClaim(one);

  for (const id of plan.ended) console.log(`  ${id} -> ended`);

  for (const { claimId, reason } of plan.unkeptRejections) {
    console.log(`  ${claimId} ? rejected, but no Note keeps it: ${reason}`);
  }

  if (blocked > 0) {
    console.log("  ! no Note written: settle each blocked claim first");

    return false;
  }

  if (COMMIT) await writeClaimNotes(tx, plan, claimProducer({ pipeline: PIPELINE }));
  console.log(`  ${COMMIT ? "wrote" : "[dry] would write"} ${plan.versions.length} Note versions`);

  return true;
}

/** The name and the code of an error. A message can hold the bound parameters, or a value. */
function errorCode(e: unknown): string {
  const name = e instanceof Error ? e.name : "unknown error";
  const code = [...pgErrorChain(e)].find((link) => link.code)?.code;

  return code ? `${name} ${code}` : name;
}

async function main() {
  await warmPool();

  console.log(
    `# First Notes: mode=${COMMIT ? "COMMIT" : "DRY (a commit makes new statement ids)"}`,
  );

  // Each user, not only a user with a claim: the last claim of a seeded user can go.
  for (const { id } of await db().select({ id: user.id }).from(user).orderBy(asc(user.id))) {
    console.log(`\n=== user=${id} ===`);

    try {
      if (!(await runAtomic(db(), (tx) => seedUser(tx, id)))) process.exitCode = 1;
    } catch (e) {
      console.error(`  ! rolled back: ${errorCode(e)}`);
      process.exitCode = 1;
    }
  }

  console.log("\n# done");
}

try {
  await main();
} catch (e) {
  console.error(errorCode(e));
  process.exitCode = 1;
} finally {
  await closeScriptResources();
}
