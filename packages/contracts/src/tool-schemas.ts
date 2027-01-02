/**
 * Tool input schemas, plus result shapes that web or model code depends on.
 * The dispatcher parses with them and the web approval view derives its form
 * from them (`tool-fields.ts`).
 *
 * Numbers use `z.coerce.number()`: models often send `pull_number: "305"`.
 * The JSON schema the model sees is still `{type:"integer"}`.
 */

import { parseNoteCursor } from "./note-cursor";
import { parseThingCursor } from "./thing-cursor";
import { MATTER_STATUSES, NOTE_SUBJECTS, type MatterStatus, type NoteSubject } from "./note-kinds";
import { z } from "zod";
import {
  activateWorkflowInputSchema,
  authorWorkflowInputSchema,
  authorableWorkflowDefinitionSchema,
  workflowCapabilityDisplaySchema,
  workflowRequiredCapabilitySchema,
} from "./agent";
import {
  ARTIFACT_EDITS_MAX,
  ARTIFACT_SECTION_MAX_CHARS,
  artifactFormatSchema,
  artifactKindSchema,
  artifactPageSchema,
  artifactTextEditSchema,
} from "./artifacts";
import { contextSearchRequestSchema } from "./context-search";
import { isRecord } from "./guards";
import {
  canonicalizeGithubRepoFullName,
  OBJECT_STATE_CATEGORIES,
  type StateCategory,
} from "./integration-objects";
import { LOADABLE_INTEGRATION_SLUGS } from "./integrations/slugs";
import { safeJsonParse } from "./json";
import { mcpCallInput, mcpToolInspectInputSchema, mcpToolSearchInputSchema } from "./mcp";
import { restPassthroughRequestSchema } from "./passthrough";
import { STANDING_INSTRUCTION_CAPTURE_EFFECT_KINDS } from "./standing-instructions";
import { LIVE_TODO_STATUSES, TODO_STATUSES, todoSourceSchema } from "./todos";
import { triageCategorySchema } from "./triage";
import type { ToolName } from "./tools";
import type { SourceIdentity } from "./source-identity";
import { ACTIVITY_VERBS, type ActivityVerb } from "./user-model";

/** Zod's email check emits lookahead, which OpenAI rejects in tool parameters. */
const MODEL_TOOL_EMAIL_PATTERN =
  /^[A-Za-z0-9_'+-]+(?:\.[A-Za-z0-9_'+-]+)*@(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.)+[A-Za-z]{2,}$/;

/**
 * Input tolerance runs in two layers before strict validation:
 * 1. Dispatch `normalizeToolInputKeys`: lossless case and `_`/`-` key fixes for all tools.
 * 2. The per-tool preprocess wrappers in this file (aliases, blank fields, JSON-string
 *    arrays, scalar recipients).
 * `z.toJSONSchema(schema, { io: "input" })` unwraps them, so the model and the
 * approval view see only the canonical fields.
 */

/** Same canon as dispatch's `normalizeToolInputKeys`: lowercase, no `_` or `-`. */
export const canonicalParamKey = (key: string): string => key.toLowerCase().replace(/[_-]/g, "");

/** Accept `query` for `q` and the reverse: models mix up the two across tools. */
function withQueryAlias<S extends z.ZodType>(canonical: "q" | "query", schema: S) {
  const alias = canonical === "q" ? "query" : "q";

  return z.preprocess((value) => {
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- a `z.preprocess` callback on raw model input; the string arm is the alias check inside the owning schema.
    if (isRecord(value) && typeof value[alias] === "string") {
      const rest = { ...value };

      if (!(canonical in rest)) rest[canonical] = rest[alias];
      delete rest[alias];

      return rest;
    }

    return value;
  }, schema);
}

/**
 * Treat a blank string as omitted: models send `query: ""` to skip an optional
 * field. Wrapped at the object level, because a field-level preprocess would
 * mark the field required in the JSON schema. Do not use it on a required field.
 */
function blankFieldToOmitted<S extends z.ZodType>(fields: readonly string[], schema: S) {
  return z.preprocess((value) => {
    if (!isRecord(value)) return value;
    let next = value;

    for (const field of fields) {
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- a `z.preprocess` callback on raw model input; the string arm is the blank-field check inside the owning schema.
      if (typeof next[field] === "string" && next[field].trim() === "") {
        if (next === value) next = { ...value };
        delete next[field];
      }
    }

    return next;
  }, schema);
}

/**
 * Parse JSON-string arrays (`values: "[[\"a\"]]"`) into arrays. Models do this,
 * and a sheets call once failed four times, then claimed success. A string that
 * is not a JSON array is left for strict validation.
 */
export function coerceJsonArrayFields<S extends z.ZodType>(fields: readonly string[], schema: S) {
  return z.preprocess((value) => {
    if (!isRecord(value)) return value;
    let next = value;

    for (const field of fields) {
      const raw = next[field];

      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- a `z.preprocess` callback on raw model input; a non-string field goes to strict validation unchanged.
      if (typeof raw !== "string") continue;
      const trimmed = raw.trim();

      if (!trimmed.startsWith("[")) continue;

      // Malformed JSON parses to `null`, so the raw string goes on to strict validation.
      const parsed = safeJsonParse(trimmed);

      if (Array.isArray(parsed)) {
        if (next === value) next = { ...value };
        next[field] = parsed;
      }
    }

    return next;
  }, schema);
}

/* ── calendar ─────────────────────────────────────────────────────────── */

export const CALENDAR_RESPONSES = ["accepted", "declined", "tentative"] as const;

export type CalendarResponse = (typeof CALENDAR_RESPONSES)[number];

/** True when Google Calendar will notify external attendees. */
export function calendarCreateEventSendsInvitations(input: {
  readonly attendees?: readonly string[] | undefined;
}): boolean {
  return (input.attendees?.length ?? 0) > 0;
}

/* ── sheets ───────────────────────────────────────────────────────────── */

/** `null` is a blank cell. */
const cellValue = z.union([z.string(), z.number(), z.boolean(), z.null()]);

const cellGrid = z
  .array(z.array(cellValue))
  .min(1)
  .describe("Row-major grid of cell values. Each inner array is one row.");

const valueInputOption = z
  .enum(["RAW", "USER_ENTERED"])
  .default("USER_ENTERED")
  .describe(
    "How values are interpreted: RAW stores verbatim; USER_ENTERED parses formulas/dates as if typed in the UI.",
  );

const a1Range = z
  .string()
  .min(1)
  .max(500)
  .describe("A1 notation, e.g. `Sheet1!A1:C10` (or `Sheet1!A1` to anchor an append).");

const spreadsheetId = z.string().min(1).max(200).describe("The target spreadsheet's id.");

export const sheetsAppendValuesInput = coerceJsonArrayFields(
  ["values"],
  z
    .object({
      spreadsheetId,
      range: a1Range,
      values: cellGrid,
      valueInputOption,
    })
    .strict(),
);

/* ── contacts ─────────────────────────────────────────────────────────── */

/**
 * `saved` is the user's address book. `other` is Google's "Other contacts": people
 * the user emailed but never saved. The People API keeps them in separate collections.
 */
export const CONTACT_SOURCES = ["saved", "other"] as const;

export type ContactSource = (typeof CONTACT_SOURCES)[number];

/** People API caps a contact search page at 30. */
const CONTACTS_SEARCH_MAX_RESULTS = 30;

/** People API allows 1,000; a smaller page keeps the result inside the model budget. */
const CONTACTS_LIST_MAX_PAGE = 100;

const CONTACTS_LIST_DEFAULT_PAGE = 50;

