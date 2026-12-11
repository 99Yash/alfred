import {
  UNTRUSTED_TEXT_RULE,
  route,
  meteredGenerateObject,
  untrustedText,
  type UntrustedSource,
  type UntrustedTextElement,
} from "@alfred/ai";
import { confidenceSchema, type DocumentSource } from "@alfred/contracts";
import type { Document } from "@alfred/db/schemas";
import { modelFactValueSchema } from "@alfred/sync";
import { z } from "zod";

/**
 * Memory-extraction sub-agent (ADR-0019). Pure over one document: returns
 * proposals and writes nothing. The workflow calls `proposeFact`.
 */

export const factProposalSchema = z.object({
  /** Canonical snake_case key, e.g. `employer`, `relationship:alice@oliv.ai`, `pref:tone`. */
  key: z.string().min(1).max(200),
  /**
   * Bounded, not the recursive `factValueSchema`: a recursive `$ref` in a Gemini
   * response schema makes `@ai-sdk/google` throw. See `modelFactValueSchema`.
   */
  value: modelFactValueSchema,
  confidence: confidenceSchema,
  /** Grounded in the source, for audit and debugging. */
  rationale: z.string().min(1).max(500),
});

export type FactProposal = z.infer<typeof factProposalSchema>;

/** One cheap-route call that writes at most 2k tokens. Two minutes ends only a hung call. */
const EXTRACTION_TIMEOUT_MS = 120_000;

const extractionResultSchema = z.object({
  proposals: z.array(factProposalSchema).max(20),
});

export interface ExtractDocumentArgs {
  userId: string;
  /** Picked from `Document`, so it cannot drift from the schema. */
  document: Pick<Document, "id" | "title" | "content" | "source" | "authoredAt">;
  /** Confirmed facts, so the model avoids duplicates. */
  existingFacts?: Array<{ key: string; value: unknown }>;
  /** Forwarded to the metering log and Langfuse trace. */
  runId?: string;
  stepId?: string;
  /** Derive it from `(runId, stepId, doc.id)`. */
  idempotencyKey?: string;
}

const SYSTEM_PROMPT = `You extract durable facts ABOUT THE USER from their personal data (emails, calendar events, slack messages, docs).

The single test for every fact: "Is this a lasting truth about the USER as a person — their identity, life, work, preferences, or relationships?" If it instead describes a third party, a company, a job posting, a product, or the message/document itself, it is NOT a user fact. SKIP it.

Rules:
1. Be CONSERVATIVE. Only propose a fact if the document strongly and unambiguously supports it AND it passes the test above. When in doubt, skip. Most emails (newsletters, job alerts, recruiter outreach, receipts, automated notifications, statements) yield ZERO user facts — returning an empty array is the common, correct outcome.
2. Cite evidence in 'rationale' — quote or paraphrase the specific clause that grounds the fact AND why it is about the user, not a third party.
3. The user's OWN employment (\`employer\`, \`job_title\`, \`team\`, \`manager\`) counts ONLY when the document is authored by or unambiguously about the user themselves — e.g. their own offer letter, their signature block, their own LinkedIn. A job posting, recruiter message, job-board digest, or newsletter that merely NAMES a company or role is about that posting, NOT the user — SKIP it. Never treat a company/title mentioned in an opportunity as the user's employer.
4. NEVER store attributes of the source document or its sender as facts. No email subjects, bodies, senders, recipients, message ids, dates, thread ids; no PR/issue numbers; no newsletter author; no addresses, websites, or locations of a company named in the email. A contact's signature-block city/phone/site is THAT PERSON'S, never the user's. If a key would describe the message or a third party rather than the user, do not emit it.
5. Use ONLY these canonical snake_case keys (anything else is dropped downstream):
   - identity: 'full_name', 'first_name', 'last_name', 'user_nickname', 'bio_summary', 'birthday', 'marital_status', 'spouse_name', 'family_summary', 'notable_relations'
   - work: 'employer' (the org the user works for), 'job_title', 'team', 'manager', 'work_summary'
   - location: 'location', 'home_city', 'home_country', 'timezone'
   - online: 'personal_site', 'github_username', 'twitter_handle', 'linkedin_url'
   - 'relationship:<email>' (value: { role, since? }) — the user's relationship to a REAL PERSON they personally correspond with. Emit ONLY for a human counterpart AND ONLY with a concrete role. NEVER for a no-reply / notifications / support / billing / automated or transactional sender (e.g. noreply@, notifications@, support@, help@, info@, updates@, sales@, or any address on a service/mailer domain) — those are not relationships. If you cannot state a concrete role, do NOT emit the fact.
6. The 'value' must be the simplest correct shape: a string for atomic values, an object for structured ones. Prefer canonical forms (full names, ISO dates, lowercase emails).
7. Confidence: 0.95+ for facts directly stated and authored by the user themselves; 0.7–0.9 for clearly implied; below 0.7 means SKIP — do not emit.
8. Do NOT infer facts about other people unless the document directly establishes the user's relationship to them.

Output a JSON object: { "proposals": [{ "key": "...", "value": ..., "confidence": 0.0–1.0, "rationale": "..." }, ...] }

${UNTRUSTED_TEXT_RULE}`;

