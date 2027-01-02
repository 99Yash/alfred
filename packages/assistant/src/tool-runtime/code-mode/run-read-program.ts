/**
 * Run one read-only Code Mode script (ADR-0124, ADR-0087 substrate).
 *
 * The deep module of the read path: a script, a table of host reads, and the limits go in. The
 * honest outcome and the host-side call ledger come out. Each `RunError` code maps to one named
 * outcome, so no failure reaches the model as a generic message. Dispatch owns the ledger, and the
 * host writes it here, so guest code cannot change it.
 */

import { getHostFunctionContext, run, RunError, type HostFunctions, type RunLimits } from "run";
import {
  isJsonObject,
  isRecord,
  sanitizeErrorMessage,
  toJsonValue,
  type ApprovalSetting,
  type IntegrationSlug,
  type JsonValue,
} from "@alfred/contracts";
import { CALL_DIRECTLY_FIX, type CredentialRepair, type Fix } from "@alfred/contracts/app-errors";
import { sha256Canonical } from "@alfred/db/hash";
import { logger } from "@alfred/logging";
import {
  HOST_READ_DELIVERY_MAX_BYTES,
  SCRIPT_FAILURE_MESSAGE_MAX_CHARS,
  SCRIPT_VALUE_MAX_BYTES,
  scriptReadTooLarge,
} from "./result-budget";
import { approvalCauseFact, type ApprovalCauseFact } from "../approval-rule";
import { connectNudgesFromFix } from "../internal/result-routing";
import type {
  HostCallEntry,
  HostCallLedger,
  HostCallSettlement,
  HostReadOutcome,
} from "../internal/registry";

/**
 * One host function: its guest path (`integrations.contacts.search`), and the read behind it or a host value.
 * A `read` is a nested dispatch: it has a ledger entry and waits for a read slot. A `value` is not
 * a read (for example `alfred.run.now()`): it has no dispatch, no ledger entry, and no slot.
 */
export type HostBinding = HostReadBinding | HostValueBinding;

interface HostReadBinding {
  /** `<group>.<name>`. The guest calls it as `group.name(...args)`. */
  path: string;
  /**
   * The old guest paths of the same function (run-surface.md decision 16). A run that resumes
   * after the deploy runs its script again, and that script calls the old paths. The index does
   * not list them, and the ledger records `path`.
   */
  legacyPaths?: readonly string[];
  /** `scriptSignal` aborts when the script has ended, so a read that waits does not send again. */
  read: (
    args: readonly unknown[],
    requestIndex: number,
    scriptSignal: AbortSignal,
  ) => Promise<HostReadOutcome>;
}

interface HostValueBinding {
  path: string;
  legacyPaths?: readonly string[];
  value: (args: readonly unknown[]) => JsonValue;
}

/** Every guest path of a binding: its path, then its old paths. */
function guestPaths(binding: HostBinding): readonly string[] {
  return [binding.path, ...(binding.legacyPaths ?? [])];
}

/**
 * Why a script did not complete. `script_error` covers an uncaught guest error and the memory
 * limit: `run` reports both as `RUN_USER_SOURCE_ERROR`, so the code cannot tell them apart.
 */
export type ReadProgramFailure =
  | "script_error"
  | "uncaught_read_failure"
  | "timeout"
  | "cpu_timeout"
  | "too_many_calls"
  | "source_too_large"
  | "result_too_large_or_not_json"
  | "unawaited_call"
  | "busy"
  | "internal";

export type ReadProgramOutcome =
  | { status: "completed"; value: JsonValue; ledger: readonly HostCallEntry[] }
  | {
      status: ReadProgramFailure;
      message: string;
      ledger: readonly HostCallEntry[];
    };

/**
 * The read path's limits. The wall clock stays under the 180 s chat turn ceiling. The result cap
 * is `run`'s 1 MiB: the staging row keeps the whole value, and the model reads a copy that the one
 * size rule bounds (ADR-0130 decision 5).
 *
 * `run` ends the whole script when its in-flight limit is reached, and a guest `catch` cannot
 * stop that (measured on run@2.1.13: the ninth of nine parallel reads ended the script). So
 * `run`'s in-flight limit equals the total, and the host queues reads instead
 * ({@link HOST_READS_IN_FLIGHT}).
 */
