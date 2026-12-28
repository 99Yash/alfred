/**
 * Smoke test for skill-documentation: the owner's accept of a Learn body
 * starts it, it proposes a `documented` revision that is not live, and it sends a `skill_documented` email.
 *
 *   $ pnpm --filter server tsx --env-file=.env src/scripts/smokes/smoke-skill-documentation.ts
 *
 * Pre-reqs:
 *   - `pnpm dev` running.
 *   - At least one user row.
 *   - A key for the boss-tier model. A run costs tens of cents.
 *   - RESEND_API_KEY and RESEND_FROM_EMAIL. The smoke really sends; use a sandbox address.
 */
import { z } from "zod";
import { randomUUID } from "node:crypto";
import {
  decideSkillRevision,
  LEARN_SKILL_WORKFLOW_SLUG,
  learnSkillConcurrencyKey,
  SKILL_DOCUMENTATION_WORKFLOW_SLUG,
  skillDocumentationConcurrencyKey,
} from "@alfred/assistant/skills";
import { startRun, agentQueue } from "@alfred/assistant/execution";
import { warmPool } from "@alfred/db";
import { db } from "@alfred/db";
import {
  agentRuns,
  emailSends,
  runIsNotTerminal,
  skillRevisions,
  skillRuns,
  skills,
  user as userTable,
} from "@alfred/db/schemas";
import { and, desc, eq } from "drizzle-orm";
import { registerBuiltinWorkflows } from "~/builtins";
import { closeScriptResources } from "../script-runtime";

const POLL_INTERVAL_MS = 1_000;

const LEARN_TIMEOUT_MS = 90_000;

const DOC_TIMEOUT_MS = 5 * 60_000;

const SAMPLE_PROMPT =
  "i am looking for remote engineering jobs with $40k+ minimum salary. " +
  "i prefer early-stage startups working with react, typescript, and ai. " +
  "draft cold emails with lowercase subject lines that open with a compliment about the company.";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`assertion failed: ${msg}`);
}

async function pickUser() {
  const rows = await db()
    .select({ id: userTable.id, email: userTable.email, name: userTable.name })
    .from(userTable)
    .limit(1);

  return rows[0] ?? null;
}

async function pollRun(runId: string, label: string, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  let lastStep: string | null = null;

  while (Date.now() < deadline) {
    const [row] = await db().select().from(agentRuns).where(eq(agentRuns.id, runId));

    if (!row) throw new Error(`run ${runId} not found while waiting for ${label}`);

    if (row.currentStep !== lastStep) {
      console.log(`[smoke-skill-doc]   ${label} → ${row.currentStep} (status=${row.status})`);
      lastStep = row.currentStep;
    }

    if (row.status === "completed" || row.status === "failed" || row.status === "cancelled") {
      return row;
    }

    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }

  throw new Error(`timed out waiting for ${label} on run ${runId}`);
}

/** The fields of the learn-skill workflow output that this smoke reads. */
const learnOutputSchema = z.object({
  revisionId: z.string(),
});

/** The fields of the skill-documentation workflow output that this smoke reads. */
const documentationOutputSchema = z.object({
  skillId: z.string(),
  revisionId: z.string(),
  emailStatus: z.enum(["sent", "duplicate", "failed"]),
  emailSendId: z.string(),
  documentHitCount: z.number(),
  memoryHitCount: z.number(),
});

