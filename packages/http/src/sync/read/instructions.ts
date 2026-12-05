import { readActiveInstructions, type ActiveInstruction } from "@alfred/assistant/knowledge";
import { sha256Canonical } from "@alfred/db/hash";
import { SYNC_MODEL } from "@alfred/sync";
import { syncEntity } from "./sync-entity";

/**
 * The version of one shown Instruction: a hash of what the page shows. The CVR compares versions
 * for equality only, so a change to the words, the date, or the mailbox puts the entry again.
 */
function versionOf(instruction: ActiveInstruction): number {
  const digest = sha256Canonical({
    words: instruction.words,
    since: instruction.since.toISOString(),
    mailbox: instruction.mailbox,
  });

  return Number.parseInt(digest.slice("sha256:".length, "sha256:".length + 12), 16);
}

/**
 * The Instructions in force, one entry for each, from the reader that triage and the briefing
 * share. The rows of one Instruction are one entry, so the version query returns whole entries.
 */
export const fetchInstructions = syncEntity(SYNC_MODEL.instruction, {
  versionQuery: async (tx, userId) =>
    (await readActiveInstructions(userId, tx)).map((instruction) => ({
      ...instruction,
      userId,
      rowVersion: versionOf(instruction),
    })),
  loadQuery: (_tx, _userId, changed) => Promise.resolve([...changed]),
  map: (entry) => entry,
});
