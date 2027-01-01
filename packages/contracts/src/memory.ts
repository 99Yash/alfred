import { z } from "zod";
import { isoDateTimeStringSchema } from "./iso-date-time";
import { jsonObjectSchema } from "./user-model";

/** The source of a `user_preferences` or `memory_chunks` row. A claim (`user_facts`) uses the claim fields below. */
export const memorySourceSchema = z.object({
  kind: z.enum(["document", "chunk", "tool_call", "cold_start", "user", "agent"]),
  id: z.string().optional(),
  meta: jsonObjectSchema.optional(),
});

export type MemorySource = z.infer<typeof memorySourceSchema>;

// ---------------------------------------------------------------------------
// Claims (ADR-0123, docs/theory/memory.md §3)
// ---------------------------------------------------------------------------

/** Who made the claim: the user said it, or the agent concluded it. */
export const CLAIM_AUTHORS = ["user", "agent"] as const;

export const claimAuthorSchema = z.enum(CLAIM_AUTHORS);

export type ClaimAuthor = z.infer<typeof claimAuthorSchema>;

/** The user's own act on a surface. `confirm` keeps the author of the claim; `create` and `edit` make a user claim. */
export const USER_EDIT_ACTIONS = ["create", "edit", "confirm"] as const;

export type UserEditAction = (typeof USER_EDIT_ACTIONS)[number];

export const chatMessageEvidenceSchema = z.object({
  kind: z.literal("chat_message"),
  /** A `chat_messages.id` of a user turn. */
  id: z.string().min(1),
});

export const userEditEvidenceSchema = z.object({
  kind: z.literal("user_edit"),
  surface: z.literal("memory_page"),
  action: z.enum(USER_EDIT_ACTIONS),
  /** ISO time of the act. */
  at: isoDateTimeStringSchema,
});

/**
 * The user's approval of the exact tool call that wrote the claim: the card showed its input, and
 * the user approved it (ADR-0115 `user_direct`, ADR-0123). The staging row records the approval.
 */
const toolApprovalEvidenceSchema = z.object({
  kind: z.literal("tool_approval"),
  /** An `action_stagings.id` that the user approved. */
  stagingId: z.string().min(1),
});

export const documentEvidenceSchema = z.object({
  kind: z.literal("document"),
  /** A `documents.id`. */
  id: z.string().min(1),
});

export const observationEvidenceSchema = z.object({
  kind: z.literal("observation"),
  /** An `observations.id`. */
  id: z.string().min(1),
});

/** A web page that the producer read. No text snapshot yet (memory step 5 adds it). */
const webPageEvidenceSchema = z.object({
  kind: z.literal("web_page"),
  url: z.string().min(1),
});

/** Evidence that only the user can give. A user claim cites at least one link of this kind. */
export const userClaimEvidenceSchema = z.discriminatedUnion("kind", [
  chatMessageEvidenceSchema,
  userEditEvidenceSchema,
  toolApprovalEvidenceSchema,
]);

export type UserClaimEvidence = z.infer<typeof userClaimEvidenceSchema>;

/**
 * The user's own act on the memory page. `at` is an ISO time. The server and the sync client share
 * it. `reject` is not in {@link USER_EDIT_ACTIONS}: it says that a statement is not true, so it is
 * never evidence for one (memory.md section 4.2).
 */
export function memoryPageEdit<const Action extends UserEditAction | "reject">(
  action: Action,
  at: string,
) {
  return { kind: "user_edit", surface: "memory_page", action, at } as const;
}

/** One link from a claim to an item in the raw record. */
export const claimEvidenceSchema = z.discriminatedUnion("kind", [
  chatMessageEvidenceSchema,
  userEditEvidenceSchema,
  toolApprovalEvidenceSchema,
  documentEvidenceSchema,
  observationEvidenceSchema,
  webPageEvidenceSchema,
]);

export type ClaimEvidence = z.infer<typeof claimEvidenceSchema>;

export type ClaimEvidenceKind = ClaimEvidence["kind"];

export const claimEvidenceListSchema = z.array(claimEvidenceSchema);

/** The pipeline that wrote a claim, the deployed commit, and the model. */
export const claimProducerSchema = z.object({
  /** For example `memory-extraction`, `alfred.instructions.save`, `memory-page`, `cold-start`. */
  pipeline: z.string().min(1),
  /** The agent run that wrote it, when one did. */
  runId: z.string().min(1).nullable(),
  /** Null when the writer could not know it (rows before ADR-0123, a local run). */
  commit: z.string().min(1).nullable(),
  /** Null when no model wrote the claim. */
  model: z.string().min(1).nullable(),
});

export type ClaimProducer = z.infer<typeof claimProducerSchema>;

/**
 * The provenance of one claim write. A user claim cites evidence that only the user can give, so
 * a mail, a page, or an activity event can never make a user claim (#1889). An agent claim is
 * never confirmed at write; only the user's own act confirms it (memory.md §9 Q6).
 */
export type ClaimProvenance =
  | {
      readonly author: "user";
      readonly evidence: readonly [UserClaimEvidence, ...ClaimEvidence[]];
      readonly producer: ClaimProducer;
    }
  | {
      readonly author: "agent";
      readonly evidence: readonly [ClaimEvidence, ...ClaimEvidence[]];
      readonly producer: ClaimProducer;
    };

/** The kinds of evidence that only the user gives. A user claim cites at least one. */
export const USER_CLAIM_EVIDENCE_KINDS = [
  "chat_message",
  "user_edit",
  "tool_approval",
] as const satisfies readonly UserClaimEvidence["kind"][];

function citesUser(evidence: readonly ClaimEvidence[]): boolean {
  return evidence.some((link) => userClaimEvidenceSchema.safeParse(link).success);
}

/** The provenance of a user claim: it cites at least one link that only the user gives. */
export const userClaimProvenanceSchema = z.object({
  author: z.literal("user"),
  evidence: claimEvidenceListSchema.min(1).refine(citesUser, {
    message: "a user claim cites a chat turn, a user edit, or a tool approval",
  }),
  producer: claimProducerSchema,
});

/**
 * The runtime contract of one claim write, as one record: the author, the evidence, and the
 * producer together. A user claim must cite evidence that only the user gives. The writer still
 * resolves the cited source and checks its authority (ADR-0115); this parse checks the shape.
 */
export const claimProvenanceSchema = z.discriminatedUnion("author", [
  userClaimProvenanceSchema,
  z.object({
    author: z.literal("agent"),
    evidence: claimEvidenceListSchema.min(1),
    producer: claimProducerSchema,
  }),
]);

/** The provenance of a claim that the user made: a chat turn or the user's own edit. */
export type UserClaimProvenance = Extract<ClaimProvenance, { author: "user" }>;

/** The label that a reader shows next to a claim that the user has not confirmed. */
export const UNCONFIRMED_CLAIM_LABEL = "agent-concluded, not confirmed by you";
