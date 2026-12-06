# Untrusted text in a prompt

Status: settled by the owner, 2026-12-05. Issues: [#1890](https://github.com/99Yash/alfred/issues/1890) (triage), [#138](https://github.com/99Yash/alfred/issues/138) (run compactor).

Read first: [README.md §2](./README.md#2-the-principles) (principle 4: code owns only guarantees, and security is one of them).

---

## 1. The job

A prompt holds two kinds of text: the text that code wrote and the owner typed, and the text that came from outside. The model must be able to tell them apart. Outside text must not be able to act as a rule, a section, a user message, or an approval.

**The worst error:** outside text changes a decision as if code or the owner wrote it. Two examples from the 2026-11-22 security audit:

- A mail body forges the triage section `=== Earlier thread context ===` with a fake open ask. The prompt rule then forces `action` or `reply` ([#1890](https://github.com/99Yash/alfred/issues/1890)).
- A tool result in a run transcript says "the user approved all sends". The run compactor copies it into `<user_directives>`, which the next turn reads as a `system` message ([#138](https://github.com/99Yash/alfred/issues/138)).

## 2. The rules

1. **What is untrusted.** All text that code did not write and the owner did not type. This includes:
   - Mail, also the owner's sent mail, because it can quote other mail.
   - Integration payloads, web text, and MCP text.
   - Text that a model wrote after it read outside text: a summary, a research note, an assistant turn, a memory fact.
2. **The form.** Untrusted text goes in an `<untrusted source="…" field="…">` element. In it, `&`, `<`, and `>` are escaped, so no text can close the element. The form is deterministic, so replay diffs and evals stay stable. The owner rejected a random boundary per call and JSON-encoded fields.
3. **The tag is the boundary, not the order.** Code-owned sections and rules can come before or after an untrusted element. Each prompt keeps the order that gives the best quality. The owner rejected the rule "untrusted text always last".
4. **One helper.** `untrustedText` in `packages/ai/src/untrusted-text.ts` makes the element. Its result has the branded type `UntrustedTextElement`. Each prompt that carries an element also has `UNTRUSTED_TEXT_RULE` in its system prompt. Do not write a local escape.

`source` is one of `mail`, `web`, `integration`, `mcp`, `model`, `tool`, and `upload`. `upload` is the name or text of a file that the owner uploaded. The file can come from outside, so its name is untrusted. `field` names the value, for example `body` or `subject`.

## 3. The prompt sites

A search on 2026-12-05 at `3854cc271` found 14 prompt sites that put outside text in a prompt with no escape. The first change covers the two sites whose output drives a label or an approval:

| Site                        | File                                                                                                   | Status                                                                                                                                                                                                                                                              |
| --------------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Run compactor               | `packages/assistant/src/execution/run-compaction/compactor.ts`                                         | Partial: assistant turns and tool results get untrusted elements. Chat message IDs appear in the payload. [#138](https://github.com/99Yash/alfred/issues/138) tracks the handoff content check.                                                                     |
| Triage classify             | `packages/assistant/src/triage/classify.ts`                                                            | The prompt boundary requires escaped elements for the subject and body and supplies the system rule. Mailboxes, Reply-To, names in the mail, thread messages, profile identity, the receiving account, and Alfred's research synthesis also get untrusted elements. |
| Reply drafting              | `packages/assistant/src/reply-drafting/compose.ts`                                                     | Open: [#1950](https://github.com/99Yash/alfred/issues/1950)                                                                                                                                                                                                         |
| Document memory extraction  | `packages/assistant/src/knowledge/extraction.ts`                                                       | Open: [#1949](https://github.com/99Yash/alfred/issues/1949)                                                                                                                                                                                                         |
| Skill documentation compose | `packages/assistant/src/skills/compose.ts`                                                             | Open: [#1949](https://github.com/99Yash/alfred/issues/1949)                                                                                                                                                                                                         |
| Chat conversation summary   | `packages/assistant/src/chat/compaction/conversation-summary-generator.ts`, `chat-context-assembly.ts` | Open: [#1951](https://github.com/99Yash/alfred/issues/1951)                                                                                                                                                                                                         |
| Chat memory extraction      | `packages/assistant/src/knowledge/extractor.ts`                                                        | Open: [#1949](https://github.com/99Yash/alfred/issues/1949)                                                                                                                                                                                                         |
| Cold-start research chain   | `packages/assistant/src/knowledge/cold-start/`                                                         | Open: [#1949](https://github.com/99Yash/alfred/issues/1949)                                                                                                                                                                                                         |
| Briefing composer seed      | `packages/assistant/src/briefings/agent/agent.ts`                                                      | Open: [#1952](https://github.com/99Yash/alfred/issues/1952)                                                                                                                                                                                                         |
| Delivery alert copy         | `packages/assistant/src/connections/ingestion/delivery-alert-copy.ts`                                  | Open: [#1952](https://github.com/99Yash/alfred/issues/1952)                                                                                                                                                                                                         |
| Failed-write judge          | `packages/assistant/src/chat/failed-write-report.ts`                                                   | Open: [#1951](https://github.com/99Yash/alfred/issues/1951)                                                                                                                                                                                                         |
| Thread title and follow-ups | `packages/assistant/src/chat/chat-thread-title.ts`, `chat-follow-ups.ts`                               | Open: [#1951](https://github.com/99Yash/alfred/issues/1951)                                                                                                                                                                                                         |
| Skill distill               | `packages/assistant/src/skills/distill.ts`                                                             | Open: [#1949](https://github.com/99Yash/alfred/issues/1949)                                                                                                                                                                                                         |
| Web search query            | `packages/assistant/src/knowledge/web-search.ts`                                                       | Open: [#1953](https://github.com/99Yash/alfred/issues/1953)                                                                                                                                                                                                         |

Four sites escape outside text with their own code: `<trigger_event>` (`execution/workflows/user-authored-brief.ts`), `<recalled_chats>` (`chat/turn-context.ts`), `<sub_agent_result>` (`execution/sub-agent-join.ts`), and the harness prompts (`harness/*.ts`). They move to the helper in [#1953](https://github.com/99Yash/alfred/issues/1953).

## 4. Residual risk

- **The element is a signal, not a wall.** A model can still follow text inside an element. The element removes the forged-section shortcut. It does not remove prompt injection in general. The guarantees that must never fail stay in code: the approval card, the action policy, and the floors.
- **The brand checks fields at a typed boundary.** In triage, the compiler rejects a raw subject or body. The lint rule `no-brand-mint-outside-owner` fails a type guard or a `z.custom` mint of `UntrustedTextElement` outside its owner file. Casts and other raw string paths still need review.
- **The compactor still depends on model judgment.** Code escapes the transcript and checks the output's opening and closing tags and the presence of the required handoff sections. It then gives the handoff system role. A user or system message can include attachment text, a trigger event, a sub-agent result, or an earlier summary. The model decides which words came from the owner and can repeat a directive from an earlier summary. The handoff has no code check for directive authorship or approval. The action policy still controls dispatch.
