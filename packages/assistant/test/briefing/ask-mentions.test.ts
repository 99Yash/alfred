import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { parseIanaTimezone, type BriefingAskMentionReason } from "@alfred/contracts";

import {
  checkAskMentions,
  reminderIsDue,
  type AskCheckInput,
  type KnownAsk,
} from "@alfred/assistant/briefings/ask-mentions";
import { addDays, parseLocalDateKey } from "@alfred/assistant/time";

type ProposedAsk = AskCheckInput["proposal"]["asks"][number];

/** The four cases in which a briefing may name an ask (ADR-0139 decision 10). */

const ZONE = parseIanaTimezone("Asia/Kolkata");

const DAY = parseLocalDateKey("2027-03-10");

/** 07:00 in the zone, `offset` days from `DAY`. */
const at = (offset: number) => new Date(`${addDays(DAY, offset)}T01:30:00.000Z`);

const day = (offset: number) => addDays(DAY, offset);

function known(
  mentions: readonly (readonly [BriefingAskMentionReason, number])[],
  extra: Partial<KnownAsk> = {},
): KnownAsk {
  return {
    id: "bask_known",
    summary: "Renew the library card",
    evidence: ["doc_notice"],
    deadline: null,
    ended: false,
    threadIds: ["thread_notice"],
    ...extra,
    mentions: mentions.map(([reason, offset]) => ({ reason, at: at(offset) })),
  };
}

const deadline = (offset: number) => ({
  deadline: { date: day(offset), quote: "by that day", documentId: "doc_notice" },
});

const due = (ask: KnownAsk, offset: number) => reminderIsDue(ask, day(offset), ZONE);

function proposed(extra: Partial<ProposedAsk> = {}): ProposedAsk {
  return {
    askId: "bask_known",
    summary: "Renew the library card",
    anchor: "renew the library card",
    evidence: [],
    deadline: null,
    ended: false,
    distinctFrom: [],
    inSubject: false,
    ...extra,
  };
}

function check(asks: ProposedAsk[], extra: Partial<AskCheckInput> = {}, reminderDue = false) {
  return checkAskMentions({
    standings: [{ ask: known([["new", 0]]), reminderDue }],
    proposal: { asks, notes: [], letGo: [] },
    bodyMarkdown: "Please renew the library card.",
    received: new Set(["doc_notice", "doc_fresh"]),
    threadOf: new Map([["doc_fresh", "thread_fresh"]]),
    linkedThreadIds: [],
    newId: () => "bask_new",
    ...extra,
  });
}

const reasons = (result: ReturnType<typeof check>) => result.record.mentions.map((m) => m.reason);

describe("the reminder with no stated deadline", () => {
  test("comes one time, 3 days after the last news", () => {
    const ask = known([["new", 0]]);

    assert.deepEqual(
      [0, 1, 2, 3, 4].map((offset) => due(ask, offset)),
      [false, false, false, true, true],
    );
    assert.equal(
      due(
        known([
          ["new", 0],
          ["changed", 2],
        ]),
        3,
      ),
      false,
    );
    assert.equal(
      due(
        known([
          ["new", 0],
          ["reminder", 3],
        ]),
        9,
      ),
      false,
    );
  });

  test("does not come for a carried ask or an ended one", () => {
    assert.equal(due(known([["carried", 0]]), 5), false);
    assert.equal(due(known([["new", 0]], { ended: true }), 3), false);
  });
});

describe("the reminder of a stated deadline", () => {
  test("comes one time, in the 2 days before it", () => {
    const ask = known([["new", 0]], deadline(8));

    assert.deepEqual(
      [3, 5, 6, 8, 9].map((offset) => due(ask, offset)),
      [false, false, true, true, false],
    );
    assert.equal(
      due(
        known(
          [
            ["new", 0],
            ["reminder", 6],
          ],
          deadline(8),
        ),
        7,
      ),
      false,
    );
  });

  test("is the first mention when that is in the last 2 days, and a carried ask keeps it", () => {
    assert.equal(due(known([["new", 7]], deadline(8)), 8), false);
    assert.equal(due(known([["carried", 7]], deadline(8)), 8), true);
  });
});

describe("the asks that the composer proposes", () => {
  test("a new ask and a changed ask stay", () => {
    assert.deepEqual(reasons(check([proposed({ askId: null, evidence: ["doc_fresh"] })])), ["new"]);
    assert.deepEqual(reasons(check([proposed({ evidence: ["doc_notice", "doc_fresh"] })])), [
      "changed",
    ]);
  });

  test("an old ask with no new evidence goes, also under a new id or by its mail link", () => {
    for (const ask of [
      proposed({ inSubject: true }),
      proposed({ evidence: ["doc_notice"], inSubject: true }),
      proposed({ evidence: ["doc_not_read"], inSubject: true }),
      proposed({ askId: null, evidence: ["doc_notice"], inSubject: true }),
    ]) {
      const result = check([ask], { linkedThreadIds: ["thread_notice"] });

      assert.deepEqual(result.record.mentions, []);
      assert.equal(result.subjectBarred, true);
      assert.deepEqual([...result.barredThreadIds], ["thread_notice"]);
    }
  });

  test("a due ask needs an answer: a reminder, or a decision to let it go", () => {
    const silent = check([], {}, true);

    assert.equal(silent.problems.length, 1);

    const letGo = check([], { proposal: { asks: [], notes: [], letGo: ["bask_known"] } }, true);

    assert.deepEqual(letGo.problems, []);
    assert.deepEqual(letGo.record.letGo, ["bask_known"]);
  });

  test("a due reminder stays, but never as the subject", () => {
    const body = check([proposed()], { linkedThreadIds: ["thread_notice"] }, true);

    assert.deepEqual(reasons(body), ["reminder"]);
    assert.deepEqual(body.problems, []);

    const subject = check([proposed({ inSubject: true })], {}, true);

    assert.equal(subject.subjectBarred, true);
    assert.equal(subject.problems.length, 1);
  });
});