export const contactsSearchInput = withQueryAlias(
  "query",
  z
    .object({
      query: z
        .string()
        .min(1)
        .max(200)
        .describe(
          "A name, email, or phone number (saved contacts also match an organization). Matches a prefix of each word, not a substring.",
        ),
      source: z
        .enum(["all", ...CONTACT_SOURCES])
        .default("all")
        .catch("all")
        .describe(
          "`saved` searches the address book, `other` searches people the user emailed but never saved, `all` searches both.",
        ),
      maxResults: z.coerce
        .number()
        .int()
        .min(1)
        .max(CONTACTS_SEARCH_MAX_RESULTS)
        .default(10)
        .catch(10)
        .describe(`Cap on results from each source (max ${CONTACTS_SEARCH_MAX_RESULTS}).`),
    })
    .strict(),
);

export const contactsListInput = z
  .object({
    source: z
      .enum(CONTACT_SOURCES)
      .default("saved")
      .catch("saved")
      .describe("`saved` lists the address book, `other` lists people the user emailed."),
    pageSize: z.coerce
      .number()
      .int()
      .min(1)
      .max(CONTACTS_LIST_MAX_PAGE)
      .default(CONTACTS_LIST_DEFAULT_PAGE)
      .catch(CONTACTS_LIST_DEFAULT_PAGE)
      .describe(`Contacts per page (max ${CONTACTS_LIST_MAX_PAGE}).`),
    pageToken: z
      .string()
      .optional()
      .describe(
        "Cursor from a previous page's nextPageToken. Send the same `source` and `pageSize` as that page.",
      ),
  })
  .strict();

export const contactsGetInput = z
  .object({
    resourceName: z
      .string()
      .regex(/^people\/c\d+$/, "A saved contact's resourceName, e.g. `people/c123`.")
      .describe(
        "A saved contact's `resourceName` (`people/…`) from integrations.contacts.search or integrations.contacts.list. Other contacts have no detail read.",
      ),
  })
  .strict();

/**
 * The shared REST passthrough request for every REST integration (ADR-0074).
 * Not `.strict()`: a write method should reach the read gate, which explains the rejection.
 */
export const restPassthroughInput = restPassthroughRequestSchema;

/* ── vercel ───────────────────────────────────────────────────────────── */

export const vercelListProjectsInput = z
  .object({
    limit: z.coerce.number().int().min(1).max(50).default(20).catch(20),
  })
  .strict();

export const vercelListDeploymentsInput = z
  .object({
    projectId: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe("Optional Vercel project id or name to scope deployments to."),
    limit: z.coerce.number().int().min(1).max(20).default(10).catch(10),
  })
  .strict();

export const vercelRedeployInput = z
  .object({
    deploymentId: z.string().min(1).max(200).describe("Id of the existing deployment to redeploy."),
    name: z
      .string()
      .min(1)
      .max(200)
      .describe("Project name the deployment belongs to (Vercel requires it on redeploy)."),
    target: z
      .enum(["production", "preview"])
      .optional()
      .describe("Deployment target. Omit to keep the original deployment's target."),
  })
  .strict();

/* ── system ───────────────────────────────────────────────────────────── */

export const searchToolsInput = z
  .object({
    query: z
      .string()
      .trim()
      .min(1)
      .max(240)
      .describe("Capability to find, such as 'read a calendar event' or an exact tool name."),
    limit: z.coerce.number().int().min(1).max(10).default(5).catch(5),
  })
  .strict();

export const loadToolInput = z
  .object({
    name: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .describe("Exact qualified tool name returned by search_tools."),
  })
  .strict();

export const currentTimeInput = z.object({}).strict();

export const authorWorkflowInput = coerceJsonArrayFields(
  ["capabilities", "assumptions", "externalEffects"],
  authorWorkflowInputSchema,
);

export const recoverWorkflowInput = z
  .object({
    workflowId: z.string().min(1).max(200),
    revisionId: z.string().min(1).max(200),
  })
  .strict();

// The model copies these names from the server's proposal, so the full tool-name
// enum is not repeated here. `activateWorkflowDefinition` still parses strictly.
const copiedWorkflowCapabilitySchema = workflowRequiredCapabilitySchema.extend({
  tool: z.string().min(1).max(200),
});

const copiedWorkflowDefinitionSchema = authorableWorkflowDefinitionSchema.extend({
  allowedTools: z.array(z.string().min(1).max(200)).max(100),
  requiredCapabilities: z.array(copiedWorkflowCapabilitySchema).max(50),
});

const copiedWorkflowCapabilityDisplaySchema = workflowCapabilityDisplaySchema.extend({
  tool: z.string().min(1).max(200),
});

export const activateWorkflowInput = coerceJsonArrayFields(
  ["resolvedAccounts", "resolvedCapabilities"],
  activateWorkflowInputSchema.extend({
    definition: copiedWorkflowDefinitionSchema,
    resolvedCapabilities: z.array(copiedWorkflowCapabilityDisplaySchema).meta({ readOnly: true }),
    authoringProposal: z.unknown().meta({ readOnly: true }),
  }),
);

const scratchKey = z.string().min(1).max(240);

export const readScratchInput = z.object({ key: scratchKey }).strict();

/** The prefix of a result handle id (`createId("rh")`). */
export const RESULT_HANDLE_PREFIX = "rh_";

/** ADR-0087: the read of a stored result. The handle is from a result or a transcript line. */
export const loadResultInput = z
  .object({ handle: z.string().startsWith(RESULT_HANDLE_PREFIX).max(64) })
  .strict();

/** `run`'s own source cap (`limits.maxSourceBytes`, 256 KiB). A longer script fails there anyway. */
export const CODE_RUN_MAX_SOURCE_CHARS = 256 * 1024;

/** ADR-0124: one read-only script. Its host functions are the read tools. */
export const codeRunInput = z
  .object({ source: z.string().min(1).max(CODE_RUN_MAX_SOURCE_CHARS) })
  .strict();

export const writeScratchInput = z
  .object({
    key: scratchKey,
    value: z.unknown(),
  })
  .strict();

export const promoteScratchInput = z
  .object({
    fromKey: scratchKey,
    toKey: scratchKey,
  })
  .strict();

export const readUserContextInput = coerceJsonArrayFields(
  ["include"],
  blankFieldToOmitted(
    ["query"],
    z
      .object({
        query: z
          .string()
          .trim()
          .min(1)
          .max(500)
          .optional()
          .describe(
            "Optional words to match against names and email addresses in the people section.",
          ),
        include: z
          .array(
            z.enum(["profile", "integrations", "facts", "preferences", "people", "recent_memory"]),
          )
          .max(6)
          .optional()
          .describe(
            "Optional section hints. The result is still bounded and may include adjacent context needed for provenance.",
          ),
        subjectEmail: z
          .string()
          .trim()
          .toLowerCase()
          .regex(MODEL_TOOL_EMAIL_PATTERN, "Invalid email address")
          .max(320)
          .optional()
          .describe("Optional exact email address for the people section."),
      })
      .strict(),
  ),
);

/**
 * The input of `system.read_chat_history` before the merge. Only `mergedToolCall` parses it
 * (run-surface.md decision 26).
 */
export const readChatHistoryInput = z
  .object({
    mode: z
      .enum(["search", "fetch"])
      .describe(
        "`search` runs a keyword lookup across this thread's messages; `fetch` pulls one item by id (a message from any of the user's threads, a tool call or an attachment from this thread).",
      ),
    query: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .optional()
      .describe("Required for `search`: the keyword query. Omit for `fetch`."),
    limit: z
      .number()
      .int()
      .min(1)
      .max(10)
      .default(5)
      .describe("`search` only: max results to return (1-10, default 5)."),
    kind: z
      .enum(["message", "tool_call", "attachment"])
      .optional()
      .describe("Required for `fetch`: which kind of item `id` refers to. Omit for `search`."),
    id: z
      .string()
      .trim()
      .min(1)
      .max(240)
      .optional()
      .describe("Required for `fetch`: the id of the message, tool call, or attachment."),
  })
  .strict()
  .refine((v) => v.mode !== "search" || v.query !== undefined, {
    message: "query is required when mode is 'search'",
    path: ["query"],
  })
  .refine((v) => v.mode !== "fetch" || (v.kind !== undefined && v.id !== undefined), {
    message: "kind and id are required when mode is 'fetch'",
    path: ["kind"],
  });

