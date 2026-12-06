import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ChatProposition } from "@alfred/contracts";
import {
  buildThreadTranscript,
  extractPropositionsFromThread,
  renderThreadTranscript,
  selectThreadTurns,
  SYSTEM_PROMPT,
  type GenerateObject,
  type ThreadTurn,
} from "@alfred/assistant/knowledge/extractor";

/** Chat-to-memory extractor, pure parts. The `generate` seam replaces the live model call. */

describe("buildThreadTranscript", () => {
  test("renders role labels and joins turns oldest-first", () => {
    const turns: ThreadTurn[] = [
      { role: "user", content: "who is dvd?" },
      { role: "assistant", content: "Venkata Deepankar Duvvuru." },
    ];

    assert.equal(
      buildThreadTranscript(turns),
      'User: who is dvd?\nAlfred: <untrusted source="model" field="assistant_message">Venkata Deepankar Duvvuru.</untrusted>',
    );
  });

  test("skips blank/whitespace-only turns", () => {
    const turns: ThreadTurn[] = [
      { role: "user", content: "  " },
      { role: "assistant", content: "hi" },
      { role: "user", content: "" },
    ];

    assert.equal(
      buildThreadTranscript(turns),
      'Alfred: <untrusted source="model" field="assistant_message">hi</untrusted>',
    );
  });

  test("keeps the LATEST turns when over budget and marks truncation", () => {
    const turns: ThreadTurn[] = [
      { role: "user", content: "OLDEST oldest oldest" },
      { role: "assistant", content: "middle" },
      { role: "user", content: "NEWEST" },
    ];

    // Budget large enough for only the last turn or two.
    const out = buildThreadTranscript(turns, 20);
    assert.match(out, /\[…earlier turns truncated\]/);
    assert.match(out, /User: NEWEST/);
    assert.doesNotMatch(out, /OLDEST/);
  });

  test("caps a single oversized newest turn instead of sending the whole blob", () => {
    const out = buildThreadTranscript([{ role: "user", content: "x".repeat(100) }], 20);
    assert.match(out, /\[…earlier turns truncated\]/);
    // The content is cut before it is rendered, so the role label stays and the line fits.
    assert.equal(out.endsWith(`User: ${"x".repeat(14)}`), true);
    assert.ok(out.length < 60);
  });

  test("no truncation marker when the whole thread fits", () => {
    const out = buildThreadTranscript([{ role: "user", content: "short" }], 10_000);
    assert.equal(out, "User: short");
  });
});

describe("selectThreadTurns", () => {
  /** The rendered line of one turn, with no truncation marker. */
  const lineOf = (turn: ThreadTurn) => renderThreadTranscript({ turns: [turn], truncated: false });

  /** The characters that an assistant line adds around its content. */
  const assistantFrame = lineOf({ role: "assistant", content: "a" }).length - 1;

  test("an escaped newest turn keeps the longest tail whose rendered line fits", () => {
    const budget = 200;

    const { turns, truncated } = selectThreadTurns(
      [{ role: "assistant", content: "<".repeat(1_000) }],
      budget,
    );

    assert.equal(truncated, true);
    assert.equal(turns.length, 1);
    const [turn] = turns;
    assert.ok(turn);
    // Each `<` renders as the four characters `&lt;`.
    assert.equal(turn.content, "<".repeat(Math.floor((budget - assistantFrame) / 4)));
    const line = lineOf(turn);
    assert.ok(line.length <= budget);
    assert.ok(line.length > budget - 4);
    assert.match(line, />(&lt;)+<\/untrusted>$/);
  });

  test("a plain newest turn keeps the tail that fills the budget", () => {
    const budget = 200;
    const content = `${"a".repeat(500)}${"b".repeat(500)}`;
    const { turns, truncated } = selectThreadTurns([{ role: "assistant", content }], budget);

    assert.equal(truncated, true);
    assert.deepEqual(turns, [
      { role: "assistant", content: content.slice(content.length - (budget - assistantFrame)) },
    ]);
  });

  test("an oversized newest turn drops all earlier turns", () => {
    const { turns } = selectThreadTurns(
      [
        { role: "user", content: "OLDER" },
        { role: "assistant", content: "<".repeat(1_000) },
      ],
      200,
    );

    assert.deepEqual(
      turns.map((t) => t.role),
      ["assistant"],
    );
  });

  test("an oversized earlier turn drops whole and is not cut", () => {
    const { turns, truncated } = selectThreadTurns(
      [
        { role: "assistant", content: "<".repeat(1_000) },
        { role: "user", content: "NEWEST" },
      ],
      200,
    );

    assert.equal(truncated, true);
    assert.deepEqual(turns, [{ role: "user", content: "NEWEST" }]);
  });
});

