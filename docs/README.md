# Alfred docs map

This file says which docs are current and which are historical.

## Read order

| Need                           | Read                                                                                                                               |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| Current repo shape             | [`reference/architecture.md`](./reference/architecture.md)                                                                         |
| Code rules before edit/review  | [`reference/review-checklist.md`](./reference/review-checklist.md), [`reference/enforced-rules.md`](./reference/enforced-rules.md) |
| Smells with Bad/Good examples  | [`reference/smells/README.md`](./reference/smells/README.md)                                                                       |
| Non-obvious decisions          | [`../decisions.md`](../decisions.md)                                                                                               |
| Domain vocabulary              | [`../CONTEXT.md`](../CONTEXT.md)                                                                                                   |
| Invented code terms            | [`reference/glossary.md`](./reference/glossary.md)                                                                                 |
| Ops scripts, smokes, backfills | [`reference/operations.md`](./reference/operations.md)                                                                             |

## Trust level

- `reference/` and `runbooks/` describe shipped behavior. Keep them current with the code.
- `plans/` holds build specs. Trust a plan as current only when its front-matter `status:` is `in-progress`. The other values are `proposed`, `done`, and `superseded`.
- `decisions/` holds the ADRs, indexed from `../decisions.md`. An ADR is the authority for why a choice exists, including the rejected options.
- `../CONTEXT.md` is the one home for load-bearing terms. Update it when the meaning of a term changes.
- `blogs/` is narrative. It is not a source of truth.

## Maintenance

- Update `reference/` when shipped behavior changes. Fold a `done` plan with durable value into `reference/`.
- New design decision -> add `decisions/ADR-NNNN-<slug>.md` and a row in `decisions.md`'s index; add/adjust vocabulary when needed.
- When code moves, repoint the path in each doc that describes the system today. `pnpm check:prose-locators` checks `reference/` and this file. You must check `runbooks/` and each accepted ADR yourself. An ADR is accepted unless the `decisions.md` index records it as superseded.
- Leave a dead path in a dated doc: `plans/`, `research/`, `blogs/`, `roadmap.md`, `rfc-triage-tags.md`, and a superseded ADR. Each records what was true on its date.
- A path that names the intended layout, such as a target tree in an `in-progress` plan or in `roadmap.md`, stays as written.
- If a dead path blocks a reader, add a dated pointer beside it. Do not change the path.
