---
name: learn
description: Capture a durable lesson from this session into .lessons/ so future sessions don't repeat the mistake. Use after solving a non-obvious, costly, repeatable problem, or when the user says /learn.
user-invokable: true
args:
  - name: note
    description: Optional hint about what the lesson is. If omitted, infer it from the conversation.
    required: false
---

Capture one durable lesson into `.lessons/` so the recall hook surfaces it in future sessions.

## What qualifies

Write a lesson only for a trap that is all three:

- **Non-obvious**: a minute of reading the code, types, or docs does not show it.
- **Costly**: it burned real time or tokens this session, or would next time.
- **Repeatable**: it is likely to bite again in a future session.

Do not record what code, ADRs, or CLAUDE.md already say, a one-off fact, or session narrative. If it does not clear the bar, say so and stop.

## Steps

1. Read `.lessons/INDEX.md`. If a lesson already covers this, update that file instead of adding a near-duplicate.
2. Write `.lessons/<slug>.md` in the format of an existing lesson: front matter, then `**Fix:**` and `**Why:**`. `.claude/hooks/recall.mjs` matches `keywords` against the prompt and `globs` against an edited file. Fill them with the literal error strings, tool names, and file patterns that a future agent has in hand.
3. Add or edit one line in `.lessons/INDEX.md`: `- [<title>](.lessons/<slug>.md) — <short hook / symptom>`. `/recall` reads the index to decide relevance, so the hook must show relevance at a glance.
4. Tell the user in one line what you wrote or updated.
