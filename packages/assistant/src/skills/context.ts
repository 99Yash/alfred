import { db } from "@alfred/db";
import { integrationCredentials, skills, user } from "@alfred/db/schemas";
import { asc, eq } from "drizzle-orm";
import { readConfirmedLines } from "@alfred/assistant/knowledge";

/**
 * Read-only context for the distill step: user, confirmed statements, connected integrations,
 * and skill slugs. Gathered apart from the LLM call, so retries do not re-query.
 * No memory search here; `skill-documentation` does that later.
 */
export interface SkillLearnContext {
  userId: string;
  user: {
    name: string;
    email: string;
  };
  /** What the user said, confirmed, or set: the statements that hold now. */
  confirmed: string[];
  /** E.g. gmail, github. */
  connectedIntegrations: string[];
  /** Drives `@skill:<slug>` validation. */
  existingSkillSlugs: string[];
}

export async function collectSkillLearnContext(userId: string): Promise<SkillLearnContext> {
  const [userRow] = await db()
    .select({ name: user.name, email: user.email })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);

  if (!userRow) {
    throw new Error(`[learn-skill] user not found: ${userId}`);
  }

  // Capped at 200; past that the model drops trailing items.
  const confirmed = await readConfirmedLines(userId, 200);

  // Distinct, so two Google accounts list `google` once.
  const integrationRows = await db()
    .selectDistinct({ provider: integrationCredentials.provider })
    .from(integrationCredentials)
    .where(eq(integrationCredentials.userId, userId))
    .orderBy(asc(integrationCredentials.provider));

  const skillRows = await db()
    .select({ slug: skills.slug })
    .from(skills)
    .where(eq(skills.userId, userId))
    .orderBy(asc(skills.slug));

  return {
    userId,
    user: { name: userRow.name, email: userRow.email },
    confirmed,
    connectedIntegrations: integrationRows.map((r) => r.provider),
    existingSkillSlugs: skillRows.map((r) => r.slug),
  };
}
