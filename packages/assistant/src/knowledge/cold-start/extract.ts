import { UNTRUSTED_TEXT_RULE, route, meteredGenerateObject, untrustedText } from "@alfred/ai";
import { confidenceSchema } from "@alfred/contracts";
import { z } from "zod";
import type { ColdStartSignals } from "./signals";

/** One cheap-route call that writes at most 4k tokens. Two minutes ends only a hung call. */
const EXTRACT_TIMEOUT_MS = 120_000;

/**
 * Turn the cold-start summary into `user_facts` proposals (ADR-0011, ADR-0019).
 * `value` is a plain string because structured output failed often on a union.
 * `rationale` allows 2000 chars because the model quotes sources at length.
 */

const proposalFields = {
  /**
   * Canonical snake_case key (#330). Cold-start keys: `full_name`, `bio_summary`,
   * `employer`, `job_title`, `team`, `location`, `home_city`, `home_country`,
   * `personal_site`, `github_username`, `twitter_handle`, `linkedin_url`,
   * `marital_status`, `spouse_name`, `family_summary`, `notable_relations`.
   */
  key: z.string().min(1).max(100),
  value: z.string().min(1).max(2_000),
  confidence: confidenceSchema,
  rationale: z.string().min(1).max(2_000),
};

/** One proposal, with the stored URLs of the pages that state it. */
export const coldStartProposalSchema = z.object({
  ...proposalFields,
  /**
   * The URLs from the run's citation list that state this claim, as stored. Code keeps only the
   * URLs that are in that list (see {@link supportingPages}); a claim with none writes no row.
   */
  sourceUrls: z.array(z.string().min(1).max(2_000)).max(5),
});

export type ColdStartProposal = z.infer<typeof coldStartProposalSchema>;

/**
 * The schema the model fills. A claim names its pages by their numbers in the Citations list, and
 * code maps each number to the stored URL. The prompt shows a URL escaped, so `&` reads `&amp;`,
 * and a copied URL would not match the stored one.
 */
export const extractColdStartResultSchema = z.object({
  proposals: z
    .array(
      z.object({
        ...proposalFields,
        sourceCitations: z
          .array(z.number().int())
          .max(5)
          .describe("The numbers of the Citations entries whose page states this claim."),
      }),
    )
    .max(20),
});

type ColdStartModelOutput = z.infer<typeof extractColdStartResultSchema>;

export interface ExtractColdStartFactsArgs {
  signals: ColdStartSignals;
  research: { content: string; citations: string[] };
  runId?: string;
  stepId?: string;
  idempotencyKey?: string;
}

const SYSTEM_PROMPT = `You convert free-form web research into structured facts about a single person for their personal AI assistant.

${UNTRUSTED_TEXT_RULE}

Rules:
1. Be CONSERVATIVE. The research may have hedged ("tentative", "could not confirm") — respect those qualifiers and drop the proposal when the evidence is thin. False facts erode user trust.
2. Cite evidence in 'rationale' — quote or paraphrase the specific clause from the research that grounds the fact.
   In 'sourceCitations', give the number of each Citations entry whose page states this fact: 2 for "[2] https://…". Use only numbers from that list. If no listed page states the fact, do not emit the proposal.
3. Use snake_case keys. Pick from this short canonical list when applicable; do not invent ad-hoc keys for things outside it:
   Identity:  'full_name', 'bio_summary' (one short paragraph, ≤500 chars)
   Work:      'employer', 'job_title', 'team', 'location',
              'home_city', 'home_country'
   Online:    'personal_site' (URL), 'github_username', 'twitter_handle', 'linkedin_url'
   Personal:  'marital_status' (e.g. "married", "single", "partnered"),
              'spouse_name',
              'family_summary' (one short paragraph on the user's family if the research mentions it),
              'notable_relations' (one short paragraph naming public-figure family members and what makes them notable; only when the research explicitly establishes both the relationship AND why they're notable)
4. Confidence calibration:
   - 0.95+ : research stated as fact with multiple supporting citations
   - 0.7–0.9 : research stated as fact with one or weak citations
   - <0.7 : SKIP — do not emit
5. Do NOT propose:
   - The user's email or email domain — already known.
   - Contact details (home address, personal phone, financial details).
   - Family/relation facts that the research itself didn't explicitly attest. "Likely has a sibling because shared surname" is NOT enough.
6. 'value' must always be a single string. For paragraph-shaped keys ('bio_summary', 'family_summary', 'notable_relations'), keep it under 500 chars and self-contained — no inline citation markers, since the rationale carries those.
7. If research couldn't confirm anyone matching the subject (or matched the wrong person), return an empty proposals array.

Output a JSON object: { "proposals": [{ "key": "...", "value": "...", "confidence": 0.0–1.0, "rationale": "...", "sourceCitations": [1] }, ...] }`;

