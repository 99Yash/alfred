/**
 * Write the first Notes from the claims that the user said or confirmed (ADR-0137 decision 9,
 * docs/theory/memory.md section 9). The unreviewed proposals do not move. `user_facts` does not
 * change, because its readers stay until the last step.
 *
 * It works only on a user with no Note, so a second run writes nothing. A claim that it cannot
 * carry over stops the user: it prints the reason, and it writes no Note for that user.
 * Bundled for prod. Dry by default; `--commit` writes.
 *
 *   node dist/scripts/ops/seed-notes-committed.js
 *   node dist/scripts/ops/seed-notes-committed.js --commit
 */
import { claimProducer } from "@alfred/assistant/knowledge";
import { RELATIONSHIP_FACT_PREFIX, toMessage } from "@alfred/contracts";
import { noteStatementsSchema } from "@alfred/contracts/notes";
import { registrableDomain, thingKey } from "@alfred/contracts/thing-key";
import { db, warmPool } from "@alfred/db";
import { createId, runAtomic } from "@alfred/db/helpers";
import { notes, userFacts, type NewNote } from "@alfred/db/schemas";
import { and, asc, eq, gt, isNull, or } from "drizzle-orm";
import { z } from "zod";
import { closeScriptResources } from "../script-runtime";

const COMMIT = process.argv.includes("--commit");

type Claim = typeof userFacts.$inferSelect;

const textSchema = z.string().trim().min(1);

const relationshipSchema = z.union([
  textSchema.transform((role) => ({ role, since: undefined })),
  z.strictObject({ role: textSchema, since: textSchema.optional() }),
]);

/** The claim in words. It adds nothing to the stored value, and it throws on a value it cannot read. */
function claimText(claim: Claim): string {
  if (claim.key.startsWith(RELATIONSHIP_FACT_PREFIX)) {
    const { role, since } = relationshipSchema.parse(claim.value);

    return `Relationship to the user: ${role}${since ? `, since ${since}` : ""}.`;
  }

  const label = claim.key.replace(/[_:]+/g, " ");

  return `${label.charAt(0).toUpperCase()}${label.slice(1)}: ${textSchema.parse(claim.value)}.`;
}

/** The statements of one Note. The parse refuses evidence that a statement cannot cite. */
function statementsOf(claims: readonly Claim[]) {
  return noteStatementsSchema.parse(
    claims.map((claim) => ({
      id: createId("st"),
      text: claimText(claim),
      mark: claim.author === "user" ? "user_said" : "confirmed",
      state: { status: "active" },
      citations: claim.evidence,
      trueFrom: claim.validFrom?.toISOString() ?? null,
      trueUntil: claim.validUntil?.toISOString() ?? null,
    })),
  );
}

/** A `relationship:<email>` claim is about that person. Each other claim is about the user. */
function firstNotes(userId: string, claims: readonly Claim[]): NewNote[] {
  const base = () => ({
    noteId: createId("note"),
    userId,
    version: 1,
    producer: claimProducer({ pipeline: "seed-notes" }),
  });

  const aboutUser = claims.filter((claim) => !claim.key.startsWith(RELATIONSHIP_FACT_PREFIX));

  const people = Map.groupBy(
    claims.filter((claim) => claim.key.startsWith(RELATIONSHIP_FACT_PREFIX)),
    (claim) => claim.key.slice(RELATIONSHIP_FACT_PREFIX.length).trim().toLowerCase(),
  );

  const out: NewNote[] = [];

  if (aboutUser.length > 0) {
    out.push({
      ...base(),
      subject: "user",
      title: "The user",
      statements: statementsOf(aboutUser),
    });
  }

  for (const [email, about] of people) {
    const domain = registrableDomain(email.slice(email.lastIndexOf("@") + 1));
    const key = domain && thingKey({ domain, key: email });

    if (!key) throw new Error("a relationship claim has an address with no registrable domain");

    out.push({
      ...base(),
      subject: "thing",
      title: email,
      thingKind: "person",
      thingKeys: [key],
      statements: statementsOf(about),
    });
  }

  return out;
}

async function seedUser(userId: string, claims: readonly Claim[]): Promise<void> {
  console.log(`\n=== user=${userId} claims=${claims.length} ===`);

  const rows = firstNotes(userId, claims);

  const written = await runAtomic(db(), async (tx) => {
    const [existing] = await tx
      .select({ id: notes.id })
      .from(notes)
      .where(eq(notes.userId, userId))
      .limit(1);

    if (existing) return false;

    if (COMMIT) await tx.insert(notes).values(rows);

    return true;
  });

  if (!written) {
    console.log("  the user has a Note already; nothing to do");

    return;
  }

  for (const row of rows) {
    console.log(`  ${COMMIT ? "wrote" : "[dry] would write"} ${row.subject} Note`);

    for (const s of row.statements) {
      const cites = s.citations.map((citation) => citation.kind).join(", ");
      console.log(`    ${s.id} [${s.mark}] ${s.text} (cites: ${cites})`);
    }
  }
}

async function main() {
  await warmPool();

  console.log(`# First Notes: mode=${COMMIT ? "COMMIT" : "DRY"}`);

  // `confirmed` covers both: a claim that the user said is confirmed at write.
  const claims = await db()
    .select()
    .from(userFacts)
    .where(
      and(
        eq(userFacts.status, "confirmed"),
        or(isNull(userFacts.validUntil), gt(userFacts.validUntil, new Date())),
      ),
    )
    .orderBy(asc(userFacts.createdAt), asc(userFacts.id));

  for (const [userId, own] of Map.groupBy(claims, (claim) => claim.userId)) {
    try {
      await seedUser(userId, own);
    } catch (e) {
      console.error(`  ! no Note written: ${toMessage(e)}`);
      process.exitCode = 1;
    }
  }

  console.log("\n# done");
}

try {
  await main();
} catch (e) {
  // Message only: a serialized Error can leak DATABASE_URL.
  console.error(toMessage(e));
  process.exitCode = 1;
} finally {
  await closeScriptResources();
}