async function main() {
  await warmPool();
  registerBuiltinWorkflows();

  const u = await pickUser();

  if (!u) {
    console.log("[smoke-skill-doc] no user rows — sign in first.");

    return;
  }

  console.log(`[smoke-skill-doc] target: ${u.email} (id=${u.id})`);

  const testSlug = "smoke-skill-doc";

  const [existing] = await db()
    .select({ id: skills.id })
    .from(skills)
    .where(and(eq(skills.userId, u.id), eq(skills.slug, testSlug)))
    .limit(1);

  let skillId: string;

  if (existing) {
    skillId = existing.id;
    await db()
      .update(skills)
      .set({ status: "draft", currentRevisionId: null, name: "Untitled skill" })
      .where(eq(skills.id, skillId));
    console.log(`[smoke-skill-doc] reset existing skill ${skillId} to draft`);
  } else {
    const [row] = await db()
      .insert(skills)
      .values({ userId: u.id, slug: testSlug, name: "Untitled skill", status: "draft" })
      .returning({ id: skills.id });

    if (!row) throw new Error("failed to insert smoke skill");
    skillId = row.id;
    console.log(`[smoke-skill-doc] created skill ${skillId}`);
  }

  // Cancel in-flight runs for this skill, or the concurrency index blocks the inserts.
  const concurrencyKeysBySlug: Array<[string, string]> = [
    [LEARN_SKILL_WORKFLOW_SLUG, learnSkillConcurrencyKey(skillId)],
    [SKILL_DOCUMENTATION_WORKFLOW_SLUG, skillDocumentationConcurrencyKey(skillId)],
  ];

  for (const [slug, concurrencyKey] of concurrencyKeysBySlug) {
    const stomped = await db()
      .update(agentRuns)
      .set({ status: "cancelled", endedAt: new Date(), updatedAt: new Date() })
      .where(
        and(
          eq(agentRuns.userId, u.id),
          eq(agentRuns.workflowSlug, slug),
          eq(agentRuns.concurrencyKey, concurrencyKey),
          runIsNotTerminal(agentRuns.status),
        ),
      )
      .returning({ id: agentRuns.id });

    if (stomped.length) {
      console.log(`[smoke-skill-doc] cancelled ${stomped.length} prior ${slug} run(s)`);
    }
  }

  const learn = await startRun({
    userId: u.id,
    workflowSlug: LEARN_SKILL_WORKFLOW_SLUG,
    input: { skillId, prompt: SAMPLE_PROMPT, reason: "manual" },
    trigger: { kind: "manual" },
    occurrence: { kind: "manual", requestId: randomUUID() },
  });

  console.log(`[smoke-skill-doc] learn enqueued: ${learn.runId}`);

  const learnRun = await pollRun(learn.runId, "learn-skill", LEARN_TIMEOUT_MS);
  assert(
    learnRun.status === "completed",
    `learn status=${learnRun.status} error=${JSON.stringify(learnRun.error)}`,
  );

  const learnOut = learnOutputSchema.parse(learnRun.output);

  const v1RevisionId = learnOut.revisionId;

  const accepted = await decideSkillRevision({
    userId: u.id,
    skillId,
    revisionId: v1RevisionId,
    decision: "accept",
  });

  assert(accepted.kind === "decided", `accept outcome=${accepted.kind}`);

  const [docRunRow] = await db()
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.userId, u.id),
        eq(agentRuns.workflowSlug, SKILL_DOCUMENTATION_WORKFLOW_SLUG),
        eq(agentRuns.concurrencyKey, skillDocumentationConcurrencyKey(skillId)),
        runIsNotTerminal(agentRuns.status),
      ),
    )
    .limit(1);

  assert(docRunRow, "expected the accept to start a doc run");
  const docRunId = docRunRow.id;

  const docRun = await pollRun(docRunId, "skill-documentation", DOC_TIMEOUT_MS);
  assert(
    docRun.status === "completed",
    `doc status=${docRun.status} error=${JSON.stringify(docRun.error)}`,
  );

  const docOut = documentationOutputSchema.parse(docRun.output);

  console.log(
    `[smoke-skill-doc] doc output: v2Rev=${docOut.revisionId} ` +
      `email=${docOut.emailStatus} sendId=${docOut.emailSendId} ` +
      `docHits=${docOut.documentHitCount} memHits=${docOut.memoryHitCount}`,
  );
  assert(docOut.skillId === skillId, "doc output skillId mismatch");
  assert(docOut.revisionId !== v1RevisionId, "v2 must be a fresh revision id");
  assert(docOut.emailStatus !== "failed", `email send failed: ${docOut.emailStatus}`);

  const [postSkill] = await db().select().from(skills).where(eq(skills.id, skillId));
  assert(postSkill, "skill row missing after doc");
  assert(
    postSkill.currentRevisionId === v1RevisionId,
    `current_revision_id should stay v1 (${v1RevisionId}), got ${postSkill.currentRevisionId}`,
  );

  const [v2] = await db()
    .select()
    .from(skillRevisions)
    .where(eq(skillRevisions.id, docOut.revisionId));

  assert(v2, "v2 skill_revisions row missing");
  assert(v2.kind === "documented", `expected v2 kind=documented, got ${v2.kind}`);
  assert(v2.review === "pending", `expected v2 review=pending, got ${v2.review}`);
  assert(v2.baseRevisionId === v1RevisionId, "v2 baseRevisionId mismatch");
  console.log(`[smoke-skill-doc] v2 body preview:\n${v2.body.slice(0, 600)}\n...`);

  const [docSkillRun] = await db()
    .select()
    .from(skillRuns)
    .where(eq(skillRuns.agentRunId, docRunId));

  assert(docSkillRun, "skill_runs row for doc workflow missing");
  assert(
    docSkillRun.kind === "document",
    `expected skill_runs.kind=document, got ${docSkillRun.kind}`,
  );
  assert(
    docSkillRun.status === "completed",
    `expected skill_runs.status=completed, got ${docSkillRun.status}`,
  );

  const [emailRow] = await db()
    .select()
    .from(emailSends)
    .where(
      and(
        eq(emailSends.userId, u.id),
        eq(emailSends.idempotencyKey, `skill-doc:${docOut.revisionId}`),
      ),
    )
    .orderBy(desc(emailSends.createdAt))
    .limit(1);

  assert(emailRow, "email_sends row not found for v2 revision");
  console.log(
    `[smoke-skill-doc] email row: subject="${emailRow.subject}" status=${emailRow.status} providerMessageId=${emailRow.providerMessageId}`,
  );
  assert(
    emailRow.kind === "skill_documented",
    `expected emailSends.kind=skill_documented, got ${emailRow.kind}`,
  );

  console.log("\n[smoke-skill-doc] PASS");
}

try {
  await main();
} catch (err) {
  console.error("[smoke-skill-doc] FAIL", err instanceof Error ? (err.stack ?? err.message) : err);
  process.exitCode = 1;
} finally {
  await closeScriptResources(agentQueue.close);
}
