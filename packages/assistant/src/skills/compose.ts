import { UNTRUSTED_TEXT_RULE, route, meteredGenerateText, untrustedText } from "@alfred/ai";
import { toDisplayText } from "@alfred/contracts";
import { documentText } from "@alfred/assistant/knowledge";
import type { SkillDocumentationContext } from "./skill-documentation-context";

/**
 * One boss call at medium reasoning that writes at most 2k tokens. That takes well under a minute,
 * so three minutes ends only a hung call. The workflow step has no signal to combine.
 */
const COMPOSE_TIMEOUT_MS = 180_000;

/**
 * Boss-tier compose, phase 2 of Learn. Rewrites the v1 body with retrieved evidence:
 * add named specifics without inventing them, keep every v1 directive, and stay imperative.
 * Boss tier because the cheap tier dropped specifics. One call per Learn click.
 */

const SYSTEM_PROMPT = `You are documenting a personal AI skill by enriching its existing body with evidence retrieved from the user's connected sources.

Inputs you will receive:
- The user's identity (name, email).
- The skill's current body — directives the user already approved.
- Confirmed facts about the user.
- Top retrieved chunks from the user's documents (gmail, etc.) and memory layer.

Rules:
1. PRESERVE the existing body's directives. Numbers, channels, formats the user specified must survive verbatim. Add detail; do not soften constraints.
2. GROUND new content in the retrieved evidence. Named entities (companies, products, people, dates) must come from the chunks/memory/facts you were given. Do not introduce specifics the inputs don't support.
3. The output is the *new skill body* — imperative directives the agent reads to act. Markdown is welcome (headings, bullets). Do NOT write a report or a recap; the user already knows the broad strokes.
4. Length: ~250–800 words. Long enough to capture the patterns the evidence reveals; short enough that an LLM mounts it as a system prompt without dominating the context budget.
5. If the retrieved evidence is too thin to add anything load-bearing, return the existing body unchanged. It is OK for v2 to be a near-copy of v1.

Output ONLY the markdown body. No preamble, no commentary, no fenced code block wrapper.

${UNTRUSTED_TEXT_RULE}`;

/**
 * Code writes the headers, the slug, and the hit metadata. The rest is untrusted text
 * (docs/theory/untrusted-text.md): the account identity, the v1 body and name that the distill
 * model wrote, memory, and document text.
 */
function buildUserPrompt(ctx: SkillDocumentationContext): string {
  const lines: string[] = [];
  lines.push(`# User`);
  lines.push(
    `- Name: ${untrustedText({ source: "integration", field: "user_name" }, ctx.user.name)}`,
  );
  lines.push(
    `- Email: ${untrustedText({ source: "integration", field: "user_email" }, ctx.user.email)}`,
  );
  lines.push("");
  lines.push(
    `# Skill: ${untrustedText({ source: "model", field: "skill_name" }, ctx.skill.name)} (${ctx.skill.slug})`,
  );
  lines.push("");
  lines.push(`## Current body (v1, distilled — preserve its directives)`);
  lines.push(untrustedText({ source: "model", field: "skill_body" }, ctx.skill.currentBody));
  lines.push("");
  lines.push(`## Confirmed user facts`);

  if (ctx.facts.length === 0) {
    lines.push(`(none)`);
  } else {
    lines.push(
      untrustedText(
        { source: "model", field: "memory_facts" },
        ctx.facts
          .slice(0, 60)
          .map((f) => `- ${f.key}: ${toDisplayText(f.value)}`)
          .join("\n"),
      ),
    );
  }

  lines.push("");
  lines.push(`## Retrieved chunks from documents (${ctx.documentHits.length})`);

  if (ctx.documentHits.length === 0) {
    lines.push(`(no matches)`);
  } else {
    ctx.documentHits.forEach((h, i) => {
      // Typed `Date | null`, but run state is JSON, so on resume it is an ISO string.
      const stamp = h.authoredAt ? new Date(h.authoredAt).toISOString().slice(0, 10) : "n/a";
      const title = h.title === null ? "(untitled)" : documentText(h.source, "title", h.title);
      lines.push(
        `- [${i + 1}] source=${h.source} title=${title} date=${stamp} sim=${h.similarity.toFixed(2)}`,
      );
      lines.push(`  ${documentText(h.source, "preview", h.preview)}`);
    });
  }

  lines.push("");
  lines.push(`## Retrieved memory chunks (${ctx.memoryHits.length})`);

  if (ctx.memoryHits.length === 0) {
    lines.push(`(no matches)`);
  } else {
    ctx.memoryHits.forEach((h, i) => {
      lines.push(`- [${i + 1}] kind=${h.kind} sim=${h.similarity.toFixed(2)}`);
      lines.push(`  ${untrustedText({ source: "model", field: "memory_chunk" }, h.preview)}`);
    });
  }

  return lines.join("\n");
}

export interface ComposeArgs {
  context: SkillDocumentationContext;
  runId?: string;
  stepId?: string;
  idempotencyKey?: string;
}

export interface ComposedDocumentation {
  body: string;
  /** For cost tracking on the revision metadata. */
  inputTokens?: number | undefined;
  outputTokens?: number | undefined;
}

export async function composeSkillDocumentation(args: ComposeArgs): Promise<ComposedDocumentation> {
  const result = await meteredGenerateText(
    {
      model: route("boss").model(),
      instructions: SYSTEM_PROMPT,
      prompt: buildUserPrompt(args.context),
      temperature: 0.2,
      maxOutputTokens: 2_000,
      abortSignal: AbortSignal.timeout(COMPOSE_TIMEOUT_MS),
    },
    {
      userId: args.context.userId,
      runId: args.runId,
      stepId: args.stepId,
      idempotencyKey: args.idempotencyKey,
      requestMeta: {
        purpose: "skill-documentation.compose",
        skillId: args.context.skill.id,
      },
      name: "skill-documentation.compose",
    },
  );

  return {
    body: result.text.trim(),
    inputTokens: result.usage.inputTokens,
    outputTokens: result.usage.outputTokens,
  };
}

/** The prompt constants of this file, for the hash of the built-in revision (`definitionPrompts`). */
export const SKILL_COMPOSE_PROMPTS: readonly string[] = [SYSTEM_PROMPT];
