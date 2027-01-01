import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { newStatementId } from "@alfred/contracts";
import type { ReadonlyJSONValue, WriteTransaction } from "replicache";

import {
  clientMutators,
  pinFit,
  SYNC_MODEL,
  type SyncedNote,
  type SyncedNoteStatement,
} from "../src/index";

const NOTE_ID = "note_1";

const statement = (fields: Partial<SyncedNoteStatement>): SyncedNoteStatement => ({
  id: newStatementId(),
  text: "Runs in the morning.",
  mark: "user_said",
  pinned: false,
  size: 100,
  trueFrom: null,
  trueUntil: null,
  ...fields,
});

/** A local store with one user Note. */
async function noteStore(pinRoom: number, statements: SyncedNoteStatement[]) {
  const rows = new Map<string, ReadonlyJSONValue>();

  const tx: Pick<WriteTransaction, "get" | "set" | "del"> = {
    get: async (key: string) => rows.get(key),
    set: async (key, value) => void rows.set(key, value),
    del: async (key) => rows.delete(key),
  };

  await SYNC_MODEL.note.put(tx, {
    id: NOTE_ID,
    userId: "user_1",
    subject: "user",
    title: "You",
    pinRoom,
    statements,
    rowVersion: 1,
  });

  return {
    tx,
    note: () => SYNC_MODEL.note.get(tx, { id: NOTE_ID }),
    held: async (): Promise<SyncedNote> => {
      const note = await SYNC_MODEL.note.get(tx, { id: NOTE_ID });
      assert.ok(note);

      return note;
    },
  };
}

describe("a pin", () => {
  test("fits up to the room, and takes its size", async () => {
    const one = statement({ size: 300 });
    const { tx, held } = await noteStore(300, [one]);

    assert.equal(pinFit(await held(), one), "fits");
    assert.equal(pinFit(await held(), { size: 301 }), "no_room");

    await clientMutators.noteStatementSetPinned(tx, {
      noteId: NOTE_ID,
      statementId: one.id,
      pinned: true,
    });
    assert.equal((await held()).pinRoom, 0);
  });

  test("waits while the size of the statement or of a pin is not known", async () => {
    const pinned = statement({ pinned: true, size: 300 });
    const other = statement({ text: "Lives near the lake.", size: 50 });
    const { tx, held } = await noteStore(1_000, [pinned, other]);
    const editedId = newStatementId();

    await clientMutators.noteStatementEdit(tx, {
      noteId: NOTE_ID,
      statementId: pinned.id,
      newStatementId: editedId,
      text: "Runs in the evening.",
    });

    const edited = await held();
    assert.deepEqual(
      edited.statements.map(({ id, pinned: isPinned, size }) => ({ id, pinned: isPinned, size })),
      [
        { id: editedId, pinned: true, size: null },
        { id: other.id, pinned: false, size: 50 },
      ],
    );
    assert.equal(pinFit(edited, other), "not_measured");

    // With the unmeasured pin gone, the room is known again. The edited words stay unmeasured.
    await clientMutators.noteStatementSetPinned(tx, {
      noteId: NOTE_ID,
      statementId: editedId,
      pinned: false,
    });
    const unpinned = await held();
    assert.equal(unpinned.pinRoom, 1_300);
    assert.equal(pinFit(unpinned, other), "fits");
    assert.equal(pinFit(unpinned, { size: null }), "not_measured");
  });
});

describe("forget and not true", () => {
  for (const act of ["noteStatementForget", "noteStatementReject"] as const) {
    test(`${act} ends each statement with the same words, and frees their pins`, async () => {
      const one = statement({ text: "Likes tea." });
      const same = statement({ text: " LIKES ｔｅａ. ", pinned: true, size: 200 });
      const other = statement({ text: "Likes coffee." });
      const { tx, note, held } = await noteStore(500, [one, same, other]);

      await clientMutators[act](tx, { noteId: NOTE_ID, statementId: one.id });
      assert.deepEqual(
        (await held()).statements.map(({ id }) => id),
        [other.id],
      );
      assert.equal((await held()).pinRoom, 700);

      await clientMutators[act](tx, { noteId: NOTE_ID, statementId: other.id });
      assert.equal(await note(), null);
    });
  }
});