export const READ_PROGRAM_LIMITS = {
  timeoutMs: 90_000,
  cpuTimeoutMs: 10_000,
  memoryLimitBytes: 64 * 1024 * 1024,
  maxResultBytes: SCRIPT_VALUE_MAX_BYTES,
  // `run`'s default, stated here because the script alone gets it: the host adds the prelude.
  maxSourceBytes: 256 * 1024,
  maxBridgeRequests: 256,
  maxInFlightBridgeRequests: 256,
  // `run`'s default, stated here because the host's delivery cap must stay below it.
  maxHostFunctionOutputBytes: 4 * 1024 * 1024,
} as const satisfies RunLimits;

/** Host reads that dispatch at once. One `Promise.all` cannot open 32 dispatches; the rest wait. */
export const HOST_READS_IN_FLIGHT = 8;

export async function runReadProgram(args: {
  source: string;
  hosts: readonly HostBinding[];
  /** A replay can pin guest dates to the same instant as its clock binding. */
  now?: Date;
  /** Dispatch's ledger of this call. It freezes when `run` returns. */
  ledger: HostCallLedger;
  /** For the log line of an `internal` failure only. */
  runId: string;
  /** The caller's signal (#286). An abort closes the queue, so no queued read starts. */
  signal?: AbortSignal | undefined;
}): Promise<ReadProgramOutcome> {
  const slots = new HostReadSlots(HOST_READS_IN_FLIGHT);

  // After `run` returns, no queued read may start: the script that asked for it has ended.
  // A read in flight at that time stays `unfinished`: it runs to its own deadline, and the frozen
  // ledger ignores its late settlement. `slots.signal` stops only a second send of that read.
  const onAbort = args.signal ? () => slots.close() : undefined;

  if (args.signal && onAbort) args.signal.addEventListener("abort", onAbort, { once: true });

  return runScript(args, slots).finally(() => {
    if (args.signal && onAbort) args.signal.removeEventListener("abort", onAbort);
    slots.close();
  });
}

async function runScript(
  args: Parameters<typeof runReadProgram>[0],
  slots: HostReadSlots,
): Promise<ReadProgramOutcome> {
  const limits = READ_PROGRAM_LIMITS;
  // Outside the `try`: a bad host path is a boot fault, not a run outcome.
  const functions = hostFunctions(args.hosts, args.ledger, slots);

  // The prelude adds bytes, so the cap applies to the script alone, as it did before the paths.
  if (Buffer.byteLength(args.source, "utf8") > limits.maxSourceBytes) {
    return failure("source_too_large", "The script source is too long.", args.ledger.freeze());
  }

  const source = guestSource(args.source, args.hosts, args.now);

  try {
    const result = await run({
      source,
      hostFunctions: functions,
      limits: {
        ...limits,
        maxSourceBytes:
          limits.maxSourceBytes +
          Buffer.byteLength(source, "utf8") -
          Buffer.byteLength(args.source, "utf8"),
      },
    });

    const ledger = args.ledger.freeze();

    // No host function interrupts, so `run` can only complete.
    if (result.status !== "completed") {
      return failure("internal", "The script stopped on an interrupt.", ledger);
    }

    // `run-js-v1` carries `Date`, `Map`, and `undefined`; the model reads their JSON form.
    return { status: "completed", value: toJsonValue(result.value), ledger };
  } catch (error) {
    const ledger = args.ledger.freeze();

    if (RunError.isInstance(error)) return failureFromRunError(error, limits, ledger, args.runId);

    // A sandbox fault. Return it as an outcome, so the caller still writes the record of the
    // reads that ran (ADR-0124 amendment: failed runs keep a record too).
    logger.error(
      { err: error, event: "code_run_internal_failure", runId: args.runId },
      "Code Mode run threw outside the sandbox's error codes",
    );

    return failure("internal", "The sandbox failed. This is not a fault of the script.", ledger);
  }
}

/**
 * The one namespace of host functions. `run` accepts only `namespace.name`, and each name must be
 * an identifier, so a path such as `alfred.run.scratch.read` cannot be a host function. The host
 * puts each function here under {@link hostKey}, and {@link guestPrelude} builds the guest paths
 * from it.
 */
const SURFACE_HOST = "surfaceHost";

/** `alfred.todos.list` gives `alfred$todos$list`. A path segment never holds `$`. */
function hostKey(path: string): string {
  return path.replaceAll(".", "$");
}

