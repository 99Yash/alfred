# The core agent: one runner, its destination, and its voice

Status: settled, 2026-11-17. The decisions dated 2026-11-14 are owner direction from the grill on the core-agent handoff. The owner reviewed the page on 2026-11-17; the §9 items stay open until each settles.

Read first: [README principles](./README.md#2-the-principles), [memory.md §12](./memory.md#12-not-settled) (what waits on a push surface), [ADR-0099](../decisions/ADR-0099-a-question-is-an-approval-with-a-different-card.md) (`ask_user`), and the research page that this page settles: [core-agent-primitives-vs-junior-2026-11-14.md](../research/core-agent-primitives-vs-junior-2026-11-14.md).

---

## 1. The job

**One runner runs every agent loop of Alfred, and everything Alfred does is a workflow on one engine — the chat turn, the briefing composer, the background boss, and (as the shape allows) email tagging and action items. The surface the run serves, the interaction kind, and the destination it posts to are parameters.** Owner direction, 2026-11-14: **determinism at the core, non-determinism at the edges, as and when appropriate.** The magic is non-determinism done right, and it is facilitated by the deterministic spine — the dedup keys, the gather, the floors, the loop verdicts, the code-owned guarantees — because the spine is what gives the LLM-heavy parts the capabilities they need. The runner hosts each workflow's non-deterministic edge; the spine is code. This generalizes principle 4 from one judgment to the shape of the whole system.

**Scope, owner direction 2026-11-14.** One user, the web chat today. More surfaces — Slack, WhatsApp, a bot in someone else's product — are parked, not a work item. The theory below does not depend on them arriving.

**The worst errors**, in order:

1. A run posts to a place the user did not choose.
2. Alfred narrates its mechanism to the user.
3. Alfred speaks when nothing needs the user.
4. Two loops drift — the same job, done differently by each prompt.
5. The core and the edge swap places — code judges what needs the model, or the model owns what code must guarantee.

## 2. The runner

Three loops run today, and they already share one shape: a model loop over tools that ends in an explicit act.

- The chat turn (`packages/assistant/src/chat/chat-turn.ts`), streaming, `CHAT_SYSTEM_PROMPT_BASE`.
- The briefing composer (`packages/assistant/src/briefings/agent/agent.ts`), tools ending in `dump_briefing`, with a budget that fails rather than burns tokens past the end.
- The background boss (`packages/assistant/src/execution/workflows/user-authored-brief.ts`), `BOSS_SYSTEM_PROMPT_BASE`.

The charter of the chat turn names web parts ("side panel", "approval card") at `chat-turn.ts:159-175`. A runner with the surface as a parameter has one charter that names none of them. Owner decision, 2026-11-14: **one runner**, with the surface, the interaction kind (`live_chat` | `background`), and the budget as parameters.

Two parts join the runner when it is built:

- **Skills.** They are authored (`skills`, `skill_revisions`; `parseMentions` exists) and never loaded into a run. The runner loads them.
- **Code Mode (ADR-0124, #535).** The read path of the runner. Its type surface is the [evidence map](./evidence-map.md).

## 3. The destination

Owner decision, 2026-11-14: **the destination is fixed on the workflow revision at save, and a run cannot choose where it posts.** This matches the existing design — `workflow_revisions` are immutable and hold `allowed_tools` — and it bounds worst error 1. The chat turn's destination is its thread; the briefing's is the email and the briefings page; a workflow's is whatever the user chose when they saved it.

## 4. The push

Owner direction, 2026-11-14: **push is a function Alfred calls to mail the user about something, with a section in the UI as the record. "No biggie."** The mechanism exists: `notify()` sends email through Resend (`packages/assistant/src/delivery/notify.ts`), and the notification kinds `briefing` and `evening_recap` are already recorded in `packages/db/src/schema/notifications.ts`. What is missing is small:

- **Kinds for an ask and a result.** No notification kind carries a result today; a workflow result is visible only on the web History tab.
- **A UI section** as the durable record of what Alfred sent. The briefings page (`apps/web/src/routes/-briefings/`) is the precedent: it shows what Alfred told the user, and never how it worked.

What the push does **not** carry, owner decision 2026-11-14: journal remarks. They stay on briefs and the next chat, and the journal's "no net runs within minutes of an item" rule survives as a choice ([memory.md §12](./memory.md#12-not-settled)). The push carries what needs the user's side — an ask, a result, a confirmation — and nothing else.

**`ask_user` with no person present.** Settled for an action (owner, 2026-11-22, [ADR-0132](../decisions/ADR-0132-a-follow-up-is-a-proposal-that-carries-its-action.md)): a background run does not ask. It proposes the action with `system.propose_followup`, with its reason and its sources, and the run ends. The proposal is an approval row; the push, the briefing, and the next chat point to it. An open question with a free answer and no person present is still open (section 9).

## 5. The voice

Owner direction, 2026-11-14: **Alfred never narrates its internals. What it believes, doubts, or has done appears as a passing clause in a brief or a push; the one explicit form is a question, when something needs the user's side.** The owner's words: "most of the stuff should be kind of implicit and subliminal"; great writing says things without being too explicit; "feel free to take a look. we can take out later."

The rules, as direction and eval cases — not as code checks and not as a floor:

- **Default silence.** The journal's rule, generalized: Alfred speaks when something is pressing or strange, or when the user's side is needed.
- **The passing clause.** An acknowledgement or a doubt rides inside a sentence about the user's thing. It is never its own item, never a section. Practiced in prod: "Railway's production build is showing success now, *closing the failure flagged this morning*"; "Your TDS declaration is due today, *as noted last night*".
- **Transaction follow-through is content.** Owner direction, 2026-11-14, from the Myntra case: a refund in flight earns a passing clause in a briefing, even as a one-off — "the ₹3,839 refund from Myntra is on its way". Money the user waits for is pressing without being urgent. The lookout ends when the credit lands.
- **The explicit form is a question.** An ask, a confirmation, a "was that you?". A statement that the user said, and that the nightly pass supersedes, is told this way ([memory.md §4.2](./memory.md#42-guarantees-on-a-change)) — the tell stays, because it needs the user's side; the evidence trail and the revert live in the UI, not in the prose.
- **Certainty is expressed by wording, not by a label.** No confidence number in prose. A confirmed fact is a passing clause; an uncertain join is a question; the requested action carries the implied provenance — "if it wasn't you, secure the account" says both the doubt and the stakes. This is the impact-and-certainty rule of remarks ([memory.md §7](./memory.md#7-speak-remarks-and-the-ps)) generalized to every surface.
- **Never mechanism words.** The internal reason for a doubt is not explained. The briefing prompt already codifies this: "use at most one plain sentence such as 'I couldn't confirm whether that's still needed yet' … do not explain the internal reason, turn it into an ask, or imply progress", and bans internal vocabulary outright. One leak reached prod ("the activity record has no … events") and was fixed by patch (PR #1682) — per principles 1 and 2, the third patch in this area would be a fault, so the rule lives here, in theory, not as a fourth prompt line.
- **The aside: "by the way, I also found this"** (owner, 2026-12-07). A chat reply can end with one passing sentence about a less important item that Alfred found for the question. Example: "I also saw your chat from 2 Nov about the alfred deploy, if that is the one you mean." The words show that it is less important. A label ("less relevant"), a score, a heading, or a mechanism word ("search", "subtext") never shows it. Most replies have no aside, and one is the usual maximum. The aside keeps its ref on the reply, in the shown-item subset of [memory.md §4.1](./memory.md#41-what-a-statement-cites), so "yes, that one" in the next turn finds it. It is part of the answer to the user's request, so it is not a remark ([memory.md §7](./memory.md#7-speak-remarks-and-the-ps)) and it does not count toward the remark cap. The item comes from the subtext of the pack ([run-surface.md §7](./run-surface.md#7-the-pack-rerank-foreground-and-subtext)). An eval case checks that an aside helps and is not noise.
- **Uncertainty appears when it is live.** A passing clause that repeats every brief is boilerplate, and it makes the honest days indistinguishable from noise. The calendar-read clause appeared in every brief for days (2026-11-12 to 11-14). This is the first eval case of the voice.

The wording itself is the model's judgment, checked by eval cases ([memory.md §8](./memory.md#8-what-the-model-owns-and-what-code-owns) works this way). One code check already exists and stays: the terminal briefing writer rejects internal vocabulary — a guarantee, which is code's to own.

## 6. What the model owns, and what code owns

| Question | Owner |
| --- | --- |
| Whether to speak, and the words | Model |
| Which kind a push carries, within the destination the revision fixed | Model |
| The passing clause, the question, the implied provenance | Model (eval cases) |
| A run posts only to its destination, fixed at save | Code |
| An effect that outlives the turn or sends data out has the owner's authority ([ADR-0136](../decisions/ADR-0136-an-effect-past-the-turn-needs-the-owners-authority.md)) | Code |
| Internal vocabulary never reaches a surface | Code |
| A push is recorded once, with its kind | Code |
| The skills of a run are loaded before its first step | Code |

## 7. Theory state and code state

| Part | Theory | Code | The gap today |
| --- | --- | --- | --- |
| One runner with surface, interaction, budget as parameters | Settled (owner, 2026-11-14) | Not built | Three loops, two prompts, a charter that names web parts |
| Destination fixed on the revision | Settled (owner, 2026-11-14) | Not built | `workflow_revisions` hold tools, not a destination |
| Push kinds for asks and results, and the UI section | Settled (owner, 2026-11-14) | Partly | `notify()` and two kinds exist; no ask/result kind; no section |
| The voice | Settled as direction (owner, 2026-11-14) | Partly | Practiced in briefs by prompt; not carried by eval cases or the other loops |
| The aside in a chat reply | Settled (owner, 2026-12-07) | Not built | Chat replies keep no shown-item refs |
| Skills loaded in a run | Settled (part of the runner) | Not built | Authored, never loaded |
| Code Mode as the read path | Settled (ADR-0124) | Built (default on) | Chat only; the other loops use direct tool calls |
| A second surface (Slack, WhatsApp) | Parked (owner, 2026-11-14) | Not built | No work until the owner unparks it |

## 8. Order of work

Owner direction, 2026-11-14: **not now.** Lifted by the owner on 2026-12-02: workflows and the harness come first, and the runner is built with the harness ([harness.md §11](./harness.md#11-order-of-work)). The order follows the dependencies:

1. Code Mode (#535) — the read path and the evidence map's home. Built (ADR-0124, default on).
2. The runner, with the destination on the revision, on the harness of harness.md.
3. The push kinds and the UI section.
4. Budgets — needs research or trial and error before it settles (section 9).

## 9. Not settled

- **Budgets.** The shape is settled in [harness.md §3.6](./harness.md#36-the-run-record-and-the-budget) (owner review, 2026-12-02): a cost cap and the existing step caps (`turn-budgets.ts`), one wrap-up step at the cap, and a pause after three failed or capped runs in a row. The values are a trial, reviewed after two weeks of run records.
- **Silence as an act.** Does a run end with an explicit "no reply", as Junior's `noReply` does? It fits "the default verdict is silence" ([memory.md §7](./memory.md#7-speak-remarks-and-the-ps)), but a turn that just ends is what the user knows today. Open.
- **`ask_user` with no person present.** A yes or no on one action is settled: a proposal ([ADR-0132](../decisions/ADR-0132-a-follow-up-is-a-proposal-that-carries-its-action.md)). Open: a question with a free answer, for example a claim of the memory check job that has no clear action.
- **Thread binding for a second surface.** Parked with the surfaces. When a second surface arrives, the question returns: a column on `chat_threads` (`packages/db/src/schema/chat.ts` has none today) or a binding table.