const instructionLine = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((s) => !/[\r\n]/.test(s), { message: "must be single-line" });

const instructionSenders = z.array(z.string().trim().toLowerCase().min(1).max(320)).min(1).max(50);

const instructionIds = z.array(z.string().min(1).max(100)).min(1).max(20).optional();

/**
 * A v2 standing instruction (ADR-0113). The tool saves it with no card (ADR-0130 decision 2),
 * and the reply states what it saved. Code mints the instruction id and builds the stored
 * targets; a domain must belong to one organization.
 */
export const rememberInput = coerceJsonArrayFields(
  ["targets", "senderFilter", "effects", "replaces", "coexistsWith"],
  z
    .object({
      kind: z.literal("standing_instruction").describe("Persist one standing instruction."),
      instructionId: z
        .string()
        .min(1)
        .max(100)
        .optional()
        .describe(
          "Set only to revise an instruction that `alfred.instructions.list` shows with schemaVersion 2. " +
            "The revision replaces every field below. Omit to store a new instruction.",
        ),
      expectedRevision: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe(
          "Required with `instructionId`: the `revision` that `alfred.instructions.list` shows for it. " +
            "If the instruction changed since then, nothing is stored.",
        ),
      phrasing: instructionLine(1_000).describe("The user's own words, verbatim."),
      directive: instructionLine(1_000).describe(
        "One resolved sentence that says what Alfred does, for later model readers.",
      ),
      scope: instructionLine(500)
        .optional()
        .describe(
          "Plain text for the class of mail the words name, for example 'stock, demat, and " +
            "registrar notices'. Triage matches it by meaning, so a new sender is covered. Omit " +
            "when the words name only senders.",
        ),
      targets: instructionSenders
        .optional()
        .describe(
          "Sender addresses or bare domains that the user's words NAME, each for the whole " +
            "sender. Never a list you chose from past mail: a class of mail goes in `scope`.",
        ),
      senderFilter: instructionSenders
        .optional()
        .describe(
          "Addresses or domains that the words name to narrow `scope` (both must hold). Needs " +
            "`scope`. Never matches alone.",
        ),
      effects: z
        .array(z.enum(STANDING_INSTRUCTION_CAPTURE_EFFECT_KINDS))
        .max(STANDING_INSTRUCTION_CAPTURE_EFFECT_KINDS.length)
        .describe(
          "Only the effects the words ask for. demote_urgent: urgent becomes action. " +
            "demote_demand: urgent and action become fyi. demote_meeting: meeting mail " +
            "becomes fyi. force_category: always `forceCategory`. block_todo_suggestion: no " +
            "todo. exclude_briefing_priority: not a briefing priority. block_reply_draft: no " +
            "proactive draft. Can be empty: the words then stay prose for later model readers. " +
            "'Always show X in the briefing' has no effect yet; keep it in the words.",
        ),
      forceCategory: triageCategorySchema
        .optional()
        .describe("The category for `force_category`. Required with it, else omit."),
      exceptionOf: z
        .string()
        .min(1)
        .max(100)
        .optional()
        .describe(
          "The `instructionId` of a broader active instruction that this one narrows, when the " +
            "words state an exception ('except its marketing mail').",
        ),
      replaces: instructionIds.describe(
        "The `instructionId`s of related instructions that the user chose to replace with this " +
          "one. They stop when this one is stored.",
      ),
      coexistsWith: instructionIds.describe(
        "The `instructionId`s of related instructions that the user chose to keep beside this " +
          "one. On mail that both match, the later write wins a conflict.",
      ),
      accountId: z
        .string()
        .trim()
        .max(200)
        .nullable()
        .optional()
        .describe(
          "Optional mailbox. Null or omitted means every connected mailbox. It bounds the " +
            "targets, the senderFilter, and the scope.",
        ),
    })
    .strict()
    .refine((v) => (v.instructionId === undefined) === (v.expectedRevision === undefined), {
      message: "expectedRevision is required with instructionId, and only with it",
      path: ["expectedRevision"],
    })
    .refine((v) => v.senderFilter === undefined || v.scope !== undefined, {
      message: "senderFilter needs a scope",
      path: ["senderFilter"],
    })
    .refine((v) => v.effects.includes("force_category") === (v.forceCategory !== undefined), {
      message: "forceCategory is required with force_category, and only with it",
      path: ["forceCategory"],
    })
    // An effect or an exception with nothing to match never applies, so it must name senders or a class.
    .refine(
      (v) =>
        (v.effects.length === 0 && v.exceptionOf === undefined) ||
        v.targets !== undefined ||
        v.scope !== undefined,
      {
        message:
          "effects and exceptionOf need targets or a scope; with neither, keep effects empty",
        path: ["effects"],
      },
    ),
);

/** No arguments. Returns a bounded newest-first page. */
export const listInstructionsInput = z.object({}).strict();

/**
 * Targets one row by `factId`, and every active row with the same words. Marks them
 * `rejected`, so it can be undone.
 */
export const forgetInstructionInput = z
  .object({
    factId: z
      .string()
      .min(1)
      .max(100)
      .describe("The `factId` of the instruction to remove, from `alfred.instructions.list`."),
    reason: z
      .string()
      .trim()
      .max(500)
      .optional()
      .describe("Short note on why it's being removed (audit only)."),
  })
  .strict();

/**
 * Change the words or the label, not the target: supersedes the rows. New words go to every
 * v1 row with the same words. A domain row takes no label and lists it in `droppedInputs`.
 */
export const editInstructionInput = z
  .object({
    factId: z
      .string()
      .min(1)
      .max(100)
      .describe("The `factId` of the instruction to reframe, from `alfred.instructions.list`."),
    directive: z
      .string()
      .trim()
      .max(1_000)
      .refine((s) => !/[\r\n]/.test(s), {
        message: "directive must be single-line",
      })
      .optional()
      .describe(
        "The new words of the instruction, as the user stated them. Triage and the briefing " +
          "read these words. They replace the phrasing of each row with the same words, and the " +
          "directive of each address row. Omit to leave unchanged.",
      ),
    senderLabel: z
      .string()
      .trim()
      .max(200)
      .nullish()
      .describe(
        "New human display label for the sender. Omit to leave unchanged. A domain-target row " +
          "ignores it and reports it under `droppedInputs`.",
      ),
  })
  .strict();

/** `live` is {@link LIVE_TODO_STATUSES}. */
export const LIST_TODOS_STATUS_FILTERS = ["live", ...TODO_STATUSES] as const;

/** The hard cap on rows in one `alfred.todos.list` result. */
export const LIST_TODOS_MAX_LIMIT = 50;

/** The row count of one `alfred.todos.list` result when the model passes no `limit`. */
export const LIST_TODOS_DEFAULT_LIMIT = 20;

/** The hard cap on ids in one `alfred.todos.dismiss` call of kind `todo_ids`. */
export const RESOLVE_TODO_IDS_MAX = 50;

/** The todo ids of one `alfred.todos.dismiss` call of kind `todo_ids`. The task re-parses with it. */
export const resolveTodoIdsSchema = z
  .array(z.string().trim().min(1).max(100))
  .min(1)
  .max(RESOLVE_TODO_IDS_MAX);

