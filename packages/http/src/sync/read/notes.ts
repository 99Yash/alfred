import { readPageNotes } from "@alfred/assistant/knowledge";
import { SYNC_MODEL, type SyncedNote } from "@alfred/sync";
import { contentVersion } from "./entity-row";
import { syncEntity } from "./sync-entity";

/**
 * The current Notes with the statements that hold now. The version query returns whole entries. The
 * version of the stored Note is not sufficient for `rowVersion`, because a statement can reach its
 * end with no new version.
 */
export const fetchNotes = syncEntity(SYNC_MODEL.note, {
  versionQuery: async (tx, userId) =>
    (await readPageNotes(tx, userId)).map(
      (note): SyncedNote => ({ ...note, userId, rowVersion: contentVersion({ ...note }) }),
    ),
  loadQuery: (_tx, _userId, changed) => Promise.resolve([...changed]),
  map: (entry) => entry,
});
