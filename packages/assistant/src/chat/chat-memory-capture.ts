import { chatPropositionSchema, toMessage } from "@alfred/contracts";
import { db } from "@alfred/db";
import { chatMessages, chatThreads } from "@alfred/db/schemas";
import { and, asc, eq, lt, lte, or } from "drizzle-orm";
import { z } from "zod";
import type { Workflow } from "@alfred/assistant/execution";
import {
  buildThreadTranscript,
  CHAT_EXTRACTION_PROMPTS,
  extractPropositionsFromThread,
  renderThreadTranscript,
  selectThreadTurns,
  type ThreadTranscript,
  type ThreadTurn,
} from "@alfred/assistant/knowledge";
import {
  CHAT_MEMORY_CAPTURE_WORKFLOW_SLUG,
  chatMemoryCaptureRunMetadataSchema,
} from "./idle-capture-queue";

/**
 * Extract tagged propositions from an idle chat thread (#398, D6/D9).
 * Writes nothing durable yet; see the TODO(#399) in `finalize`.
 */

const threadTurnSchema = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.string(),
});

const threadTranscriptSchema = z.object({
  turns: z.array(threadTurnSchema),
  truncated: z.boolean(),
}) satisfies z.ZodType<ThreadTranscript>;

const EMPTY_TRANSCRIPT: ThreadTranscript = { turns: [], truncated: false };

const stateSchema = z.object({
  mode: z.enum(["auto", "manual"]),
  threadId: z.string().min(1),
  captureAfterMessageId: z.string().min(1),
  /** Manual mode: skips the DB read. */
  manualTranscript: z.array(threadTurnSchema).optional(),
  /** Manual mode: skips the model. */
  manualPropositions: z.array(chatPropositionSchema).optional(),
  /**
   * The turns that fit the budget. `extract` renders them at the model call, so a resumed run
   * gets the current render. A run saved before #1949 has no turns, so `extract` loads them again.
   */
  transcript: threadTranscriptSchema.optional(),
  /**
   * The rendered turns, for a server from before #1949 that resumes this run in a deploy overlap.
   * This code does not read it. It goes when this workflow goes (ADR-0137).
   */
  transcriptText: z.string(),
  turnCount: z.number().int().nonnegative(),
  propositions: z.array(chatPropositionSchema),
  startedAt: z.string(),
});

type State = z.infer<typeof stateSchema>;

const inputSchema = z.object({
  mode: z.enum(["auto", "manual"]).default("auto"),
  manualTranscript: z.array(threadTurnSchema).optional(),
  manualPropositions: z.array(chatPropositionSchema).optional(),
});

export const chatMemoryCaptureWorkflow: Workflow<
  State,
  string,
  z.output<typeof chatMemoryCaptureRunMetadataSchema>,
  z.output<typeof inputSchema>
