import { isUninformativeRelationshipFact, readClaimSettings } from "@alfred/assistant/knowledge";
import type { DbTransaction } from "@alfred/db";
import { userFacts, type UserFact } from "@alfred/db/schemas";
import { SYNC_MODEL } from "@alfred/sync";
import { and, asc, eq, inArray } from "drizzle-orm";
import { contentVersion, SerializationError } from "./entity-row";
import { syncEntity } from "./sync-entity";

// A confirmed claim reaches the page as a statement of a Note (`./notes`).
const syncsToClient = (userId: string) =>
  and(eq(userFacts.userId, userId), eq(userFacts.status, "proposed"));

// Hide proposed relationship facts nobody can review (no-reply senders, empty values).
const isSyncedFact = (f: Pick<UserFact, "key" | "value">) =>
  !isUninformativeRelationshipFact(f.key, f.value);

/**
 * The rows that the client shows, each with its reason that Settings cannot take the value. Both
 * stages run it, in case a value changes during the pull. The reason depends on a different claim and
 * on Settings, so it can change with no new `row_version`. The version of the entry then holds it.
 */
async function toShown<Row extends Pick<UserFact, "id" | "key" | "value" | "rowVersion">>(
  tx: DbTransaction,
  userId: string,
  rows: readonly Row[],
) {
  const synced = rows.filter(isSyncedFact);
  const settings = await readClaimSettings(tx, userId, synced);

  return synced.map((row) => {
    const setting = settings.get(row.id);
    const settingProblem = setting && !setting.ok ? setting.problem : null;
    const claimVersion = row.rowVersion;

    return {
      ...row,
      settingProblem,
      claimVersion,
      rowVersion: settingProblem ? contentVersion({ claimVersion, settingProblem }) : claimVersion,
    };
  });
}

type ShownFact = Awaited<ReturnType<typeof toShown<UserFact>>>[number];

export const fetchFacts = syncEntity(SYNC_MODEL.fact, {
  versionQuery: async (tx, userId) => {
    const rows = await tx
      .select({
        id: userFacts.id,
        rowVersion: userFacts.rowVersion,
        key: userFacts.key,
        value: userFacts.value,
      })
      .from(userFacts)
      .where(syncsToClient(userId))
      .orderBy(asc(userFacts.id));

    return toShown(tx, userId, rows);
  },
  loadQuery: async (tx, userId, changed) => {
    const rows = await tx
      .select()
      .from(userFacts)
      .where(
        and(
          syncsToClient(userId),
          inArray(
            userFacts.id,
            changed.map((v) => v.id),
          ),
        ),
      )
      .orderBy(asc(userFacts.id));

    return toShown(tx, userId, rows);
  },
  map: (f: ShownFact) => {
    if (f.status !== "proposed") {
      throw new SerializationError(`cannot sync fact with status '${f.status}'`);
    }

    return {
      id: f.id,
      userId: f.userId,
      key: f.key,
      value: f.value,
      confidence: f.confidence,
      status: f.status,
      author: f.author,
      evidence: f.evidence,
      validFrom: f.validFrom,
      validUntil: f.validUntil,
      supersedesId: f.supersedesId,
      settingProblem: f.settingProblem,
      claimVersion: f.claimVersion,
      rowVersion: f.rowVersion,
      createdAt: f.createdAt,
      updatedAt: f.updatedAt,
    };
  },
});