export const listTodosInput = z
  .object({
    status: z
      .enum(LIST_TODOS_STATUS_FILTERS)
      .default("live")
      .describe(
        `\`live\` (default) returns the todos in the rail: ` +
          `${LIVE_TODO_STATUSES.map((status) => `\`${status}\``).join(" and ")}. Pass one ` +
          "status to read only that status, for example `done` or `dismissed`.",
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(LIST_TODOS_MAX_LIMIT)
      .default(LIST_TODOS_DEFAULT_LIMIT)
      .describe(
        `Maximum todos to return (1-${LIST_TODOS_MAX_LIMIT}, default ${LIST_TODOS_DEFAULT_LIMIT}), ` +
          "most recently changed first.",
      ),
  })
  .strict();

/**
 * One object with `kind` as the discriminant, because a top-level union serializes to a
 * typeless `oneOf`. `gmail_sender` matches by sender, thread, or account; `todo_ids` names
 * the todos. The refinements keep each kind to its own fields.
 */
export const resolveTodoInput = coerceJsonArrayFields(
  ["todoIds"],
  z
    .object({
      kind: z
        .enum(["gmail_sender", "todo_ids"])
        .describe(
          "`gmail_sender`: the live todos from the Gmail threads of a sender, a thread, or an " +
            "account. `todo_ids`: the exact todos in `todoIds`.",
        ),
      todoIds: resolveTodoIdsSchema
        .optional()
        .describe(
          `Required for \`todo_ids\`, invalid for \`gmail_sender\`: the ids of the todos to ` +
            `dismiss (1-${RESOLVE_TODO_IDS_MAX}). An id that is not a live todo of the user is ` +
            "reported under `skipped` and is not changed.",
        ),
      senderEmail: z
        .string()
        .trim()
        .toLowerCase()
        .max(320)
        .optional()
        .describe(
          "`gmail_sender` only. Resolved sender email. If unresolved, omit it and provide " +
            "sourceThreadId if known.",
        ),
      sourceThreadId: z
        .string()
        .trim()
        .max(512)
        .optional()
        .describe("`gmail_sender` only. Optional Gmail thread id to resolve exactly."),
      accountId: z
        .string()
        .trim()
        .max(200)
        .nullable()
        .optional()
        .describe(
          "`gmail_sender` only. Optional account scope. Null or omitted means match across " +
            "accounts.",
        ),
      reason: z
        .string()
        .trim()
        .max(1_000)
        .optional()
        .describe("Short audit reason for why the todo is being dismissed."),
    })
    .strict()
    .refine((v) => v.kind !== "todo_ids" || v.todoIds !== undefined, {
      message: "todoIds is required when kind is 'todo_ids'",
      path: ["todoIds"],
    })
    .refine((v) => v.kind !== "gmail_sender" || v.todoIds === undefined, {
      message: "todoIds is only for kind 'todo_ids'",
      path: ["todoIds"],
    })
    .refine(
      (v) =>
        v.kind !== "todo_ids" ||
        (v.senderEmail === undefined && v.sourceThreadId === undefined && v.accountId == null),
      {
        message: "kind 'todo_ids' takes no senderEmail, sourceThreadId, or accountId",
        path: ["kind"],
      },
    ),
);

export const webSearchInput = z
  .object({
    query: z
      .string()
      .min(1)
      .max(1_000)
      .describe(
        "A focused natural-language question to look up on the live web. Phrase it as the thing you want to know, not a bag of keywords. It goes to a search engine, so it names only the subject (a public person, company, product, event, or URL), not the reason for the search or private context.",
      ),
  })
  .strict();

export const fetchUrlInput = z
  .object({
    url: z
      .string()
      .trim()
      .min(1)
      .max(2_048)
      // Shape only. The scheme and host safety checks run in the server handler (ADR-0071).
      // `.check(z.url())` is the check that the deprecated `.url()` added, after `.trim()`.
      .check(z.url())
      .refine((u) => /^https?:\/\//i.test(u), {
        message: "url must be an http(s) URL.",
      })
      .describe(
        "The exact http(s) URL to read. Use this when you already hold a link (from the user, from read_user_context, or from a prior tool result) and want its page contents — prefer it over integrations.web.search, which discovers sources for a question rather than reading a known page.",
      ),
  })
  .strict();

/**
 * The input of `system.corpus_search` before the merge. Only `mergedToolCall` parses it
 * (run-surface.md decision 26).
 */
export const corpusSearchInput = z
  .object({
    query: z
      .string()
      .min(1)
      .max(1_000)
      .describe(
        "A focused natural-language question or phrase to find in the user's ingested documents. Phrase it as the information you want, the way it would appear in the document.",
      ),
  })
  .strict();

/**
 * The input of `system.search_context` before the merge (ADR-0101). Only `mergedToolCall` parses
 * it (run-surface.md decision 26).
 */
export const searchContextInput = coerceJsonArrayFields(
  ["objects"],
  contextSearchRequestSchema
    .omit({ userId: true, expand: true, maxSourceCost: true, source: true })
    .strict(),
);

export const PRIOR_BRIEFINGS_DEFAULT_LIMIT = 5;

export const PRIOR_BRIEFINGS_MAX_LIMIT = 10;

const NOTES_DEFAULT_LIMIT = 10;

const NOTES_MAX_LIMIT = 30;

/**
 * The longest search text for the Notes. Each word of it can match, so a longer text, such as a
 * pasted mail, matches almost every Note and gives a large query. A name or a topic is much shorter.
 */
const NOTES_QUERY_MAX_CHARS = 500;

const notesPageShape = {
  limit: z.coerce.number().int().min(1).max(NOTES_MAX_LIMIT).default(NOTES_DEFAULT_LIMIT),
  /** The id of a Note version, which `createId("notev")` makes. */
  cursor: z
    .string()
    .regex(/^notev_[0-9a-z]{12}$/, { error: "not a Notes cursor" })
    .optional()
    .describe("The `next` of the previous page. Send it with the same other fields."),
};

export const listNotesInputSchema = z.object({
  kind: z.enum(NOTE_SUBJECTS).optional().describe("Omit it to read every kind."),
  matterStatus: z
    .enum(MATTER_STATUSES)
    .optional()
    .describe("Only matters have a status, so this gives matters only."),
  ...notesPageShape,
});

export type ListNotesInput = z.infer<typeof listNotesInputSchema>;

export const findNotesInputSchema = z.object({
  query: z
    .string()
    .trim()
    .min(1)
    .max(NOTES_QUERY_MAX_CHARS)
    .describe("Names or words. A Note with any of them matches."),
  ...notesPageShape,
});

export type FindNotesInput = z.infer<typeof findNotesInputSchema>;

export const getNoteInputSchema = z.object({
  ref: z.string().trim().min(1).describe("The `ref` of a Note, from a list or a search."),
  cursor: z
    .string()
    .refine((raw) => parseNoteCursor(raw) !== null, { error: "not a cursor of a Note" })
    .optional()
    .describe("The `next` of the previous page. Send it with the same `ref`."),
});

export type GetNoteInput = z.infer<typeof getNoteInputSchema>;

/**
 * Who stands behind a statement, in the words that the model reads. `unconfirmed` is weak evidence:
 * Alfred concluded it, and the user did not confirm it (memory.md section 3.4).
 */
export type NoteMark = "said_by_user" | "confirmed_by_user" | "unconfirmed";

/**
 * A Note in a list or a search: the statements that hold, with no citations. The index of each
 * Code Mode chat prints this type two times, so it stays small.
 */
