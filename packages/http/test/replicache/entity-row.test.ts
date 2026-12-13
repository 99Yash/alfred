/**
 * `toEntityRow` decides if one malformed row costs one row or the whole pull.
 * A narrowed predicate, a deleted `try`, or a plain `Error` instead of `SerializationError`
 * turns a skipped row into a failed pull, with every type check green.
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { z } from "zod";
import { SYNC_MODEL } from "@alfred/sync";

import { SerializationError, toEntityRow } from "../../src/sync/read/entity-row";
import type { EntityRow } from "../../src/sync/read/entity-row";

const ROW = { slug: "instruction" } as const;

const SERIALIZED = {
  id: "instr-1",
  userId: "u",
  words: "hi",
  since: "2026-08-29T00:00:00.000Z",
  mailbox: null,
  rowVersion: 3,
};

const ROW_MAKE: () => EntityRow<"instruction"> = () => ({
  id: "instr-1",
  storageKey: "instruction/instr-1",
  rowVersion: 3,
  serialized: SERIALIZED,
});

describe("toEntityRow recoverable-serialization skip", () => {
  test("a well-formed row becomes exactly one patch row", () => {
    assert.deepEqual(toEntityRow({ ...ROW, make: ROW_MAKE }), [
      { id: "instr-1", storageKey: "instruction/instr-1", rowVersion: 3, serialized: SERIALIZED },
    ]);
  });

  test("a ZodError skips the row instead of failing the pull", () => {
    const result = toEntityRow({
      ...ROW,
      make: () => ({
        id: "instr-1",
        storageKey: "instruction/instr-1",
        rowVersion: 3,
        serialized: SYNC_MODEL.instruction.schema.parse(z.object({ id: z.string() }).parse({})),
      }),
    });

    assert.deepEqual(result, []);
  });

  test("a SerializationError skips the row instead of failing the pull", () => {
    const result = toEntityRow({
      ...ROW,
      make: (): EntityRow<"instruction"> => {
        throw new SerializationError("instructions.since must not be null");
      },
    });

    assert.deepEqual(result, []);
  });

  test("any other error still fails the pull", () => {
    assert.throws(
      () =>
        toEntityRow({
          ...ROW,
          make: (): EntityRow<"instruction"> => {
            throw new TypeError("the connection dropped mid-serialize");
          },
        }),
      TypeError,
    );
  });
});