/** Where the text of each document source came from. A full record, so a new source must choose. */
const DOCUMENT_TEXT_SOURCES = {
  gmail: "mail",
  gmail_attachment: "mail",
  github: "integration",
} satisfies Record<DocumentSource, UntrustedSource>;

/** A document's text in its untrusted element (docs/theory/untrusted-text.md). */
export function documentText(
  source: DocumentSource,
  field: string,
  text: string,
): UntrustedTextElement {
  return untrustedText({ source: DOCUMENT_TEXT_SOURCES[source], field }, text);
}

interface ExtractionPromptInput {
  source: DocumentSource;
  title: UntrustedTextElement | null;
  authoredAt: Date | null;
  /** Memory facts are text that a model wrote, so the list is one untrusted element. */
  existingFacts: UntrustedTextElement | null;
  content: UntrustedTextElement;
}

function userPrompt(args: ExtractionPromptInput): string {
  const lines: string[] = [];
  lines.push(`Source: ${args.source}`);

  if (args.title) lines.push(`Title: ${args.title}`);

  if (args.authoredAt) lines.push(`Authored: ${args.authoredAt.toISOString()}`);
  lines.push("");

  if (args.existingFacts) {
    lines.push("Already-known facts (do not re-propose these):");
    lines.push(args.existingFacts);
    lines.push("");
  }

  lines.push("=== Document content ===");
  lines.push(args.content);

  return lines.join("\n");
}

function extractionPromptInput(args: ExtractDocumentArgs): ExtractionPromptInput {
  const { source, title, authoredAt } = args.document;
  const facts = args.existingFacts?.slice(0, 30) ?? [];

  // About 12k chars keeps the token budget bounded.
  const content =
    args.document.content.length > 12_000
      ? args.document.content.slice(0, 12_000) + "\n[…truncated]"
      : args.document.content;

  return {
    source,
    title: title ? documentText(source, "title", title) : null,
    authoredAt,
    existingFacts:
      facts.length > 0
        ? untrustedText(
            { source: "model", field: "memory_facts" },
            facts.map((f) => `- ${f.key} = ${JSON.stringify(f.value)}`).join("\n"),
          )
        : null,
    content: documentText(source, "content", content),
  };
}

/**
 * Cheap-tier extraction over one document, with the model that answered (the claim producer,
 * ADR-0123). A parse failure throws to the caller.
 */
export async function extractFactsFromDocument(
  args: ExtractDocumentArgs,
): Promise<{ proposals: FactProposal[]; model: string }> {
  const result = await meteredGenerateObject<z.infer<typeof extractionResultSchema>>(
    {
      model: route("cheap").model(),
      instructions: SYSTEM_PROMPT,
      prompt: userPrompt(extractionPromptInput(args)),
      schema: extractionResultSchema,
      temperature: 0,
      maxOutputTokens: 2_000,
      abortSignal: AbortSignal.timeout(EXTRACTION_TIMEOUT_MS),
    },
    {
      role: "memory_extraction",
      userId: args.userId,
      runId: args.runId,
      stepId: args.stepId,
      idempotencyKey: args.idempotencyKey,
      requestMeta: {
        purpose: "memory.extract",
        documentId: args.document.id,
        documentSource: args.document.source,
      },
      name: "memory.extract",
    },
  );

  return { proposals: result.output.proposals, model: result.finalStep.response.modelId };
}

/** The prompt constants of this file, for the hash of the built-in revision (`definitionPrompts`). */
export const MEMORY_EXTRACTION_PROMPTS: readonly string[] = [SYSTEM_PROMPT];