export interface NoteOutput {
  ref: string;
  source: "notes";
  author: "alfred";
  /** When this version was written, as an ISO instant. */
  happenedAt: string;
  /** The same instant in the user's zone. */
  happenedAtLocal: string;
  kind: NoteSubject;
  title: string;
  /** The user's own names for it. */
  names: string[];
  /** The keys of a thing, with no domain. The full read gives the domain. */
  keys: string[];
  matterStatus: MatterStatus | null;
  /** The count of the statements that hold now. `statements` gives the first of them. */
  statementsCurrent: number;
  /** The count of the current statements that match a search. A list does not give it. */
  statementsMatched?: number;
  /**
   * In a search, the best match comes first. Then what the user said or confirmed, and the newest.
   * A start in the future means that the statement is not true yet. No date means unknown.
   */
  statements: Array<{
    id: string;
    text: string;
    mark: NoteMark;
    trueFrom?: string;
    trueUntil?: string;
  }>;
}

/**
 * One page of Notes. An unknown cursor has its own status, so it cannot look like the end of the
 * list. `next` is the cursor of the next page, or null on the last page.
 */
export type NotePage =
  | { status: "listed"; items: NoteOutput[]; next: string | null }
  | { status: "unknown_cursor"; message: string };

/** One end of a link, or one key of a thing. A null domain is the user's own scope. */
export interface ThingKeyOutput {
  domain: string | null;
  key: string;
}

/** An item that supports a statement, or the act that rejected it. A `user_edit` has a time and no id. */
export interface NoteCitationOutput {
  kind: string;
  id?: string;
  quote?: string;
  /** What the user did on the memory page. */
  action?: string;
  at?: string;
}

/**
 * One Note in full, but not a statement that the user told Alfred to forget. A `rejected` statement
 * is what the user said is not true. The active statements come first, then the others. In each of
 * the two groups, the newest comes first.
 */
export interface NoteDetailOutput extends Omit<
  NoteOutput,
  "statements" | "statementsCurrent" | "statementsMatched" | "keys"
> {
  keys: ThingKeyOutput[];
  /** The count of the statements on all the pages, with the ones that no longer hold. */
  statementsTotal: number;
  /** What a thing is. Null when a source owns the thing. */
  thingKind: string | null;
  /** `asked`: the user asked Alfred to watch the matter. `noticed`: Alfred saw it. */
  matterOrigin: "asked" | "noticed" | null;
  /** The user's own words for a matter. */
  matterWords: string | null;
  statements: Array<{
    id: string;
    text: string;
    mark: NoteMark;
    status: "active" | "superseded" | "retired" | "rejected";
    /** Absent when the user told Alfred to forget the statement that replaced it. */
    supersededBy?: string;
    retired?: { reason: string; at: string };
    /** The act of the user that rejected it. `citations` still support the old words. */
    rejection?: NoteCitationOutput;
    /** Null is unknown. */
    trueFrom: string | null;
    trueUntil: string | null;
    citations: NoteCitationOutput[];
    link?: { from: ThingKeyOutput; to: ThingKeyOutput; kind: string };
  }>;
}

/**
 * One page of the statements of a Note. `next` is the cursor of the next page, or null on the last
 * page. A Note that changed between two pages has its own status, so no page mixes two versions.
 */
export type GetNoteResult =
  | { status: "found"; note: NoteDetailOutput; next: string | null }
  | { status: "not_found" }
  | { status: "unknown_cursor"; message: string };

/** The most things on one page. `next` continues the list. */
const THINGS_MAX_LIMIT = 100;

const THINGS_DEFAULT_LIMIT = 20;

/** A `kind` of `alfred.things.kinds`. Open text, because the kinds are data (memory.md section 6.2). */
const thingWordSchema = z.string().trim().min(1).max(100);

/** Each input is strict: a filter that no reader applies must not give a wider result. */
export const matchThingsInputSchema = z
  .object({
    query: z
      .string()
      .trim()
      .min(1)
      .max(NOTES_QUERY_MAX_CHARS)
      .describe("A name, or the sentence that holds it."),
  })
  .strict();

export type MatchThingsInput = z.infer<typeof matchThingsInputSchema>;

export const thingKindsInputSchema = z.object({}).strict();

export const listThingsInputSchema = z
  .object({
    source: thingWordSchema.optional().describe("A `source` from `alfred.things.kinds`."),
    kind: thingWordSchema.optional().describe("A `kind` from `alfred.things.kinds`."),
    state: z.enum(OBJECT_STATE_CATEGORIES).optional(),
    repository: z
      .string()
      .trim()
      .max(200)
      .refine((name) => canonicalizeGithubRepoFullName(name) !== null, {
        error: "not `owner/repo`",
      })
      .optional()
      .describe("`owner/repo`"),
    limit: z.coerce.number().int().min(1).max(THINGS_MAX_LIMIT).default(THINGS_DEFAULT_LIMIT),
    cursor: z
      .string()
      .refine((raw) => parseThingCursor(raw) !== null, { error: "not a cursor of a list" })
      .optional()
      .describe("The `next` of the previous page. Send it with the same other fields."),
  })
  .strict();

export type ListThingsInput = z.infer<typeof listThingsInputSchema>;

export const getThingInputSchema = z
  .object({
    ref: z
      .string()
      .trim()
      .min(1)
      .max(2_048)
      .describe(
        "A `ref` from another call, or a key: a URL, `owner/repo`, `owner/repo#12`, a full sha.",
      ),
  })
  .strict();

export type GetThingInput = z.infer<typeof getThingInputSchema>;

/**
 * A thing (docs/theory/run-surface.md section 6). The ref is `source:kind:identity`. A source owns
 * the state of a `provider` thing. A `none` thing has no lifecycle, and its Note holds what Alfred
 * knows about it.
 */
export type ThingOutput = {
  ref: string;
  /** Who owns the thing. It is the first part of the ref. */
  source: string;
  kind: string;
  /** Text from the source, or the title of the Note. */
  name: string | null;
  /** The newest stored fact, or the time of the Note version. Not the time of a live read. */
  happenedAt: string | null;
} & (
  | {
      owner: "provider";
      author: "source";
      /** Null: Alfred stores no state for this kind, so read the source. */
      state: { category: StateCategory; native: string | null } | null;
      /** Who gave the newest fact. Null for a repository, which has no fact of its own. */
      factSource: string | null;
      repository?: string;
      url?: string;
    }
  | { owner: "none"; author: "alfred"; noteRef: string }
);

/** How many things of one source and kind exist, when a read gives only some of them. */
interface ThingCut {
  source: string;
  kind: string;
  total: number;
}

export interface ThingMatches {
  /**
   * `key`: the query holds a key or a number of the thing. `exact`: it holds the full name. `part`: the name holds the query. `similar`: a spelling
   * that is near.
   */
  items: Array<{
    match: "key" | "exact" | "part" | "similar";
    thing: ThingOutput;
    keys: ThingKeyOutput[];
  }>;
  cut: ThingCut[];
  /** What the stored facts cannot prove about a key in the query, and where to read it. */
  gaps?: string[];
}

export interface ThingKindLine {
  source: string;
  kind: string;
  count: number;
  /** The count that has a name. `alfred.things.match` finds the others by a key only. */
  named: number;
  newestFactAt: string | null;
}

/** One page. `total` counts every page, and `next` is null on the last one. */
export interface ThingList {
  items: ThingOutput[];
  total: number;
  next: string | null;
}

export type GetThingResult = (
  | {
      status: "found";
      thing: ThingOutput;
      /** Each one opens the thing. A key that things share gives `ambiguous`. */
      keys: ThingKeyOutput[];
      /** For a repository: the stored things in it. */
      holds?: Array<{ source: string; kind: string; state: StateCategory; count: number }>;
    }
  /** `total` counts every thing with the key. `candidates` gives only the first ones. */
  | { status: "ambiguous"; candidates: ThingOutput[]; total: number }
  | { status: "not_found" }
) & {
  /** What the stored facts cannot prove about the key, and where to read it. */
  gaps?: string[];
};

