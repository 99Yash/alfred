# Tool-runtime map

Every boot seam header in `packages/assistant/src/tool-runtime/` points here with a
`See:` line. Each seam is a `bootPort<T>` slot, and its own four-field header
(`Surface:`, `Owns/hides:`, `Why the seam:`, `Wiring:`) states who installs it, who
reads it, and why it exists. `scripts/check-module-architecture.mjs` requires that
header. This page gives the picture that no single header gives.

## The one picture

Two user surfaces reach tools, in opposite directions:

- The **chat** side executes tools. The boss proposes a tool call, and the runtime
  resolves the surface, dispatches the call, and routes the result.
- The **workflows** side reads the tool catalog. A readiness, author, or revision
  decision confirms that a tool is integrated. It never executes a tool.

The `tool-runtime` module owns the tool definitions, dispatch, the catalog, discovery,
schema budgeting, and the shared seams. Built-in registration and dispatch use the
narrow `tool-runtime/builtin-tools` and `tool-runtime/dispatch` leaves so the eager main
barrel does not load provider or database graphs. Neither user surface imports the
other. Each crossing from chat or workflows goes through one boot seam. ADR-0089 sets
the rule: the runtime composes tools, and the tools module does not import a user
surface back.

A tool module reads the corpus and calls providers through the binds in `ctx`, which
`tool-runtime/context.ts` builds. A lint fence keeps the database and provider graphs out
of the tool modules.

## Providers with an MCP server

A provider with a working MCP server has no curated tool. GitHub is the example
(ADR-0125): `INTEGRATIONS.github` has `actions: []` and `passthrough: null`.

The six Google Workspace MCP servers are the Google tool surface (ADR-0126, amended
2026-11-15). Four REST tools stay, because no server covers them: `sheets.append_values`
and the three `contacts.*` tools. Reply drafting writes its Gmail draft through the
integration client, not through a tool.
