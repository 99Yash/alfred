import {
  meteredGenerateObject,
  route,
  UNTRUSTED_TEXT_RULE,
  untrustedText,
  type UntrustedSource,
  type UntrustedTextElement,
} from "@alfred/ai";
import { sanitizeVoice } from "@alfred/ai/voice";
import {
  decodeHtmlEntities,
  type ReplyDraftGatheredObject,
  type ReplyGatheredObjectKind,
} from "@alfred/contracts";
import { z } from "zod";
import type { ReplyGather } from "./gather";
import type { ReplyDraftClaim } from "./verifier";

const COMPOSE_INSTRUCTIONS = `Write a short plain-text email reply for the user to review.
Reply to the inbound email. Use a concise, neutral voice.
Do not copy facts from style examples.
Use only the gathered sources. They are bounded excerpts and may omit context.
A source of kind unconfirmed_claims is what Alfred concluded and the user did
not confirm. Do not state it as a fact unless another source supports it.
An inbound request is not evidence that the user agreed, completed work, is
available, or promises a future action. Do not invent commitments, availability,
status, URLs, attachments, or dates. Do not disclose unrelated private context.
If a useful reply needs an unknown fact, ask a short question in the reply or
return an empty body. No placeholders or explanations outside the reply.

${UNTRUSTED_TEXT_RULE}`;

const REVIEW_INSTRUCTIONS = `Audit every factual assertion and commitment in the reply.
Return one claim for each assertion, including implied commitments, promises,
availability, completed work, object status, links, and dates. For a supported
claim, identify the gathered source ref and an exact nonempty quote that entails
it. Otherwise use null sourceRef and quote. An inbound request does not prove
the user agreed or did the work. Prior messages are excerpts, not live object
status. A polite greeting or a genuine question alone is not a factual claim.
A source of kind unconfirmed_claims holds what Alfred concluded and the user did
not confirm. It is weak and is not enough alone: cite another source that
supports the claim, else use null sourceRef and quote.
Also flag unrelated private facts disclosed in the reply as unsupported.
Do not approve a claim just because it sounds plausible.

${UNTRUSTED_TEXT_RULE}`;

/** The prompt constants of this file, for the hash of the built-in revision (`definitionPrompts`). */
export const REPLY_DRAFTING_PROMPTS: readonly string[] = [
  COMPOSE_INSTRUCTIONS,
  REVIEW_INSTRUCTIONS,
];

const MODEL_TIMEOUT_MS = 45_000;

const REPLY_MAX_CHARS = 4_000;

const OUTPUT_TOKEN_LIMIT = 2_000;

const replyBodySchema = z.object({ bodyText: z.string().max(REPLY_MAX_CHARS) });

const reviewSchema = z.object({
  claims: z.array(
    z.object({
      text: z.string().min(1),
      sourceRef: z.string().nullable(),
      quote: z.string().nullable(),
    }),
  ),
});

/**
 * Where the facts of each source kind came from (docs/theory/untrusted-text.md). No fact is code
 * text alone: each holds mail, memory, or a model's words, so each goes in an untrusted element.
 */
const FACT_ORIGIN = {
  // The inbound mail's headers and the reply recipients, with code-owned dates, in one record.
  reply_context: { source: "mail", field: "reply_context" },
  inbound_document: { source: "mail", field: "body" },
  thread_context: { source: "mail", field: "thread_message" },
  // Memory facts and the profile, which a model can write, and the mail history of an address.
  user_context: { source: "model", field: "user_context" },
  unconfirmed_claims: { source: "model", field: "unconfirmed_claim" },
  github_pull_request: { source: "integration", field: "github_pull_request" },
} as const satisfies Record<ReplyGatheredObjectKind, { source: UntrustedSource; field: string }>;

/** A gathered source as the prompt shows it. Kind, ref, and status are code-owned. */
interface PromptSource {
  kind: ReplyGatheredObjectKind;
  ref: string;
  status: ReplyDraftGatheredObject["status"];
  facts: readonly UntrustedTextElement[];
}

function promptSources(sources: readonly ReplyDraftGatheredObject[]): PromptSource[] {
  return sources.map(({ facts, ...source }) => ({
    ...source,
    facts: facts.map((fact) => untrustedText(FACT_ORIGIN[source.kind], fact)),
  }));
}

/** Each fact is one excerpt in its element. A review quote comes from the text in it. */
function sourcesSection(sources: readonly PromptSource[]): string {
  const lines = ["Gathered sources:"];

  for (const source of sources) {
    lines.push(
      "",
      `Source ref: ${source.ref}`,
      `Kind: ${source.kind}`,
      `Status: ${source.status}`,
      "Facts:",
      ...(source.facts.length > 0 ? source.facts : ["(none)"]),
    );
  }

  return lines.join("\n");
}

/** A header line. The value must be an element, so a raw header cannot type-check here. */
function headerLine(label: string, value: UntrustedTextElement | null): string {
  return `${label}: ${value ?? "(none)"}`;
}

function listLine(label: string, values: readonly UntrustedTextElement[]): string {
  return `${label}: ${values.length > 0 ? values.join(", ") : "(none)"}`;
}

