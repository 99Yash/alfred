import type {
  FeatureFlagId,
  IanaTimezone,
  IntegrationSlug,
  JsonObject,
  ToolName,
  AgentRunTrigger,
  CancellationFence,
  RunDeferReason,
  WakeCondition,
  WorkflowTrigger,
} from "@alfred/contracts";
import type { TranscriptMessage } from "@alfred/ai";
import type { UserSettings } from "@alfred/assistant/settings";
import type { DbRoot, DbTransaction } from "@alfred/db";
import type { z } from "zod";
import type { DecisionTraceFor, DecisionTraceKind, DecisionTraceOptions } from "./decision-traces";
import type { WorkflowClosure } from "./terminal-closure";

type MaybePromise<T> = T | Promise<T>;

/**
 * What a step returns. `blocked` ends the run on a readiness failure the user must fix;
 * `interrupt` parks it until the wake condition fires.
 * `N` is the workflow's step names; it defaults to `string`.
 */
export type StepResult<S, N extends string = string> =
  | { kind: "next"; state: S; nextStep: N; transcript?: TranscriptMessage[] }
  | {
      kind: "done";
      state: S;
      output?: unknown;
      /** One safe sentence for the run's history row (#561). */
      summary?: string;
      transcript?: TranscriptMessage[];
    }
  | { kind: "blocked"; state: S; output: unknown; transcript?: TranscriptMessage[] }
  | {
      kind: "defer";
      state: S;
      retryAt: Date;
      output?: unknown;
      /** Defaults to `retry_scheduled`. */
      reason?: RunDeferReason;
      transcript?: TranscriptMessage[];
    }
  | { kind: "interrupt"; state: S; wake: WakeCondition; transcript?: TranscriptMessage[] };

/** A step changes the run only through its return value. */
export interface StepContext<S> {
  runId: string;
  userId: string;
  /** Stable per attempt; forward it as the idempotency key of model and tool calls. */
  idempotencyKey: string;
  attempt: number;
  /**
   * The fence this step started under (#559b). Forward it untouched; dispatch refuses effects after
   * a cancel.
   */
  fence: CancellationFence;
  state: S;
  transcript: TranscriptMessage[];
  /**
   * Best-effort progress frame to the user's realtime channel (ADR-0005).
   * Never rejects: a publish fault goes to the process log and the frame is lost.
   * Strips poison and caps the text, so any string is safe to pass. Not a durable record.
   */
  log(message: string): Promise<void>;
  /**
   * Write a decision record to `agent_decision_traces` with this step's commit.
   * `decisionKey` separates decisions of one kind; a duplicate kind and key fails the step.
   * Dropped if the step throws.
   */
  trace<K extends DecisionTraceKind>(
    kind: K,
    record: DecisionTraceFor<K>,
    options?: DecisionTraceOptions,
  ): void;
}

export interface Step<S, N extends string = string> {
  /** Must stay stable across deploys. */
  id: N;
  /**
   * Heartbeat silence before a reclaim, in ms (ADR-0070 §1.4). Defaults to `STALE_RUN_LEASE_MS`.
   * Raise it for a long model call: a reclaim bumps `attempt`, so the model is called again at full
   * price.
   * The cost is slower recovery from a dead worker.
   */
  staleAfterMs?: number;
  run(ctx: StepContext<S>): Promise<StepResult<S, N>>;
}

/** What the three start hooks receive. `createRun` builds it one time per run. */
export interface WorkflowInput<M = unknown, I = unknown> {
  userId: string;
  trigger: AgentRunTrigger;
  brief?: string | undefined;
  /** The `metadataSchema` output when the workflow declares one; else the caller's object. */
  metadata: M;
  /** The `inputSchema` output when the workflow declares one; else the caller's value. */
  input: I;
}

export type AgentDbExecutor = DbRoot | DbTransaction;

interface WorkflowInitContext {
  db: AgentDbExecutor;
}

/** One due instant of a cron module, as `workflows.tick` claims it. */
export interface CronStartContext {
  userId: string;
  /** The newest instant of the row's schedule that is due. */
  scheduledFor: Date;
  now: Date;
  /** The zone in which the tick read the schedule. */
  timezone: IanaTimezone;
  /** The claim transaction. */
  exec: AgentDbExecutor;
}

/**
 * What a module adds to the generic cron dispatch (workflows.md §4). `workflows.tick` asks each
 * registered module the same questions, so it holds no slug.
 */
interface CronModuleHooks {
  /**
   * The Settings > Features flag that turns this workflow on and off. The flag is the only stored
   * choice of the user. `syncModuleSchedules` copies it to the row's `status`.
   */
  flag?: FeatureFlagId;
  /** The user's own schedule, in the user's zone. Absent: the schedule of `trigger`. */
  schedule?(userSettings: UserSettings): Promise<string>;
  /** The run's brief and input. `null` uses up the instant and starts no run. */
  start?(ctx: CronStartContext): Promise<{ brief?: string; input?: unknown } | null>;
}

/**
 * A registered workflow definition. `steps` is keyed by `N`, so `initialStep` and every `nextStep`
 * are type-checked.
 */
