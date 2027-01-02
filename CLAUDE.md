Alfred is a single-user personal assistant on a system that the owner controls. It is a TypeScript pnpm monorepo: `apps/server`, `apps/web`, `packages/*`, and repo tooling in `scripts/`.

## What to build

- Build only on settled theory. If the theory of an area is open, work it out with the owner first. Do not patch the old code to cover the gap.
- Treat one owner correction as a rule for the whole area, not for one diff.
- File an issue only from a settled theory. Do not offer a patch as the next step.

## How to write it

- The gates are the rules. `pnpm check-types` and `pnpm check` (lint, format, and each `check:*` script) fail on a broken rule and say why. Run them before you finish.
- Make the compiler, a parse at the owning boundary, or a gate carry the proof. State the residual risk in the PR body.
- Add the tests that a change needs to an existing suite, and name them in the PR body. Ask the owner only before you add a new suite or a slow test.
- When the owner approves a PR, wait with `node scripts/wait-pr-checks.mjs <n>` and merge it when it is green. Do not ask again. If a later commit changes the behavior, ask again.
- Reuse before you write. Search for the existing helper, schema, or constant first.
- Use the words in [CONTEXT.md](./CONTEXT.md).

## Before you discuss design

- Read [docs/theory/README.md](./docs/theory/README.md) §1 to §3 before you answer a product question, propose a design, write a research brief, or write an ADR.
- When the owner states a rule, name the principle in §2 that covers it. If no principle covers it, propose a change to §2.
- Ask a question only when the options have a real trade-off. Say in plain words what changes for the owner, and give your recommendation. Explain an internal term when you first use it.
- "idk" is not an approval. Explain with one example, or take the option that is easy to undo and say so.
- After two failed tries of one approach, stop. Tell the owner what you tried, what you learned, and the options.

The design record is in [docs/](./docs/README.md). Open other pages only when your work needs them.