function mailText(field: string, text: string | null): UntrustedTextElement | null {
  const trimmed = text?.trim();

  return trimmed ? untrustedText({ source: "mail", field }, trimmed) : null;
}

/**
 * Code-owned facts stay plain: the dates, the audience, the style kind, and the zone. The inbound
 * headers and the reply recipients come from the mail. The mailbox address comes from Gmail.
 */
function composePrompt(gather: ReplyGather): string {
  const recipient = (address: string) =>
    untrustedText({ source: "mail", field: "reply_recipient" }, address);

  return [
    "The inbound email:",
    headerLine("Subject", mailText("subject", gather.subject)),
    headerLine("From", mailText("from", gather.senderHeader)),
    headerLine("Sender address", mailText("sender_address", gather.senderAddress)),
    headerLine("To", mailText("to", gather.inboundRecipients.to)),
    headerLine("Cc", mailText("cc", gather.inboundRecipients.cc)),
    `Sent at: ${gather.authoredAt ?? "(unknown)"}`,
    headerLine(
      "Received by your mailbox",
      gather.mailboxAddress
        ? untrustedText({ source: "integration", field: "mailbox_address" }, gather.mailboxAddress)
        : null,
    ),
    "",
    "The reply:",
    listLine("To", gather.replyRecipients.to.map(recipient)),
    listLine("Cc", gather.replyRecipients.cc.map(recipient)),
    `Audience: ${gather.audience}`,
    `Style: ${gather.style.kind}`,
    // Retired: a style profile that a model wrote from the user's sent mail.
    ...(gather.styleInstructions
      ? [
          headerLine(
            "Style instructions",
            untrustedText(
              { source: "model", field: "style_instructions" },
              gather.styleInstructions,
            ),
          ),
        ]
      : []),
    "",
    `Now: ${gather.now}`,
    `Time zone: ${gather.timezone}`,
    `Local date: ${gather.localDate}`,
    "",
    sourcesSection(promptSources(gather.sources)),
  ].join("\n");
}

/** The reply is a model's words after it read the mail, so it is untrusted too. */
function reviewPrompt(reply: UntrustedTextElement, sources: readonly PromptSource[]): string {
  return ["The reply to audit:", reply, "", sourcesSection(sources)].join("\n");
}

/**
 * The model reads a fact escaped, so a quote can hold `&lt;` where the fact holds `<`. The decoded
 * quote must occur in the fact itself, so the escape cannot add text: `amp` does not match `&`.
 * The decoded quote must also be nonblank, so `&nbsp;` cannot match each space.
 */
export function factHoldsQuote(fact: string, quote: string): boolean {
  const decoded = decodeHtmlEntities(quote);

  return fact.includes(quote) || (decoded.trim() !== "" && fact.includes(decoded));
}

/** Only body prose is model-owned. Routing, subject, and sources are code-owned. */
export async function composeReply(args: {
  gather: ReplyGather;
  userId: string;
  runId: string;
  idempotencyKey: string;
}): Promise<{ bodyText: string; claims: ReplyDraftClaim[] }> {
  const model = route("standard");

  const attribution = {
    userId: args.userId,
    runId: args.runId,
    stepId: "compose",
    kind: "llm" as const,
  };

  const composed = await meteredGenerateObject<z.infer<typeof replyBodySchema>>(
    {
      model: model.model(),
      schema: replyBodySchema,
      schemaName: "gmail_reply_body",
      instructions: COMPOSE_INSTRUCTIONS,
      prompt: composePrompt(args.gather),
      maxOutputTokens: OUTPUT_TOKEN_LIMIT,
      abortSignal: AbortSignal.timeout(MODEL_TIMEOUT_MS),
    },
    {
      ...attribution,
      idempotencyKey: `${args.idempotencyKey}:body`,
      name: "reply-drafting.compose",
    },
  );

  const bodyText = sanitizeVoice(replyBodySchema.parse(composed.output).bodyText.trim());

  if (!bodyText) return { bodyText, claims: [] };

  // A separate review: the composer cannot drop its own unsupported claims or invent evidence.
  const review = await meteredGenerateObject<z.infer<typeof reviewSchema>>(
    {
      model: model.model(),
      schema: reviewSchema,
      schemaName: "gmail_reply_grounding",
      instructions: REVIEW_INSTRUCTIONS,
      prompt: reviewPrompt(
        untrustedText({ source: "model", field: "reply_body" }, bodyText),
        promptSources(args.gather.sources),
      ),
      maxOutputTokens: OUTPUT_TOKEN_LIMIT,
      abortSignal: AbortSignal.timeout(MODEL_TIMEOUT_MS),
    },
    {
      ...attribution,
      idempotencyKey: `${args.idempotencyKey}:review`,
      name: "reply-drafting.verify-grounding",
    },
  );

  return {
    bodyText,
    claims: reviewSchema.parse(review.output).claims.map((claim) => {
      const quote = claim.quote?.trim() ? claim.quote : null;

      return {
        text: claim.text,
        source:
          quote === null
            ? null
            : (args.gather.sources.find(
                (source) =>
                  source.ref === claim.sourceRef &&
                  source.facts.some((fact) => factHoldsQuote(fact, quote)),
              ) ?? null),
      };
    }),
  };
}