export const listOutputsInputSchema = z.object({
  kind: z.literal("briefing"),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(PRIOR_BRIEFINGS_MAX_LIMIT)
    .default(PRIOR_BRIEFINGS_DEFAULT_LIMIT),
});

export interface BriefingOutput {
  ref: string;
  source: "briefing";
  status: "sent" | "suppressed";
  author: "alfred";
  happenedAt: string;
  id: string;
  slot: string;
  briefingDate: string;
  runAt: string;
  subject: string | null;
  bodyText: string | null;
  /** Historical facts only. They do not establish present connection health. */
  connectionFactsAtRun: string[];
}

/**
 * The shape of a `before` cursor. A cursor is the id of an observation row, which
 * `createId("obs")` makes: the prefix, `_`, then 12 of `[0-9a-z]`.
 */
const activityCursorSchema = z
  .string()
  .regex(/^obs_[0-9a-z]{12}$/, { error: "not an activity cursor" });

/** Most activity lines that one `alfred.activity.list` call returns. */
const ACTIVITY_PAGE_MAX = 25;

/** The activity lines that one `alfred.activity.list` call returns when it names no limit. */
const ACTIVITY_PAGE_DEFAULT = 10;

export const listActivityInputSchema = z.object({
  since: z.iso.datetime({ offset: true }).optional(),
  until: z.iso.datetime({ offset: true }).optional(),
  actor: z
    .enum(["user", "other", "any"])
    .default("any")
    .describe("Whose acts to return: the user's, other people's, or both. Defaults to any."),
  verb: z.enum(ACTIVITY_VERBS).optional().describe("Return only acts with this verb."),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(ACTIVITY_PAGE_MAX)
    .default(ACTIVITY_PAGE_DEFAULT)
    .describe(
      `Max acts to return, newest first. Defaults to ${ACTIVITY_PAGE_DEFAULT}, at most ${ACTIVITY_PAGE_MAX}.`,
    ),
  before: activityCursorSchema
    .optional()
    .describe(
      "The before value of the previous result. Send it with the same actor and verb to get the next older acts. Omit it to get the newest acts.",
    ),
});

/** The count of acts in a window, by actor kind and verb. */
export interface ActivityCounts {
  readonly user: Partial<Record<ActivityVerb, number>>;
  readonly other: Partial<Record<ActivityVerb, number>>;
  /** The rows with no verb or a verb that this build does not declare. No bucket counts them. */
  readonly unreadable: number;
}

/**
 * One act in the `alfred.activity.list` page. `actor` is `you` for the user, else the provider login.
 * `occurredAtLocal` is the same instant as wall-clock time in the user's zone, so the composer
 * does not convert a UTC time when it says when an act happened.
 */
export interface ActivityLine {
  readonly ref: string;
  readonly source: SourceIdentity;
  readonly author: "user" | "third_party";
  readonly happenedAt: string;
  readonly verb: ActivityVerb;
  readonly actor: string;
  readonly title: string | null;
  readonly url: string | null;
  readonly occurredAt: string;
  readonly occurredAtLocal: string;
}

/**
 * The `alfred.activity.list` result. One status for each state, so an unknown cursor cannot look like
 * the end of the list.
 *
 * - `listed`: `counts` covers the whole window, for all filters, so the composer can see the size
 *   of the record before it pages through it. `matched` is the count of acts that pass the filter.
 *   `items` holds one page of them, newest first, and `before` gets the next page.
 * - `unknown_cursor`: the `before` of the call names no activity row. Alfred read no page.
 */
export type ActivityList =
  | {
      readonly status: "listed";
      readonly deliveryWindow: { since: string; until: string };
      readonly coverage: readonly (
        | { source: SourceIdentity; state: "live" }
        | { source: SourceIdentity; state: "unavailable"; cause: string; reason: string }
      )[];
      readonly counts: ActivityCounts;
      readonly matched: number;
      readonly items: readonly ActivityLine[];
      /** The cursor of the next older page, or null when `items` holds the oldest matched act. */
      readonly before: string | null;
    }
  | { readonly status: "unknown_cursor" | "invalid_window"; readonly message: string };

/**
 * `alfred.record.find` input (run-surface.md decisions 9, 22, and 23): {@link contextSearchRequestSchema}
 * without `userId` and the server-owned budgets `expand` and `maxSourceCost`, with a `thread` filter.
 * `{ source: "chat", thread: "current" }` is the keyword search of this thread.
 */
export const recordFindInput = coerceJsonArrayFields(
  ["objects"],
  contextSearchRequestSchema
    .omit({ userId: true, expand: true, maxSourceCost: true })
    .extend({
      thread: z
        .string()
        .trim()
        .min(1)
        .max(120)
        .optional()
        .describe(
          'Only with `source: "chat"`: a keyword lookup across the messages of one thread, for an exact quote, identifier, tool outcome, or attachment detail that a summary lost. `current` is this conversation (live chat only); any other value is the id of a thread of the user. Omit it to search the past chats of every thread.',
        ),
    })
    .strict()
    .refine((v) => v.thread === undefined || v.source === "chat", {
      message: "thread needs source 'chat'",
      path: ["thread"],
    })
    .refine((v) => v.thread === undefined || (v.task === undefined && v.objects === undefined), {
      message: 'the thread search takes only query, limit, and source "chat"',
      path: ["thread"],
    })
    .describe(
      "One read of what came in: the user's ingested documents, past chats, memory, known work-object state, and live Drive files. Use it to assemble first-pass evidence, then drill into provider-specific tools for actions or exact records.",
    ),
);

export const recordGetInput = z
  .object({
    kind: z
      .enum(["message", "tool_call", "attachment", "document"])
      .describe(
        "A stored document (including mail and provider records), or a message, tool call, or attachment from the user's chats.",
      ),
    id: z
      .string()
      .trim()
      .min(1)
      .max(240)
      .describe(
        "The stable item id. For a document, use a document id or an Expand: document ref.",
      ),
  })
  .strict();

type RecordGetInput = z.infer<typeof recordGetInput>;

export type ChatRecordGetInput = Omit<RecordGetInput, "kind"> & {
  kind: Exclude<RecordGetInput["kind"], "document">;
};

export const suggestTodoInput = coerceJsonArrayFields(
  ["sources"],
  z
    .object({
      name: z.string().min(1).max(2_000).describe("Short imperative title for the commitment."),
      description: z
        .string()
        .max(20_000)
        .optional()
        .describe("Optional longer context for the todo."),
      assist: z
        .string()
        .max(20_000)
        .optional()
        .describe(
          "Optional tip on how to approach it. State honestly if you can't act on it (no permission / integration not connected). This is not execution.",
        ),
      sources: z
        .array(todoSourceSchema)
        .max(64)
        .optional()
        .describe(
          "Cross-source provenance: [{ provider, kind, id, url? }]. Include every channel this commitment spans so it dedups across surfaces.",
        ),
    })
    .strict(),
);

/* ── artifacts (ADR-0075) ─────────────────────────────────────────────── */

/** `spreadsheet` has no renderer yet, and the server mints `external_file` (#287). */
const authorableArtifactKindSchema = artifactKindSchema.exclude(["spreadsheet", "external_file"]);

/**
 * The model fills every field, so `{kind:"pages", markdown:""}` failed the
 * no-markdown refine and it shipped a document instead of a deck.
 * Blank strings mean omitted here.
 */