/** Put each binding in the one namespace, each read wrapped by the ledger. */
function hostFunctions(
  bindings: readonly HostBinding[],
  ledger: HostCallLedger,
  slots: HostReadSlots,
): HostFunctions {
  const members = new Map<string, (...guestArgs: never[]) => Promise<JsonValue>>();

  for (const binding of bindings) {
    const member = hostMember(binding, ledger, slots);

    for (const path of guestPaths(binding)) {
      const key = hostKey(path);

      if (path.split(".").length < 2 || path.includes("$")) {
        throw new Error(`[code-mode] host path must be '<root>.<name>' with no '$': '${path}'`);
      }

      if (members.has(key)) throw new Error(`[code-mode] two host functions at '${path}'`);

      members.set(key, member);
    }
  }

  return { [SURFACE_HOST]: Object.fromEntries(members) };
}

/** The one host function of a binding. A read records its entry under the binding's `path`. */
function hostMember(
  binding: HostBinding,
  ledger: HostCallLedger,
  slots: HostReadSlots,
): (...guestArgs: never[]) => Promise<JsonValue> {
  if ("value" in binding) {
    const { value } = binding;

    return async (...guestArgs: unknown[]) => value(guestArgs);
  }

  return async (...guestArgs: unknown[]) => {
    // The entry exists from the request, also for a read that waits for a slot.
    const { requestIndex } = getHostFunctionContext();
    const settle = ledger.begin(requestIndex, binding.path);

    return slots.run(() => callHost(binding, guestArgs, requestIndex, slots.signal, settle));
  };
}

/** A node of the guest tree: a branch of named children, or a leaf that is one host path. */
type GuestNode =
  | { kind: "leaf"; path: string }
  | { kind: "branch"; children: Map<string, GuestNode> };

/**
 * The guest source that makes each path callable as written (`alfred.todos.list(...)`). Each
 * root is a frozen, read-only global, so a script cannot change a path, and a script that
 * declares a name of its own with the same name shadows it. `run` keeps the namespace of host
 * functions in the guest, and the guest cannot remove it. It holds only the same bindings, so it
 * gives a script no more reach than the paths.
 */
function guestPrelude(paths: readonly string[]): string {
  const roots = new Map<string, GuestNode>();

  for (const path of paths) {
    const [root, ...rest] = path.split(".");

    if (!root) continue;

    let parent = roots;

    for (const [index, segment] of [root, ...rest].entries()) {
      const isLeaf = index === rest.length;
      const existing = parent.get(segment);

      if (isLeaf) {
        if (existing) throw new Error(`[code-mode] host path '${path}' collides with another path`);
        parent.set(segment, { kind: "leaf", path });
        break;
      }

      if (existing?.kind === "leaf") {
        throw new Error(`[code-mode] host path '${path}' collides with '${existing.path}'`);
      }

      const branch: GuestNode = existing ?? { kind: "branch", children: new Map() };

      parent.set(segment, branch);
      parent = branch.children;
    }
  }

  const globals = [...roots]
    .map(
      ([name, node]) =>
        `Object.defineProperty(globalThis, ${JSON.stringify(name)}, { value: ${nodeSource(node)} });`,
    )
    .join(" ");

  return `(() => { const h = globalThis.${SURFACE_HOST}; ${globals} })();`;
}

/**
 * The source that `run` gets: the prelude, then the script in its own async function. The script's
 * own scope keeps its directives (`"use strict"`) and its own names (`const Object`) away from the
 * prelude, so the script runs as it did before the paths. `return` and `await` work the same in the
 * inner function. The prelude and the start of the function are on the first line with no line
 * break, so the line numbers of a guest error stay the same. The end is on its own line, so a
 * last-line comment cannot hide it.
 */
function guestSource(script: string, hosts: readonly HostBinding[], now?: Date): string {
  const prelude = guestPrelude(hosts.flatMap(guestPaths));

  // The sandbox freezes Date. A lexical binding preserves the native parser and explicit dates.
  const clock =
    now === undefined
      ? ""
      : `const Date = ((Native, instant) => {
    function FixedDate(...args) {
      if (!new.target) return new Native(instant).toString();
      return Reflect.construct(Native, args.length ? args : [instant], new.target);
    }
    FixedDate.prototype = Native.prototype;
    FixedDate.now = () => instant;
    return Object.setPrototypeOf(FixedDate, Native);
  })(globalThis.Date, ${now.getTime()});`;

  return `${prelude} ${clock} return await (async () => {${script}\n})();`;
}

