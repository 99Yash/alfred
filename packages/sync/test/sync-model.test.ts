import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ReadTransaction, ReadonlyJSONValue, WriteTransaction } from "replicache";

import { IDB_KEY_NAMES, SYNC_MODEL, type SyncedInstruction } from "../src/index";
import type { SyncStringKey } from "../src/sync-model";

const instruction: SyncedInstruction = {
  id: "instr_1",
  userId: "user_1",
  words: "Remember this",
  since: "2026-08-29T00:00:00.000Z",
  mailbox: null,
  rowVersion: 2,
};

function scanTransaction(
  values: readonly ReadonlyJSONValue[],
  prefixes: string[],
): Pick<ReadTransaction, "scan"> {
  return {
    // SAFETY: the model calls only the unindexed scan and values().toArray(), which this fake implements.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a fake scan; the model calls only the unindexed overload
    scan: ((options?: { prefix?: string }) => {
      prefixes.push(options?.prefix ?? "");

      return {
        values: () => ({
          toArray: async () => [...values],
        }),
      };
    }) as Pick<ReadTransaction, "scan">["scan"],
  };
}

function assertModelOperationTypes(
  readTx: Pick<ReadTransaction, "get">,
  writeTx: Pick<WriteTransaction, "set">,
): void {
  const result: Promise<typeof instruction | null> = SYNC_MODEL.instruction.get(readTx, {
    id: "instr_1",
  });

  void result;
  // @ts-expect-error the model owns its schema; callers cannot provide another one
  void SYNC_MODEL.instruction.get(readTx, { id: "instr_1" }, SYNC_MODEL.fact.schema);

  const wrongModelValue = {
    id: "todo_1",
    userId: "user_1",
    name: "Wrong model",
    status: "open",
    createdBy: "user",
    executor: "user",
    kind: "task",
    rowVersion: 1,
    createdAt: "2026-08-29T00:00:00.000Z",
    updatedAt: "2026-08-29T00:00:00.000Z",
  };

  // @ts-expect-error an instruction model cannot write a todo
  void SYNC_MODEL.instruction.put(writeTx, wrongModelValue);
  // @ts-expect-error workflow identity is its slug, not an arbitrary entity id
  void SYNC_MODEL.workflow.storageKeyForId({ id: "todo_1" });
  // @ts-expect-error a full briefing identity includes both ordered fields
  void SYNC_MODEL.briefing.storageKeyForId({ briefingDate: "2026-08-29" });
  // @ts-expect-error a briefing scan prefix must start with briefingDate
  void SYNC_MODEL.briefing.scanPrefix(scanTransaction([], []), { slot: "morning" });
  // @ts-expect-error scan prefixes are private implementation details
  void SYNC_MODEL.instruction.prefix;

  // @ts-expect-error rowVersion is not a string-valued identity field
  const nonStringKey: SyncStringKey<typeof SYNC_MODEL.instruction.schema> = "rowVersion";
  // @ts-expect-error missing is not a schema field
  const missingKey: SyncStringKey<typeof SYNC_MODEL.instruction.schema> = "missing";
  void nonStringKey;
  void missingKey;

  const mismatchedRegistry = {
    instruction: SYNC_MODEL.fact,
  };

  // @ts-expect-error an entry's slug must match its registry key
  void (mismatchedRegistry satisfies {
    [K in keyof typeof mismatchedRegistry]: { slug: K };
  });
}

void assertModelOperationTypes;

describe("SYNC_MODEL storage keys", () => {
  test("every public key operation returns the entity prefix", () => {
    const storageKey: `instruction/${string}` = SYNC_MODEL.instruction.storageKeyForId({
      id: instruction.id,
    });

    assert.equal(storageKey, "instruction/instr_1");
    assert.equal(SYNC_MODEL.instruction.storageKeyForCVRId(instruction.id), "instruction/instr_1");
    assert.equal(SYNC_MODEL.instruction.storageKeyFor(instruction), "instruction/instr_1");
  });

  test("keeps non-id identity rules inside the model", () => {
    const preference = {
      key: "tone",
      userId: "user_1",
      value: "brief" as const,
      source: { kind: "user" as const },
      rowVersion: 1,
    };

    assert.equal(SYNC_MODEL.pref.storageKeyFor(preference), "pref/tone");
    assert.equal(SYNC_MODEL.pref.storageKeyForId({ key: "tone" }), "pref/tone");
    assert.equal(
      SYNC_MODEL.briefing.storageKeyForId({
        briefingDate: "2026-08-29",
        slot: "morning",
      }),
      "briefing/2026-08-29/morning",
    );
  });

  test("derives every model slug from its registry key", () => {
    for (const slug of IDB_KEY_NAMES) {
      assert.equal(SYNC_MODEL[slug].slug, slug);
    }
  });

  test("keeps every persisted model key byte-compatible", () => {
    // ADR-0061: these key bytes are the existing Replicache store and CVR protocol contract.
    assert.deepEqual(IDB_KEY_NAMES, [
      "fact",
      "briefing",
      "pref",
      "skill",
      "skillrev",
      "skillrun",
      "actionstaging",
      "actionpolicy",
      "workflow",
      "todo",
      "chatthread",
      "chatmsg",
      "chatatt",
      "artifact",
      "triagetag",
      "instruction",
      "note",
    ]);
    assert.equal(SYNC_MODEL.fact.storageKeyForId({ id: "f1" }), "fact/f1");
    assert.equal(
      SYNC_MODEL.briefing.storageKeyForId({
        briefingDate: "2026-08-29",
        slot: "morning",
      }),
      "briefing/2026-08-29/morning",
    );
    assert.equal(SYNC_MODEL.pref.storageKeyForId({ key: "tone" }), "pref/tone");
    assert.equal(SYNC_MODEL.skill.storageKeyForId({ id: "s1" }), "skill/s1");
    assert.equal(SYNC_MODEL.skillrev.storageKeyForId({ id: "sr1" }), "skillrev/sr1");
    assert.equal(SYNC_MODEL.skillrun.storageKeyForId({ id: "run1" }), "skillrun/run1");
    assert.equal(
      SYNC_MODEL.actionstaging.storageKeyForId({ id: "stage1" }),
      "actionstaging/stage1",
    );
    assert.equal(SYNC_MODEL.actionpolicy.storageKeyForId({ userId: "u1" }), "actionpolicy/u1");
    assert.equal(SYNC_MODEL.workflow.storageKeyForId({ slug: "daily" }), "workflow/daily");
    assert.equal(SYNC_MODEL.todo.storageKeyForId({ id: "t1" }), "todo/t1");
    assert.equal(SYNC_MODEL.chatthread.storageKeyForId({ id: "ct1" }), "chatthread/ct1");
    assert.equal(SYNC_MODEL.chatmsg.storageKeyForId({ id: "cm1" }), "chatmsg/cm1");
    assert.equal(SYNC_MODEL.chatatt.storageKeyForId({ id: "ca1" }), "chatatt/ca1");
    assert.equal(SYNC_MODEL.artifact.storageKeyForId({ id: "a1" }), "artifact/a1");
    assert.equal(
      SYNC_MODEL.triagetag.storageKeyForId({ threadId: "thread1" }),
      "triagetag/thread1",
    );
    assert.equal(SYNC_MODEL.instruction.storageKeyForId({ id: "i1" }), "instruction/i1");
    assert.equal(SYNC_MODEL.note.storageKeyForId({ id: "n1" }), "note/n1");
  });
});

