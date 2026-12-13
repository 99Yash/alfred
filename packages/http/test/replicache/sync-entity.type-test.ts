import { fetchFacts } from "../../src/sync/read/facts";
import { fetchInstructions } from "../../src/sync/read/instructions";
import type { EntityFetcher } from "../../src/sync/read/entity-row";
import { syncEntity } from "../../src/sync/read/sync-entity";
import { SYNC_MODEL } from "@alfred/sync";

export const instructionFetcher: EntityFetcher<"instruction"> = fetchInstructions;

// @ts-expect-error — a `fact` reader cannot occupy the `instruction` registry slot
export const wrongFetcher: EntityFetcher<"instruction"> = fetchFacts;

export const incompleteInstructionFetcher = syncEntity(SYNC_MODEL.instruction, {
  versionQuery: async () => [{ id: "instr_1", rowVersion: 1 }],
  loadQuery: async () => [
    { id: "instr_1", userId: "user_1", words: "hi", mailbox: null, rowVersion: 1 },
  ],
  // @ts-expect-error — the `instruction` projection must include since before Date serialization
  map: (row) => row,
});

export const runtimeValidatedInstructionFetcher = syncEntity(SYNC_MODEL.instruction, {
  versionQuery: async () => [{ id: "instr_1", rowVersion: 1 }],
  loadQuery: async () => [
    {
      id: "instr_1",
      userId: "user_1",
      words: 42,
      since: new Date("2026-08-29T00:00:00.000Z"),
      mailbox: null,
      rowVersion: 1,
    },
  ],
  // Every schema key is present. The final selected-schema parse owns value validation.
  map: (row) => row,
});
