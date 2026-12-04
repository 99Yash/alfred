---
name: recall
description: Search past repo lessons in .lessons/ for ones relevant to a topic or the current task and surface their fixes. Use when stuck, before debugging something unfamiliar, or when the user says /recall.
user-invokable: true
args:
  - name: topic
    description: What to search for. If omitted, use the current task / error in context.
    required: false
---

Find and surface relevant durable lessons from `.lessons/`.

1. Read `.lessons/INDEX.md`. If it has no lessons, say so and stop.
2. Match the topic (from args, or the current error or task) against the index lines by meaning, not by exact words. For example, "expo bundler error" matches a lesson about the metro cache.
3. Open the lessons that plausibly apply and read Fix and Why.
4. Report the title, the fix, and the path (`.lessons/<slug>.md`) of each relevant lesson. If two lessons compete, report both. Say plainly when nothing matches.
5. If the current work shows that a lesson is stale or wrong, say so and offer to update it with `/learn`.