export const createArtifactInput = blankFieldToOmitted(
  ["markdown", "format"],
  z
    .object({
      title: z
        .string()
        .min(1)
        .max(200)
        .describe(
          "Short human title for the artifact, shown in the sidebar header and the chat card.",
        ),
      kind: authorableArtifactKindSchema.describe(
        "`document` for long-form prose (markdown), or `pages` for an ordered deck/PDF of full-bleed HTML pages.",
      ),
      format: artifactFormatSchema
        .optional()
        .describe(
          "Required when kind is `pages`: `slides` (16:9 deck) or `pdf` (portrait letter). Omit for `document`.",
        ),
      markdown: z
        .string()
        .max(ARTIFACT_SECTION_MAX_CHARS)
        .optional()
        .describe(
          "Opening section for a `document` (≤~1,800 words). Author the first section here, then continue with alfred.artifacts.append — each section renders in the sidebar as produced. Do NOT attempt the whole document in one call; a long body must be split into sections. Invalid for `pages` (add pages with alfred.artifacts.append).",
        ),
    })
    .strict()
    .refine((v) => (v.kind === "pages" ? v.format !== undefined : v.format === undefined), {
      message:
        "kind 'pages' needs format 'slides' or 'pdf'; kind 'document' takes no format. For a slide deck send {kind:'pages', format:'slides'} with no markdown, then add each slide with alfred.artifacts.append and a `page`.",
      path: ["format"],
    })
    .refine((v) => !(v.kind === "pages" && v.markdown !== undefined), {
      message:
        "kind 'pages' takes no markdown. Send {kind:'pages', format:'slides'|'pdf'} with markdown omitted or empty, then add each page with alfred.artifacts.append and a `page`. markdown is only for kind 'document'.",
      path: ["markdown"],
    }),
);

/** The input of `system.append_artifact_page` before the merge (run-surface.md decision 26). */
export const appendArtifactPageInput = z
  .object({
    artifactId: z.string().min(1),
    title: z.string().max(200),
    html: z.string().max(200_000),
  })
  .strict();

/** The input of `system.append_artifact_section` before the merge (run-surface.md decision 26). */
export const appendArtifactSectionInput = z
  .object({
    artifactId: z.string().min(1),
    markdown: z.string().min(1).max(ARTIFACT_SECTION_MAX_CHARS),
  })
  .strict();

const artifactPageInput = z
  .object({
    title: z
      .string()
      .max(200)
      .describe("Short page/slide title, shown on the thumbnail and chrome."),
    html: z
      .string()
      .max(200_000)
      .describe(
        "Body-level HTML for one page. Do not include <html>, <head>, <body>, <!doctype>, scripts, external links/CDNs, page geometry, body background, or font boilerplate; the renderer wraps it in the Alfred artifact shell. One call appends one page to the end; call again for each subsequent page.",
      ),
  })
  .strict();

/** A parsed `alfred.artifacts.append` input: a section or a page, never both, never neither. */
type AppendArtifactCall =
  | { artifactId: string; section: string; page?: undefined }
  | { artifactId: string; page: z.output<typeof artifactPageInput>; section?: undefined };

/**
 * `alfred.artifacts.append` input (run-surface.md decision 25): `section` for a `document`, or
 * `page` for a `pages` artifact. Exactly one of the two: the parse gives a union, so a reader that
 * checks one field has the other. The output has the keys of the input, so a saved output parses
 * again. The handler checks it against the medium of the artifact. A blank `section` beside a
 * `page` means none.
 */
export const appendArtifactInput = blankFieldToOmitted(
  ["section"],
  z
    .object({
      artifactId: z.string().min(1).describe("The artifactId returned by alfred.artifacts.create."),
      section: z
        .string()
        .min(1)
        .max(ARTIFACT_SECTION_MAX_CHARS)
        .optional()
        .describe(
          "For a `document` only: one section of markdown (≤~1,800 words), appended to the end of the document after a blank line. Write your own `##` headings. Split at block boundaries and keep each section self-contained — close every code fence and finish every list/table within the section, because the sidebar re-renders the whole document as each section arrives. Call again for each subsequent section; also use this to add to a document from an earlier turn.",
        ),
      page: artifactPageInput
        .optional()
        .describe("For a `pages` artifact only: one page, appended after the last page."),
    })
    .strict()
    .transform(({ artifactId, section, page }, ctx): AppendArtifactCall => {
      if (section !== undefined && page === undefined) return { artifactId, section };

      if (page !== undefined && section === undefined) return { artifactId, page };
      ctx.addIssue({
        code: "custom",
        message:
          "Send exactly one of section (for a document) or page (for a pages artifact), not both and not neither.",
        path: ["section"],
      });

      return z.NEVER;
    }),
);

export const updateArtifactInput = coerceJsonArrayFields(
  ["pages", "edits"],
  // A blank `markdown` beside `pages` means none.
  blankFieldToOmitted(
    ["title", "markdown"],
    z
      .object({
        artifactId: z.string().min(1).describe("The artifactId to revise."),
        title: z.string().min(1).max(200).optional().describe("New title (rename only)."),
        markdown: z
          .string()
          .max(500_000)
          .optional()
          .describe("Full replacement markdown for a `document` artifact."),
        pages: z
          .array(artifactPageSchema)
          .max(100)
          .optional()
          .describe(
            "Full replacement page list for a `pages` artifact. Send every page you want kept — this replaces the whole set. To merely add a page, prefer alfred.artifacts.append.",
          ),
        edits: z
          .array(artifactTextEditSchema)
          .min(1)
          .max(ARTIFACT_EDITS_MAX)
          .optional()
          .describe(
            "Targeted exact-match edits, applied in order and saved together as one version. Each oldString must be raw text (not its JSON-escaped form) that occurs exactly once in the current body as it stands after the edits before it; for a deck, across all page HTML. Include enough surrounding text to make it unique. Needs no baseContentHash.",
          ),
        baseContentHash: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .optional()
          .describe(
            "Required for cross-turn markdown/pages replacement. Copy it exactly from a complete artifact reference. Omit for rename-only edits, `edits`, or content created earlier in this same run.",
          ),
      })
      .strict()
      .refine(
        (v) =>
          v.title !== undefined ||
          v.markdown !== undefined ||
          v.pages !== undefined ||
          v.edits !== undefined,
        { message: "provide at least one of title, markdown, pages, or edits" },
      )
      .refine(
        (v) => [v.markdown, v.pages, v.edits].filter((field) => field !== undefined).length <= 1,
        {
          message:
            "markdown, pages, and edits are mutually exclusive (send targeted edits, or one full replacement)",
        },
      ),
  ),
);

/** One table for the schema bounds and the prose that quotes them. */
export const ASK_USER_LIMITS = {
  questions: { min: 1, max: 4 },
  /** More than four is too open for a card (#1019). */
  options: { min: 2, max: 4 },
  /**
   * The card caps its textarea here: it re-parses the draft on every keystroke,
   * and a longer paste would swap the card for a raw-JSON editor.
   */
  customAnswer: { max: 4_000 },
} as const;

const askUserOptionSchema = z
  .object({
    label: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .describe("Short option text, one to five words. The answer carries this exact label."),
    description: z
      .string()
      .trim()
      .max(400)
      .describe("What choosing this option means or implies for the task."),
  })
  .strict();

export const askUserQuestionSchema = z
  .object({
    question: z
      .string()
      .trim()
      .min(1)
      .max(1_000)
      .describe("The complete question, phrased to the user, ending with a question mark."),
    header: z
      .string()
      .trim()
      .min(1)
      .max(24)
      .describe(
        "Very short chip label for the question, at most 24 characters, e.g. 'Recipients'.",
      ),
    options: z
      .array(askUserOptionSchema)
      .min(ASK_USER_LIMITS.options.min)
      .max(ASK_USER_LIMITS.options.max)
      .describe(
        `${ASK_USER_LIMITS.options.min} to ${ASK_USER_LIMITS.options.max} distinct choices, the recommended one first.`,
      ),
    multiSelect: z
      .boolean()
      .default(false)
      .describe("True when the user may pick several options at once."),
  })
  .strict()
  // The label is the option's identity in answers and in the card, so duplicates
  // would toggle together. Reject them here, not in prose.
  .refine((v) => new Set(v.options.map((option) => option.label)).size === v.options.length, {
    message: "options must carry distinct labels",
    path: ["options"],
  });