interface WorkflowDefinition<S, N extends string, M, I> {
  /** Stable across deploys; a resumed run looks the workflow up by it. */
  slug: string;
  /** Registered only so existing runs can finish; it cannot start new runs and is not seeded. */
  resumeOnly?: boolean | undefined;
  /**
   * An implicit workflow (workflows.md §3): the seeder gives it a row and a revision per user, and
   * keeps the row active. The user never sees it ({@link isUserVisibleWorkflow}) or pauses it.
   */
  implicit?: true | undefined;
  /**
   * Bursty background work, such as one run per inbound email. Its steps wait in the agent queue
   * behind the steps of every other run, so a burst does not delay a chat turn.
   */
  bulk?: boolean | undefined;
  name: string;
  description?: string;
  /**
   * The version of this module's prompts and steps. Raise it when a change alters what a run does.
   * The seeder hashes it with the seeded fields, so a new value mints a new built-in revision and
   * the runs after the deploy name it (workflows.md §4).
   */
  definitionVersion: number;
  /**
   * The prompt constants that this module sends to a model, and the step ids, go into the hash of
   * its built-in revision (owner, 2026-12-11). `pnpm check:builtin-revisions` fails when that hash
   * changes and `definitionVersion` does not increase, and when a seeded module leaves this unset.
   * A module that calls no model declares `[]`.
   */
  definitionPrompts?: readonly string[] | undefined;
  /** Shared tools authorized by this built-in revision before dispatch checks live availability. */
  definitionTools?: readonly ToolName[];
  /** Seeded into `workflows.trigger` for built-ins (ADR-0027). */
  trigger: WorkflowTrigger;
  /** Only for a module whose `trigger` is cron. */
  cron?: CronModuleHooks | undefined;
  /**
   * The retired module whose work this one took over. The History shows the old runs whose
   * persisted state contains `state`, and a paused old row turns this module's `cron.flag` off.
   */
  supersedes?: { slug: string; state: JsonObject } | undefined;
  /** An empty array means no limit beyond the user's connected integrations. */
  allowedIntegrations?: IntegrationSlug[];
  /** Throw to refuse the run. */
  initialState(input: WorkflowInput<M, I>): S;
  initialTranscript?(
    input: WorkflowInput<M, I>,
    context?: WorkflowInitContext,
  ): MaybePromise<TranscriptMessage[]>;
  initialStep: N;
  steps: { [K in N]: Step<S, N> & { id: K } };
  /** Validates and migrates persisted state before terminal hooks. */
  stateSchema?: z.ZodType<S>;
  /**
   * What the client is owed when the run ends outside a step body (backstop, unresolved step, or
   * cancel).
   * Chat-turn needs it or the streaming bubble hangs. Handle `failed` and `cancelled` apart:
   * a cancel must not show a retry. Make it idempotent; a throw is logged and swallowed.
   */
  closure: WorkflowClosure<S>;
  /**
   * At most one run per (user, key) that did not fail or get cancelled. A COMPLETED run still
   * holds the key ("already done"), so use this for once-only work. Failed and cancelled runs do
   * not count, so an outage is not a permanent lockout. The workflow owns the key, not the caller.
   */
  dedupKey?(input: WorkflowInput<M, I>): string | null;
  /**
   * At most one NON-TERMINAL run per (user, key). Any terminal run frees the key, so use this for
   * work the user may repeat but never in parallel. A conflicting insert raises 23505 on
   * `CONCURRENCY_RUN_INDEX`.
   */
  concurrencyKey?(input: WorkflowInput<M, I>): string | null;
}

/**
 * `createRun` parses the caller's `metadata` and `input` one time, before any hook runs, and a
 * failed parse inserts no run. A schema is required as soon as the hooks name a type for its value.
 */
type WorkflowSchemas<M, I> = ([unknown] extends [M]
  ? { metadataSchema?: z.ZodType<M> }
  : { metadataSchema: z.ZodType<M> }) &
  ([unknown] extends [I] ? { inputSchema?: z.ZodType<I> } : { inputSchema: z.ZodType<I> });

export type Workflow<
  S = unknown,
  N extends string = string,
  M = unknown,
  I = unknown,
> = WorkflowDefinition<S, N, M, I> & WorkflowSchemas<M, I>;

/** Built-ins register at server boot. */
const registry = new Map<string, Workflow<unknown>>();

export function registerRecipe<S, N extends string, M, I>(workflow: Workflow<S, N, M, I>): void {
  if (registry.has(workflow.slug)) {
    throw new Error(`[agent] workflow already registered: ${workflow.slug}`);
  }

  if (workflow.implicit && workflow.cron?.flag) {
    throw new Error(`[agent] implicit workflow ${workflow.slug} must not have a user toggle`);
  }

  registry.set(workflow.slug, workflow);
}

export function getWorkflow(slug: string): Workflow<unknown> | undefined {
  return registry.get(slug);
}

export function listWorkflows(): Workflow<unknown>[] {
  return [...registry.values()];
}

export function isInternalWorkflowSlug(slug: string): boolean {
  return slug.startsWith("__");
}

/**
 * False for a workflow that the user never sees: an internal slug, or the built-in row of an
 * implicit module (workflows.md §3). A row that the user wrote is visible with any public slug.
 */
export function isUserVisibleWorkflow(row: { slug: string; isBuiltin: boolean }): boolean {
  if (isInternalWorkflowSlug(row.slug)) return false;

  return !(row.isBuiltin && getWorkflow(row.slug)?.implicit);
}

/**
 * The seeder gives each such module a row and a revision per user: a public built-in, or an
 * implicit module (workflows.md §3). No row holds the others.
 */
export function isSeededWorkflow(workflow: Workflow<unknown>): boolean {
  return (
    !workflow.resumeOnly && (workflow.implicit === true || !isInternalWorkflowSlug(workflow.slug))
  );
}

/** The modules that the seeder gives a row and a revision: the public ones and the implicit ones. */
export function listSeededWorkflows(): Workflow<unknown>[] {
  return listWorkflows().filter(isSeededWorkflow);
}

export function listResumeOnlyWorkflows(): Workflow<unknown>[] {
  return listWorkflows().filter((workflow) => workflow.resumeOnly);
}

export function _resetRegistryForTests(): void {
  registry.clear();
}
