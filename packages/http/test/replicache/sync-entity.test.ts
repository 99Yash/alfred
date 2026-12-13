import { logger } from "@alfred/logging";
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type { DbTransaction } from "@alfred/db";
import { SYNC_MODEL } from "@alfred/sync";

import { syncEntity } from "../../src/sync/read/sync-entity";
import { asTestDouble } from "../support/test-double";

// The test queries ignore their transaction; this inert adapter reaches only the reader seam.
const UNUSED_TX = asTestDouble<DbTransaction>({});

describe("syncEntity", () => {
  test("serializes Dates, strips server fields, and derives CVR fields", async () => {
    const fetchInstructions = syncEntity(SYNC_MODEL.instruction, {
      versionQuery: async () => [{ id: "instr_1", rowVersion: 4 }],
      loadQuery: async () => [
        {
          id: "instr_1",
          userId: "user_1",
          words: "Remember this",
          since: new Date("2026-08-29T00:00:00.000Z"),
          mailbox: null,
          rowVersion: 4,
          serverOnly: "not synced",
        },
      ],
      map: (row) => row,
    });

    const { rows } = await fetchInstructions(UNUSED_TX, "user_1", {});

    assert.deepEqual(rows, [
      {
        id: "instr_1",
        storageKey: "instruction/instr_1",
        rowVersion: 4,
        serialized: {
          id: "instr_1",
          userId: "user_1",
          words: "Remember this",
          since: "2026-08-29T00:00:00.000Z",
          mailbox: null,
          rowVersion: 4,
        },
      },
    ]);
  });

  test("logs a bounded diagnostic and isolates a runtime-invalid projection", async (t) => {
    const warnings: string[] = [];
    t.mock.method(logger, "warn", (message: unknown) => {
      warnings.push(String(message));
    });

    const mapped = {
      id: "instr_1",
      userId: "user_1",
      words: 42,
      since: new Date("2026-08-29T00:00:00.000Z"),
      mailbox: null,
      rowVersion: 4,
      diagnosticPadding: `included-before-the-boundary-${"x".repeat(220)}excluded-after-boundary`,
    };

    const fetchInstructions = syncEntity(SYNC_MODEL.instruction, {
      versionQuery: async () => [{ id: "instr_1", rowVersion: 4 }],
      loadQuery: async () => [mapped],
      map: (row) => row,
    });

    const { rows } = await fetchInstructions(UNUSED_TX, "user_1", {});

    assert.deepEqual(rows, []);
    const preview = JSON.stringify(mapped).slice(0, 200);
    assert.equal(
      warnings[0],
      `[replicache] invalid instruction row at words; mapped value: ${preview}`,
    );
    assert.equal(preview.length, 200);
    assert.ok(!warnings[0].includes("excluded-after-boundary"));
  });

  test("an unserializable diagnostic preview cannot fail the pull", async (t) => {
    const warnings: string[] = [];
    t.mock.method(logger, "warn", (message: unknown) => {
      warnings.push(String(message));
    });

    const fetchInstructions = syncEntity(SYNC_MODEL.instruction, {
      versionQuery: async () => [{ id: "instr_1", rowVersion: 4 }],
      loadQuery: async () => [
        {
          id: "instr_1",
          userId: "user_1",
          words: 42,
          since: new Date("2026-08-29T00:00:00.000Z"),
          mailbox: null,
          rowVersion: 4,
          diagnosticOnly: 1n,
        },
      ],
      map: (row) => row,
    });

    const { rows } = await fetchInstructions(UNUSED_TX, "user_1", {});

    assert.deepEqual(rows, []);
    assert.equal(
      warnings[0],
      "[replicache] invalid instruction row at words; mapped value: <unserializable mapped value>",
    );
  });
});