function buildUserPrompt(args: ExtractColdStartFactsArgs): string {
  const lines: string[] = [];
  lines.push(`Subject:`);
  lines.push(
    `- Name: ${untrustedText({ source: "integration", field: "user_name" }, args.signals.name)}`,
  );

  // Domain only: the rules forbid the local-part as a fact.
  if (args.signals.emailDomain) {
    lines.push(`- Email domain: ${args.signals.emailDomain}`);
  }

  lines.push("");
  lines.push(`=== Research output ===`);
  // A model wrote the research from web text.
  lines.push(untrustedText({ source: "model", field: "research" }, args.research.content));

  if (args.research.citations.length > 0) {
    lines.push("");
    lines.push(`=== Citations ===`);
    lines.push(
      untrustedText(
        { source: "web", field: "citations" },
        args.research.citations.map((url, i) => `[${i + 1}] ${url}`).join("\n"),
      ),
    );
  }

  return lines.join("\n");
}

/**
 * The pages that support one claim (memory.md §5): each URL that the claim cites and that is in
 * the run's citation list. The list is the run's own record of the pages it read. A run saved
 * before citation numbers holds URLs that the model wrote, so a URL that the run never fetched is
 * dropped. Citations are compared as stored (the merge dedupes exact strings), after a trim. Empty
 * means no evidence, so the claim writes no row.
 */
export function supportingPages(
  sourceUrls: readonly string[],
  citations: readonly string[],
): string[] {
  const known = new Set(citations.map((url) => url.trim()));

  return [...new Set(sourceUrls.map((url) => url.trim()))].filter((url) => known.has(url));
}

/**
 * The stored URLs for the citation numbers that a claim named. The prompt numbers the list from 1.
 * A number outside the list is dropped.
 */
export function citedUrls(numbers: readonly number[], citations: readonly string[]): string[] {
  const urls = numbers.flatMap((n) => {
    const url = Number.isInteger(n) ? citations[n - 1] : undefined;

    return url === undefined ? [] : [url];
  });

  return [...new Set(urls)];
}

/** The proposals, with the model that answered (the claim producer, ADR-0123). */
export async function extractColdStartFacts(
  args: ExtractColdStartFactsArgs,
): Promise<{ proposals: ColdStartProposal[]; model: string }> {
  const result = await meteredGenerateObject<ColdStartModelOutput>(
    {
      model: route("cheap").model(),
      instructions: SYSTEM_PROMPT,
      prompt: buildUserPrompt(args),
      schema: extractColdStartResultSchema,
      temperature: 0,
      // 2k truncated the JSON on long research.
      maxOutputTokens: 4_000,
      abortSignal: AbortSignal.timeout(EXTRACT_TIMEOUT_MS),
    },
    {
      role: "cold_start",
      userId: args.signals.userId,
      runId: args.runId,
      stepId: args.stepId,
      idempotencyKey: args.idempotencyKey,
      requestMeta: { purpose: "cold-start.extract" },
      name: "cold-start.extract",
    },
  );

  const proposals = result.output.proposals.map(({ sourceCitations, ...proposal }) => ({
    ...proposal,
    sourceUrls: citedUrls(sourceCitations, args.research.citations),
  }));

  return { proposals, model: result.finalStep.response.modelId };
}

/** The prompt constants of this file, for the hash of the built-in revision (`definitionPrompts`). */
export const COLD_START_EXTRACT_PROMPTS: readonly string[] = [SYSTEM_PROMPT];
