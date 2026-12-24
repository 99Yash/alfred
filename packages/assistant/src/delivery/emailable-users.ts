import { db, type DbTransaction } from "@alfred/db";
import { user as userTable } from "@alfred/db/schemas";
import { and, eq } from "drizzle-orm";

/** The one rule for who a recurring send may reach. */
const emailable = eq(userTable.emailVerified, true);

/**
 * Users with a verified email: the only ones a recurring send may reach.
 * Leftover test users once each drew paid briefings. Google sign-in marks real users verified.
 * Every recurring fan-out must use this, not only briefings.
 */
export async function selectEmailableUsers(): Promise<Array<{ id: string }>> {
  return db().select({ id: userTable.id }).from(userTable).where(emailable);
}

/** {@link selectEmailableUsers} for one user, for a send that is scheduled per user. */
export async function isEmailableUser(
  userId: string,
  exec: ReturnType<typeof db> | DbTransaction,
): Promise<boolean> {
  const rows = await exec
    .select({ id: userTable.id })
    .from(userTable)
    .where(and(eq(userTable.id, userId), emailable));

  return rows.length > 0;
}
