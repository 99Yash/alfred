/**
 * Live smoke for `integrations.web.fetch` (#286): real network and connect-time SSRF pinning,
 * which unit tests stub. No DB or server needed.
 *
 *   $ pnpm --filter @alfred/assistant exec tsx src/scripts/smoke-fetch-url.ts
 *
 * Expects: a public page reads with a title; compressed text decodes; a name that resolves
 * to loopback, special-use IPv4, IPv4-mapped and IPv4-compatible IPv6, and a redirect to
 * cloud metadata are all blocked; an SPA (x.com) returns `empty_content`, or renders when
 * FIRECRAWL_API_KEY is set (#509, #510).
 */

import { getPath, getStringPath } from "@alfred/contracts";
import { DEFAULT_USER_TIMEZONE } from "@alfred/assistant/time";
import { registerBuiltinTools } from "@alfred/assistant/tool-runtime/builtin-tools";
import { toolExecuteContext } from "@alfred/assistant/tool-runtime/context";

interface Case {
  label: string;
  url: string;
  expect: "ok" | "blocked" | "empty_content";
  contains?: string;
}

const CASES: Case[] = [
  { label: "public page reads as text", url: "https://www.yashk.xyz", expect: "ok" },
  {
    // Either result passes; a silent ok with 0 chars fails (#509, #510).
    label: "x.com is empty_content (or rendered when FIRECRAWL_API_KEY is set)",
    url: "https://x.com/thdxr",
    expect: process.env.FIRECRAWL_API_KEY ? "ok" : "empty_content",
  },
  {
    label: "gzip response decompresses before text sniffing",
    url: "https://nghttp2.org/httpbin/gzip",
    expect: "ok",
    contains: "gzipped",
  },
  {
    label: "nip.io → loopback is blocked",
    url: "http://127.0.0.1.nip.io/secret",
    expect: "blocked",
  },
  {
    label: "benchmark IPv4 literal is blocked",
    url: "http://198.18.0.1/",
    expect: "blocked",
  },
  {
    label: "IPv4-mapped IPv6 literal is blocked",
    url: "http://[::ffff:127.0.0.1]/",
    expect: "blocked",
  },
  {
    label: "IPv4-compatible IPv6 literal is blocked",
    url: "http://[::7f00:1]/",
    expect: "blocked",
  },
  {
    label: "redirect into metadata is blocked",
    // The redirector 302s to metadata; our re-validation must refuse the hop.
    url: "https://nghttp2.org/httpbin/redirect-to?url=http://169.254.169.254/latest/meta-data",
    expect: "blocked",
  },
];

async function main(): Promise<void> {
  const registry = registerBuiltinTools();
  const tool = registry.get("integrations.web.fetch");

  if (!tool) throw new Error("integrations.web.fetch did not register");

  const context = toolExecuteContext({
    runId: "smoke-run",
    scratchpadRunId: "smoke-run",
    stepId: "smoke-step",
    toolCallId: "smoke-call",
    userId: "smoke-user",
    caller: "boss",
    runContext: { caller: "boss", interaction: "background" },
    activeTools: [],
    timezone: DEFAULT_USER_TIMEZONE,
  });

  let failures = 0;

  for (const c of CASES) {
    const binding = tool.bind({ url: c.url });

    if (!binding.success) throw binding.error;

    const { output: result } = await binding.call.execute(context);
    const ok = getPath(result, "ok") === true;
    const reason = getStringPath(result, "reason");
    const text = getStringPath(result, "text");
    const got = ok ? "ok" : reason === "blocked_host" ? "blocked" : `error:${reason}`;

    const pass =
      c.expect === "blocked"
        ? got === "blocked"
        : c.expect === "empty_content"
          ? got === "error:empty_content"
          : got === "ok" && (!c.contains || text?.includes(c.contains) === true);

    if (!pass) failures++;

    const detail = ok
      ? `title=${JSON.stringify(getStringPath(result, "title"))} chars=${String(getPath(result, "chars"))} ct=${getStringPath(result, "contentType")}`
      : `reason=${reason} msg=${JSON.stringify(getStringPath(result, "message"))}`;

    console.log(`${pass ? "✓" : "✗"} [${c.label}] expect=${c.expect} got=${got} — ${detail}`);
  }

  console.log(failures === 0 ? "\nall smoke cases passed" : `\n${failures} smoke case(s) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

void main();
