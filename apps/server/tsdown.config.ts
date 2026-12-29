import { existsSync } from "node:fs";

import { defineConfig } from "tsdown";

// Script entries run on prod via `railway ssh -s server`. The image has no tsx, so bundle them.
// knip reads the `entry` property of an object literal, so keep the list in one.
const bundle = {
  entry: [
    "./src/index.ts",
    // The PDF extractor runs the native parser in this child process, so it can kill it.
    "./src/extract-pdf-child.ts",
    // Separate, so `start` can preload it with `--import`. Sentry.init() must run before other libs load.
    "./src/instrument.ts",
    "./src/scripts/ops/trigger-cold-start-committed.ts",
    "./src/scripts/ops/replay-object-facts-committed.ts",
    "./src/scripts/ops/seed-notes-committed.ts",
    "./src/scripts/dry-runs/dry-run-triage-recategorize-committed.ts",
    "./src/scripts/dry-runs/dry-run-reply-reeval-reconcile.ts",
    "./src/scripts/probes/probe-chat-ttft.ts",
    // Code Mode substrate smoke (ADR-0087/ADR-0124 open verification): no DB, no
    // network; safe to run through `railway ssh` on the deployed image.
    "./src/scripts/probes/probe-code-mode-sandbox.ts",
  ],
};

// tsdown treats each entry as a glob, so an entry with no file builds nothing and exits 0.
const missing = bundle.entry.filter((path) => !existsSync(new URL(path, import.meta.url)));

if (missing.length > 0) {
  throw new Error(`tsdown entries name no file: ${missing.join(", ")}`);
}

export default defineConfig({
  ...bundle,
  format: "esm",
  outDir: "./dist",
  clean: true,
  // `scripts/sentry-release.mjs` uploads these so Sentry can unminify prod stack traces.
  sourcemap: true,
  noExternal: [/@alfred\/.*/],
  // Pin `symlinks: true` (already the default). pnpm links some @alfred/* packages through
  // several paths; `false` would bundle one module copy per path and fork module state
  // (the @alfred/db pool and heartbeat timer, the session cache).
  // Use the function form and return the object: tsdown shallow-merges options, so the
  // object form would drop its default `resolve.alias`.
  inputOptions: (options) => ({
    ...options,
    resolve: { ...options.resolve, symlinks: true },
  }),
  // jsdom (via isomorphic-dompurify) is CommonJS: bundled, Node throws ERR_AMBIGUOUS_MODULE_SYNTAX on boot.
  // @firecrawl/pdf-inspector, re2 and sharp load native binaries with their own resolver,
  // which bundling breaks (prod crash-loops).
  // Each external must also be a direct dependency here, so it resolves from node_modules.
  external: ["@firecrawl/pdf-inspector", "isomorphic-dompurify", "jsdom", "re2", "sharp"],
});
