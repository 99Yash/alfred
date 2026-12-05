import { readStoredStandingInstruction } from "@alfred/contracts";
import { instructions, type Instruction } from "@alfred/db/schemas";
import { SYNC_MODEL } from "@alfred/sync";
import { and, asc, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import { SerializationError } from "./entity-row";
import { syncEntity } from "./sync-entity";

/** The Instructions in force: the rows that triage and the briefing read now. */
const inForce = (userId: string) =>
  and(
    eq(instructions.userId, userId),
    eq(instructions.status, "confirmed"),
    or(isNull(instructions.validUntil), gt(instructions.validUntil, sql`now()`)),
  );

export const fetchInstructions = syncEntity(SYNC_MODEL.instruction, {
  versionQuery: (tx, userId) =>
    tx
      .select({ id: instructions.id, rowVersion: instructions.rowVersion })
      .from(instructions)
      .where(inForce(userId))
      .orderBy(asc(instructions.id)),
  loadQuery: (tx, userId, changed) =>
    tx
      .select()
      .from(instructions)
      .where(
        and(
          inForce(userId),
          inArray(
            instructions.id,
            changed.map((v) => v.id),
          ),
        ),
      )
      .orderBy(asc(instructions.id)),
  map: (row: Instruction) => {
    const value = readStoredStandingInstruction(row.value, row.id);

    if (!value) throw new SerializationError(`instruction ${row.id} has no readable value`);

    return {
      id: row.id,
      userId: row.userId,
      phrasing: value.phrasing,
      saidAt: row.validFrom ?? row.createdAt,
      rowVersion: row.rowVersion,
    };
  },
});