function nodeSource(node: GuestNode): string {
  if (node.kind === "leaf") return `(...a) => h[${JSON.stringify(hostKey(node.path))}](...a)`;

  const members = [...node.children]
    .map(([name, child]) => `${JSON.stringify(name)}: ${nodeSource(child)}`)
    .join(", ");

  return `Object.freeze({ ${members} })`;
}

/**
 * A queue that runs at most `size` host reads at once, in arrival order. `close` ends the queue
 * when the script ends: each waiting read and each later request is refused, not started.
 */
class HostReadSlots {
  #free: number;
  readonly #ended = new AbortController();
  readonly #waiting: { start: () => void; refuse: (error: RunError) => void }[] = [];

  constructor(size: number) {
    this.#free = size;
  }

  /** Aborts on `close`: the script has ended. */
  get signal(): AbortSignal {
    return this.#ended.signal;
  }

  async run<T>(read: () => Promise<T>): Promise<T> {
    if (this.signal.aborted) throw scriptEnded();

    if (this.#free > 0) this.#free -= 1;
    else {
      await new Promise<void>((start, refuse) => this.#waiting.push({ start, refuse }));
    }

    try {
      return await read();
    } finally {
      // Hand the slot to the next waiter, or free it.
      const next = this.#waiting.shift();

      if (next) next.start();
      else this.#free += 1;
    }
  }

  close(): void {
    this.#ended.abort();

    for (const waiter of this.#waiting.splice(0)) waiter.refuse(scriptEnded());
  }
}

/** The guest never sees it: `run` has returned, and the read must not start. */
function scriptEnded(): RunError {
  return new RunError("The script ended before this read started.", "RUN_ABORTED");
}

async function callHost(
  binding: HostReadBinding,
  guestArgs: readonly unknown[],
  requestIndex: number,
  scriptSignal: AbortSignal,
  settle: (settlement: HostCallSettlement) => void,
): Promise<JsonValue> {
  let outcome: HostReadOutcome;

  try {
    outcome = await binding.read(guestArgs, requestIndex, scriptSignal);
  } catch (error) {
    // A dispatch fault, not a reader outcome. The record keeps the call as failed, with no
    // call facts. The guest gets "Host function failed." (measured on run@2.1.13).
    settle({
      kind: "failed",
      call: undefined,
      message: "The read failed inside the host.",
      evidence: undefined,
      contentHash: null,
      savedBytes: null,
    });
    throw error;
  }

  // Dispatch checks the cap before staging. Apply the same catalog failure to a fast-path
  // response or a replay of an older row. Only a saved row counts towards storage.
  let savedBytes = null;

  if (outcome.kind === "executed" && outcome.bytes > HOST_READ_DELIVERY_MAX_BYTES) {
    const error = scriptReadTooLarge(outcome.bytes);

    savedBytes = outcome.call.stagingId === null ? null : outcome.bytes;
    outcome = {
      kind: "refused",
      refusal: "output_too_large",
      recovery: { recovery: "catalog", error },
      call: outcome.call,
      message: error.message,
    };
  }

  if (outcome.kind === "refused") {
    const { refusal, recovery, call, message } = outcome;
    const error = recovery.recovery === "catalog" ? recovery.error : undefined;
    const approvalCause = recovery.recovery === "catalog" ? undefined : recovery.approvalCause;
    const connectNudges = error ? connectNudgesFromFix(error.fix) : [];
    const { fix, integration } = refusalFixOf(outcome);

    settle({
      kind: refusal,
      call,
      message,
      fix,
      ...(integration ? { integration } : {}),
      ...(error ? { code: error.code } : {}),
      evidence: undefined,
      contentHash: null,
      savedBytes,
      ...(approvalCause ? { approvalCause } : {}),
      ...(connectNudges.length ? { connectNudges } : {}),
    });

    return guestRefusal(outcome);
  }

  settle({
    kind:
      outcome.evidence?.coverage?.failed ||
      (isJsonObject(outcome.value) && outcome.value.ok === false)
        ? "tool_error"
        : "executed",
    call: outcome.call,
    message: undefined,
    evidence: outcome.evidence,
    connectNudges: outcome.connectNudges,
    // The value that the guest gets, whole and sanitized: no bound of Alfred's cut it (ADR-0124
    // amendment 2026-11-18 (b)). A provider's own cut stays in the evidence's coverage.
    contentHash: sha256Canonical(outcome.value),
    savedBytes: outcome.call.stagingId === null ? null : outcome.bytes,
  });

  return outcome.value;
}

/** The type that the guest reads from a refused host read: the value `guestRefusal` returns. */
type RefusedRead = Extract<HostReadOutcome, { kind: "refused" }>;

/**
 * The JSON form of one JSON-safe value: each name widens to `string`, so the printed declaration
 * stays small (`ToolName` alone is a union of every tool). The generator prints arrays as mutable,
 * as the bridge delivers them; the type keeps `readonly`, so the real facts stay assignable.
 */
type GuestValue<T> = T extends readonly (infer U)[]
  ? readonly GuestValue<U>[]
  : T extends object
    ? { -readonly [K in keyof T]: GuestValue<T[K]> }
    : T extends string
      ? string
      : T;

/** What `approvalCauseFact` puts on the wire, in the guest's forms. */
type GuestApprovalCause = GuestValue<ApprovalCauseFact>;

/**
 * The refusal that a script gets from a read that did not execute (run-surface.md \u00a74 rule 4).
 * `refused` is the catalog code of a read that failed, else the host refusal kind. `fix` is the
 * recovery, and the fields beside it are the details of that one fix; the host route, not the
 * failure, decides whether a card waits. The index prints this type
 * (`codegen/code-mode-guest-index.ts`), so the declaration cannot drift from {@link guestRefusal}
 * (ADR-0124 decision 3). The recovery states themselves each have one representation on
 * `HostReadRecovery`, which builds this value.
 */
export type GuestRefusal = {
  refused: string;
  fix: Fix["kind"];
  message: string;
  /** The target of a `connect` or `reconnect` fix, in the guest's forms. */
  integration?: GuestValue<IntegrationSlug>;
  /** The credential that a `reconnect` fix repairs. */
  repair?: GuestValue<CredentialRepair>;
  /** The delay that a `retry` fix asks for. */
  afterSeconds?: number;
  /** The settings that a `change_setting` fix turns on. */
  settings?: readonly GuestValue<ApprovalSetting>[];
  /** The facts of a card, when only a direct call can proceed (ADR-0130 amendment (c)). */
  approvalCause?: GuestApprovalCause;
};

/**
 * Only public facts cross the bridge. The ledger owns the offers even if the script drops them.
 * The index derives the guest's `Refusal` declaration from this return type.
 */
export function guestRefusal(outcome: RefusedRead): JsonValue {
  const { refusal, recovery, message } = outcome;
  const cause = recovery.recovery === "catalog" ? undefined : recovery.approvalCause;

  const base = {
    refused: recovery.recovery === "catalog" ? recovery.error.code : refusal,
    message,
    ...(cause ? { approvalCause: approvalCauseFact(cause) } : {}),
  };

  if (recovery.recovery === "catalog") {
    // Each fix keeps only its own details beside its kind: one recovery state, one representation.
    const { kind: fix, ...details } = recovery.error.fix;
    const value: GuestRefusal = { ...base, fix, ...details };

    return toJsonValue(value);
  }

  const { fix, integration } = refusalFixOf(outcome);

  const value: GuestRefusal = { ...base, fix, ...(integration ? { integration } : {}) };

  return toJsonValue(value);
}

/** The fix of one refused read, and the integration of a `connect` or `reconnect` fix. */
interface RefusalFix {
  fix: Fix["kind"];
  integration?: IntegrationSlug;
}

/**
 * The fix kind of one refused read. The ledger settles it, so the `code_run` result can name the
 * recovery of a refusal the script omits (harness.md decision 29). Keep in step with the catalog
 * arms of {@link guestRefusal}, which build the same fix with its details.
 */
function refusalFixOf(outcome: RefusedRead): RefusalFix {
  const { recovery, refusal } = outcome;

  if (recovery.recovery === "catalog") {
    const fix = recovery.error.fix;

    return { fix: fix.kind, ...("integration" in fix ? { integration: fix.integration } : {}) };
  }

  if (recovery.recovery === "direct") return { fix: CALL_DIRECTLY_FIX };

  // A host refusal: `invalid_input` can be corrected; the rest have no action.
  return { fix: refusal === "invalid_input" ? "correct_input" : "none" };
}

function failureFromRunError(
  error: RunError,
  limits: RunLimits,
  ledger: readonly HostCallEntry[],
  runId: string,
): ReadProgramOutcome {
  switch (error.code) {
    case "RUN_USER_SOURCE_ERROR":
      return failure(
        "script_error",
        `The script threw, or it used more than the ${mib(limits.memoryLimitBytes)} memory ` +
          `limit (the sandbox reports both the same way): ${error.message}`,
        ledger,
      );
    case "RUN_HOST_FUNCTION_ERROR":
      return failure(
        "uncaught_read_failure",
        `A read failed and the script did not catch it${lastHostFault(ledger)}. Wrap each call in ` +
          "try/catch and return what succeeded.",
        ledger,
      );
    case "RUN_TIMEOUT":
      return failure(
        "timeout",
        `The script ran longer than ${seconds(limits.timeoutMs)}. Make fewer reads, or split the job.`,
        ledger,
      );
    case "RUN_CPU_TIMEOUT":
      return failure(
        "cpu_timeout",
        `The script computed for longer than ${seconds(limits.cpuTimeoutMs)}, not counting reads.`,
        ledger,
      );
    case "RUN_BRIDGE_LIMIT":
      return failure("too_many_calls", bridgeLimitMessage(error, limits), ledger);
    case "RUN_SOURCE_TOO_LARGE":
      return failure("source_too_large", "The script source is too long.", ledger);
    case "RUN_SERIALIZATION_ERROR":
      return failure(
        "result_too_large_or_not_json",
        `The return value must be plain JSON data under ${kib(limits.maxResultBytes)}: ` +
          error.message,
        ledger,
      );
    case "RUN_DETACHED_BRIDGE_REQUEST":
      return failure(
        "unawaited_call",
        `A read was started and not awaited: ${error.message}`,
        ledger,
      );
    case "RUN_CONCURRENCY_LIMIT":
      return failure("busy", "The sandbox is busy. Try the same script again one time.", ledger);
    case "RUN_ABORTED":
    case "RUN_PROTOCOL_ERROR":
    default:
      logger.error(
        { err: error, event: "code_run_internal_failure", code: error.code, runId },
        "Code Mode run failed inside the sandbox",
      );

      return failure("internal", "The sandbox failed. This is not a fault of the script.", ledger);
  }
}

/** `run` uses one code for three limits. Its `details` names the limit that the script reached. */
function bridgeLimitMessage(error: RunError, limits: RunLimits): string {
  const has = (key: string) => isRecord(error.details) && key in error.details;

  if (has("maxBridgeRequests")) {
    return `The script made more than ${limits.maxBridgeRequests ?? "the allowed"} reads. Make fewer reads, or split the job.`;
  }

  if (has("maxInFlightBridgeRequests")) {
    return `The script had more than ${limits.maxInFlightBridgeRequests ?? "the allowed"} reads waiting at once.`;
  }

  return `One read's arguments or result was too large for the sandbox bridge: ${error.message}`;
}

function failure(
  status: ReadProgramFailure,
  message: string,
  ledger: readonly HostCallEntry[],
): ReadProgramOutcome {
  // A guest error message has no length limit of its own (ADR-0124: the result budget).
  return {
    status,
    message: sanitizeErrorMessage(message, SCRIPT_FAILURE_MESSAGE_MAX_CHARS),
    ledger,
  };
}

/** A refused read returned normally. Only a host fault can explain an uncaught host error. */
function lastHostFault(ledger: readonly HostCallEntry[]): string {
  const fault = ledger.findLast((entry) => entry.kind === "failed" && !entry.call);

  return fault ? ` (${fault.path} #${fault.index}: ${fault.kind})` : "";
}

const mib = (bytes: number | undefined) => `${Math.round((bytes ?? 0) / (1024 * 1024))} MiB`;

const kib = (bytes: number | undefined) => `${Math.round((bytes ?? 0) / 1024)} KiB`;

const seconds = (ms: number | undefined) => `${Math.round((ms ?? 0) / 1000)} s`;