describe("SYNC_MODEL client operations", () => {
  test("scans the bound prefix and drops malformed rows", async () => {
    const prefixes: string[] = [];

    const tx = scanTransaction(
      [instruction, { ...instruction, id: 42 }, { ...instruction, id: "instr_2" }],
      prefixes,
    );

    assert.deepEqual(await SYNC_MODEL.instruction.scan(tx), [
      instruction,
      { ...instruction, id: "instr_2" },
    ]);
    assert.deepEqual(prefixes, ["instruction/"]);
  });

  test("forms a bounded scan prefix from the model identity", async () => {
    const prefixes: string[] = [];
    const tx = scanTransaction([], prefixes);

    await SYNC_MODEL.briefing.scanPrefix(tx, { briefingDate: "2026-08-29" });

    assert.deepEqual(prefixes, ["briefing/2026-08-29/"]);
  });

  test("gets valid rows and maps absent or malformed rows to null", async () => {
    const keys: string[] = [];

    const values: Array<ReadonlyJSONValue | undefined> = [
      instruction,
      undefined,
      { ...instruction, id: 42 },
    ];

    const tx: Pick<ReadTransaction, "get"> = {
      get: async (key: string) => {
        keys.push(key);

        return values.shift();
      },
    };

    assert.deepEqual(await SYNC_MODEL.instruction.get(tx, { id: "instr_1" }), instruction);
    assert.equal(await SYNC_MODEL.instruction.get(tx, { id: "missing" }), null);
    assert.equal(await SYNC_MODEL.instruction.get(tx, { id: "malformed" }), null);
    assert.deepEqual(keys, ["instruction/instr_1", "instruction/missing", "instruction/malformed"]);
  });

  test("parses and normalizes before deriving the write key", async () => {
    const writes: Array<readonly [string, ReadonlyJSONValue]> = [];

    const tx: Pick<WriteTransaction, "set"> = {
      set: async (key, value) => {
        writes.push([key, value]);
      },
    };

    const input = { ...instruction, ignored: "schema strips this" };

    await SYNC_MODEL.instruction.put(tx, input);

    assert.deepEqual(writes, [["instruction/instr_1", instruction]]);
  });

  test("refuses an invalid write before set", async () => {
    let setCalls = 0;

    const tx: Pick<WriteTransaction, "set"> = {
      set: async () => {
        setCalls += 1;
      },
    };

    await assert.rejects(
      // @ts-expect-error exercise the runtime guard for an external invalid value
      SYNC_MODEL.instruction.put(tx, { ...instruction, rowVersion: "invalid" }),
    );
    assert.equal(setCalls, 0);
  });

  test("derives the delete key and hides the substrate result", async () => {
    const keys: string[] = [];

    const tx: Pick<WriteTransaction, "del"> = {
      del: async (key) => {
        keys.push(key);

        return true;
      },
    };

    assert.equal(await SYNC_MODEL.instruction.del(tx, { id: "instr_1" }), undefined);
    assert.deepEqual(keys, ["instruction/instr_1"]);
  });
});

describe("SYNC_MODEL pull parsing", () => {
  test("derives CVR identity and version from the parsed value", () => {
    const parsed = SYNC_MODEL.instruction.parsePullValue({
      id: "instr_1",
      userId: "user_1",
      words: "Remember this",
      since: "2026-08-29T00:00:00.000Z",
      mailbox: null,
      rowVersion: 7,
    });

    assert.equal(parsed.id, "instr_1");
    assert.equal(parsed.storageKey, "instruction/instr_1");
    assert.equal(parsed.rowVersion, 7);
  });

  test("keeps the persisted wire schema strict", () => {
    assert.throws(() =>
      SYNC_MODEL.instruction.parsePullValue({
        id: "instr_1",
        userId: "user_1",
        words: "Remember this",
        since: new Date("2026-08-29T00:00:00.000Z"),
        mailbox: null,
        rowVersion: 7,
      }),
    );
  });
});