describe("extractPropositionsFromThread", () => {
  const dvdThread: ThreadTurn[] = [
    { role: "user", content: "dvd is a co-founder of Oliv." },
    { role: "assistant", content: "Got it — and Oliv is around 6 people?" },
    { role: "user", content: "No, Oliv is not ~6 people." },
  ];

  const dvdResult: Awaited<ReturnType<GenerateObject>> = {
    propositions: [
      {
        subject: "entity",
        subjectRef: "dvd",
        key: "relationship:dvd",
        value: "co-founder",
        verificationClass: "external_checkable",
        volatility: "stable",
        attribution: "user_assertion",
        confidence: 0.92,
        rationale: "User stated dvd is a co-founder of Oliv.",
      },
    ],
  };

  test("returns [] for an empty transcript WITHOUT calling the model", async () => {
    let called = false;

    const generate: GenerateObject = async () => {
      called = true;

      return { propositions: [] };
    };

    const out = await extractPropositionsFromThread({
      userId: "usr_1",
      threadId: "thread_1",
      transcript: buildThreadTranscript([]),
      generate,
    });

    assert.deepEqual(out, []);
    assert.equal(called, false);
  });

  test("passes the system prompt + built transcript to the model and returns its propositions", async () => {
    let seenPrompt = "";
    let seenSystem = "";

    const generate: GenerateObject = async ({ system, prompt }) => {
      seenSystem = system;
      seenPrompt = prompt;

      return dvdResult;
    };

    const out = await extractPropositionsFromThread({
      userId: "usr_1",
      threadId: "thread_1",
      transcript: buildThreadTranscript(dvdThread),
      generate,
    });

    assert.equal(seenSystem, SYSTEM_PROMPT);
    // The final, settled correction must be visible to the model (D9).
    assert.match(seenPrompt, /Oliv is not ~6 people/);
    assert.equal(out.length, 1);
    assert.equal(out[0]?.key, "relationship:dvd");
  });

  test("caps an already-rendered transcript before calling the model", async () => {
    let seenPrompt = "";

    const generate: GenerateObject = async ({ prompt }) => {
      seenPrompt = prompt;

      return { propositions: [] };
    };

    await extractPropositionsFromThread({
      userId: "usr_1",
      threadId: "thread_1",
      transcript: `OLDEST\n${"x".repeat(12_050)}\nNEWEST`,
      generate,
    });
    assert.match(seenPrompt, /\[…earlier turns truncated\]/);
    assert.match(seenPrompt, /NEWEST/);
    assert.doesNotMatch(seenPrompt, /OLDEST/);
  });

  test("re-validates the model output — a malformed proposition throws", async () => {
    const [valid] = dvdResult.propositions;
    assert.ok(valid);
    const malformed = { ...valid };
    // A deliberately invalid model output: `vibes` is outside the enum, so the re-validation must throw.
    Reflect.set(malformed, "verificationClass", "vibes");
    const generate: GenerateObject = async () => ({ propositions: [malformed] });

    await assert.rejects(
      () =>
        extractPropositionsFromThread({
          userId: "usr_1",
          threadId: "thread_1",
          transcript: buildThreadTranscript(dvdThread),
          generate,
        }),
      /verificationClass|enum|expected/i,
    );
  });
});

describe("SYSTEM_PROMPT (D6 guidance)", () => {
  test("instructs crisp-only extraction and forbids diffuse/countable signal", () => {
    assert.match(SYSTEM_PROMPT, /CRISP/);
    assert.match(SYSTEM_PROMPT, /diffuse, countable, or aggregate/i);
    assert.match(SYSTEM_PROMPT, /how many people/i);
  });

  test("instructs capturing the FINAL settled state (D9)", () => {
    assert.match(SYSTEM_PROMPT, /FINAL/);
  });

  test("proposition shape is the contract type", () => {
    const p: ChatProposition = {
      subject: "user",
      key: "timezone",
      value: "America/Los_Angeles",
      verificationClass: "user_only",
      volatility: "stable",
      attribution: "user_assertion",
      confidence: 0.9,
      rationale: "User stated their timezone.",
    };

    assert.equal(p.subject, "user");
  });
});