> = {
  slug: CHAT_MEMORY_CAPTURE_WORKFLOW_SLUG,
  name: "Chat memory capture",
  // Seeded per user and never shown, so each run names its revision (workflows.md §3, owner 2026-12-11).
  implicit: true,
  definitionVersion: 1,
  definitionPrompts: CHAT_EXTRACTION_PROMPTS,
  description:
    "End-of-thread extraction of crisp, tagged propositions from an idle chat thread (chat-mem v1, #398).",
  // Started by the idle debounce, not a cron or event.
  trigger: { kind: "manual" },
  initialStep: "load-transcript",
  stateSchema,
  closure: { kind: "none" },
  metadataSchema: chatMemoryCaptureRunMetadataSchema,
  inputSchema,

  initialState({ metadata: { threadId, captureAfterMessageId }, input: parsed }) {
    return {
      mode: parsed.mode,
      threadId,
      captureAfterMessageId,
      manualTranscript: parsed.manualTranscript,
      manualPropositions: parsed.manualPropositions,
      transcriptText: "",
      turnCount: 0,
      propositions: [],
      startedAt: new Date().toISOString(),
    };
  },

  // One capture per arming assistant message; a later turn still gets its own.
  dedupKey({ metadata: { threadId, captureAfterMessageId } }) {
    return `chat-memory:${threadId}:${captureAfterMessageId}`;
  },

  steps: {
    "load-transcript": {
      id: "load-transcript",
      async run(ctx) {
        if (ctx.state.mode === "manual" && ctx.state.manualTranscript) {
          const turns = ctx.state.manualTranscript;
          await ctx.log(`load-transcript (manual): ${turns.length} turn(s)`);

          return {
            kind: "next",
            state: {
              ...ctx.state,
              transcript: selectThreadTurns(turns),
              transcriptText: buildThreadTranscript(turns),
              turnCount: turns.length,
            },
            nextStep: "extract",
          };
        }

        // Re-check ownership before reading content.
        const [thread] = await db()
          .select({ id: chatThreads.id })
          .from(chatThreads)
          .where(and(eq(chatThreads.id, ctx.state.threadId), eq(chatThreads.userId, ctx.userId)))
          .limit(1);

        if (!thread) {
          await ctx.log(`load-transcript: thread ${ctx.state.threadId} not found for user`);

          return {
            kind: "next",
            state: { ...ctx.state, transcript: EMPTY_TRANSCRIPT, transcriptText: "", turnCount: 0 },
            nextStep: "extract",
          };
        }

        const [anchor] = await db()
          .select({ id: chatMessages.id, createdAt: chatMessages.createdAt })
          .from(chatMessages)
          .where(
            and(
              eq(chatMessages.id, ctx.state.captureAfterMessageId),
              eq(chatMessages.userId, ctx.userId),
              eq(chatMessages.threadId, ctx.state.threadId),
              eq(chatMessages.status, "complete"),
            ),
          )
          .limit(1);

        if (!anchor) {
          await ctx.log(
            `load-transcript: capture anchor ${ctx.state.captureAfterMessageId} not found for thread=${ctx.state.threadId}`,
          );

          return {
            kind: "next",
            state: { ...ctx.state, transcript: EMPTY_TRANSCRIPT, transcriptText: "", turnCount: 0 },
            nextStep: "extract",
          };
        }

        const rows = await db()
          .select({ role: chatMessages.role, content: chatMessages.content })
          .from(chatMessages)
          .where(
            and(
              eq(chatMessages.userId, ctx.userId),
              eq(chatMessages.threadId, ctx.state.threadId),
              eq(chatMessages.status, "complete"),
              or(
                lt(chatMessages.createdAt, anchor.createdAt),
                and(
                  eq(chatMessages.createdAt, anchor.createdAt),
                  lte(chatMessages.id, ctx.state.captureAfterMessageId),
                ),
              ),
            ),
          )
          .orderBy(asc(chatMessages.createdAt), asc(chatMessages.id));

        const turns: ThreadTurn[] = rows.map((r) => ({ role: r.role, content: r.content }));
        await ctx.log(`load-transcript: ${turns.length} turn(s)`);

        return {
          kind: "next",
          state: {
            ...ctx.state,
            transcript: selectThreadTurns(turns),
            transcriptText: buildThreadTranscript(turns),
            turnCount: turns.length,
          },
          nextStep: "extract",
        };
      },
    },

    extract: {
      id: "extract",
      // Wider than the 60s default, so a heartbeat lapse cannot reclaim a live call.
      staleAfterMs: 120_000,
      async run(ctx) {
        if (ctx.state.mode === "manual" && ctx.state.manualPropositions) {
          return {
            kind: "next",
            state: { ...ctx.state, propositions: ctx.state.manualPropositions },
            nextStep: "finalize",
          };
        }

        // A run saved before #1949 has only text rendered then, with assistant turns outside an
        // untrusted element. Load the turns again from the capture anchor.
        if (!ctx.state.transcript) {
          await ctx.log("extract: no saved turns; load the transcript again");

          return { kind: "next", state: ctx.state, nextStep: "load-transcript" };
        }

        const transcriptText = renderThreadTranscript(ctx.state.transcript);

        if (transcriptText.trim().length === 0) {
          return { kind: "next", state: { ...ctx.state, propositions: [] }, nextStep: "finalize" };
        }

        try {
          const propositions = await extractPropositionsFromThread({
            userId: ctx.userId,
            threadId: ctx.state.threadId,
            transcript: transcriptText,
            runId: ctx.runId,
            stepId: "extract",
            idempotencyKey: `${ctx.idempotencyKey}:${ctx.state.threadId}`,
          });

          return {
            kind: "next",
            state: { ...ctx.state, propositions },
            nextStep: "finalize",
          };
        } catch (err) {
          // Best-effort: land zero propositions. A later turn re-arms the debounce.
          await ctx.log(`extract failed for thread=${ctx.state.threadId}: ${toMessage(err)}`);

          return { kind: "next", state: { ...ctx.state, propositions: [] }, nextStep: "finalize" };
        }
      },
    },

    finalize: {
      id: "finalize",
      async run(ctx) {
        const { propositions, threadId, turnCount } = ctx.state;
        await ctx.log(
          `finalize: thread=${threadId} turns=${turnCount} propositions=${propositions.length}`,
        );

        // TODO(#399): write these to the observation log via `insertObservation` (ADR-0067).
        return {
          kind: "done",
          state: ctx.state,
          output: {
            threadId,
            turns: turnCount,
            propositionCount: propositions.length,
            propositions,
          },
        };
      },
    },
  },
};