export type AskUserQuestion = z.infer<typeof askUserQuestionSchema>;

/**
 * Answers in question order. `customAnswer` is not trimmed: the card re-parses
 * its draft on every keystroke, and a trim deleted each typed space.
 */
export const askUserAnswerSchema = z
  .object({
    selectedOptions: z.array(z.string().trim().min(1).max(120)).max(ASK_USER_LIMITS.options.max),
    customAnswer: z.string().max(ASK_USER_LIMITS.customAnswer.max).nullable(),
  })
  .strict();

export type AskUserAnswer = z.infer<typeof askUserAnswerSchema>;

/** The model's fields, unwrapped so each schema below adds its own wrapper and rules. */
const askUserFields = z.object({
  context: z
    .string()
    .trim()
    .max(4_000)
    .optional()
    .describe(
      "Optional short markdown paragraph that frames why you ask, shown above the questions.",
    ),
  questions: z
    .array(askUserQuestionSchema)
    .min(ASK_USER_LIMITS.questions.min)
    .max(ASK_USER_LIMITS.questions.max)
    .describe(
      `${ASK_USER_LIMITS.questions.min} to ${ASK_USER_LIMITS.questions.max} questions the user answers before the turn continues.`,
    ),
});

/** Written by the decision route, never by the model. */
const askUserAnswersField = z
  .array(askUserAnswerSchema)
  .optional()
  .describe("Filled by the user, never by the model. One entry per question, in the same order.");

/**
 * What the model may write (ADR-0099). No `answers` key, so it cannot answer
 * itself: an optional `answers` once read to the model as a field to fill.
 */
export const askUserModelInput = coerceJsonArrayFields(["questions"], askUserFields.strict());

export type AskUserModelInput = z.infer<typeof askUserModelInput>;

/** Shared, so the two schemas below differ only by the pairing rule. */
const askUserAnswerSheet = askUserFields.extend({ answers: askUserAnswersField }).strict();

/**
 * The runtime schema (ADR-0099). Accepts `answers`, which the decision route
 * writes into the decided input. No length rule on purpose: a stray `answers`
 * must reach the dispatcher's question arm, which names the right repair.
 */
export const askUserInput = coerceJsonArrayFields(["questions", "answers"], askUserAnswerSheet);

export type AskUserInput = z.infer<typeof askUserInput>;

/** Adds the pairing rule, so a wrong-length answer list is a 400 the card can show. */
export const askUserDecidedInput = coerceJsonArrayFields(
  ["questions", "answers"],
  askUserAnswerSheet.refine(
    (v) => v.answers === undefined || v.answers.length === v.questions.length,
    {
      message: "answers must carry exactly one entry per question",
      path: ["answers"],
    },
  ),
);

export type AskUserDecidedInput = z.infer<typeof askUserDecidedInput>;

/**
 * The dispatcher sets `dismissed` and `expired` without running the tool.
 * The tool sets `no_answers` when the row was approved with no edit.
 */
export const askUserUnansweredReasonSchema = z.enum(["dismissed", "expired", "no_answers"]);

export type AskUserUnansweredReason = z.infer<typeof askUserUnansweredReasonSchema>;

/** Shared by `execute` and the dispatcher's synthesized results. */
export const askUserResultSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("answered"),
    questions: z.array(askUserQuestionSchema),
    answers: z.array(askUserAnswerSchema),
  }),
  z.object({
    status: z.literal("unanswered"),
    reason: askUserUnansweredReasonSchema,
    questions: z.array(askUserQuestionSchema),
    message: z.string(),
  }),
]);

export type AskUserResult = z.infer<typeof askUserResultSchema>;

export type AskUserUnansweredResult = Extract<AskUserResult, { status: "unanswered" }>;

export const subAgentIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/, "subId may only contain letters, numbers, underscores, and dashes");

export const spawnSubAgentInput = coerceJsonArrayFields(
  ["allowedIntegrations"],
  z
    .object({
      subId: subAgentIdSchema,
      brief: z.string().min(1).max(8_000),
      allowedIntegrations: z.array(z.enum(LOADABLE_INTEGRATION_SLUGS)).default([]),
    })
    .strict(),
);

export type SpawnSubAgentInput = z.infer<typeof spawnSubAgentInput>;

/** The run binds the date, window and place. The model cannot redirect a refresh. */
export const briefingRefreshInput = z.object({}).strict();

/** By `ToolName`, so the web can find a schema without server code. Every name has a row. */
export const TOOL_INPUT_SCHEMAS = {
  "integrations.vercel.listProjects": vercelListProjectsInput,
  "integrations.vercel.listDeployments": vercelListDeploymentsInput,
  "integrations.vercel.redeploy": vercelRedeployInput,
  "integrations.vercel.request": restPassthroughInput,
  "integrations.sheets.appendValues": sheetsAppendValuesInput,
  "integrations.contacts.search": contactsSearchInput,
  "integrations.contacts.list": contactsListInput,
  "integrations.contacts.get": contactsGetInput,
  "system.search_tools": searchToolsInput,
  "system.load_tool": loadToolInput,
  "alfred.run.now": currentTimeInput,
  "alfred.workflows.draft": authorWorkflowInput,
  "alfred.workflows.recheck": recoverWorkflowInput,
  "alfred.workflows.activate": activateWorkflowInput,
  "system.read_user_context": readUserContextInput,
  "alfred.run.scratch.read": readScratchInput,
  "alfred.run.result": loadResultInput,
  "system.code_run": codeRunInput,
  "alfred.run.scratch.write": writeScratchInput,
  "alfred.run.scratch.promote": promoteScratchInput,
  "alfred.instructions.save": rememberInput,
  "alfred.instructions.list": listInstructionsInput,
  "alfred.instructions.retire": forgetInstructionInput,
  "alfred.instructions.edit": editInstructionInput,
  "alfred.todos.list": listTodosInput,
  "alfred.todos.dismiss": resolveTodoInput,
  "alfred.todos.suggest": suggestTodoInput,
  "integrations.web.search": webSearchInput,
  "integrations.web.fetch": fetchUrlInput,
  "integrations.calendar.refresh": briefingRefreshInput,
  "integrations.weather.forecast": briefingRefreshInput,
  "integrations.weather.warnings": briefingRefreshInput,
  "alfred.notes.find": findNotesInputSchema,
  "alfred.notes.get": getNoteInputSchema,
  "alfred.notes.list": listNotesInputSchema,
  "alfred.things.match": matchThingsInputSchema,
  "alfred.things.kinds": thingKindsInputSchema,
  "alfred.things.list": listThingsInputSchema,
  "alfred.things.get": getThingInputSchema,
  "alfred.outputs.list": listOutputsInputSchema,
  "alfred.activity.list": listActivityInputSchema,
  "alfred.record.find": recordFindInput,
  "alfred.record.get": recordGetInput,
  "alfred.artifacts.create": createArtifactInput,
  "alfred.artifacts.append": appendArtifactInput,
  "alfred.artifacts.update": updateArtifactInput,
  "alfred.run.ask": askUserInput,
  "alfred.run.agents.spawn": spawnSubAgentInput,
  "mcp.call": mcpCallInput,
  "mcp.list_tools": mcpToolSearchInputSchema,
  "mcp.inspect_tool": mcpToolInspectInputSchema,
} satisfies Record<ToolName, z.ZodType>;
