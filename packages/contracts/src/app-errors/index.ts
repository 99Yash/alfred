/**
 * The public failure catalog. Every failure that leaves its code (transcript,
 * client, `execute_error`) is minted here, so exception text never leaks (ADR-0070/0072).
 * Params are enums or numbers only, are parsed on every mint, and the message is branded.
 * Design: `docs/plans/typed-failures-v1.md`.
 */
import { z } from "zod";
import { isHttpError } from "../errors";
import { enumGuard, isRecord } from "../guards";
import { typedKeys } from "../records";
import type { ApprovalSetting } from "../approval-cause";
import { DIRECT_READ_ROUTE_REASON_TEXT, directReadRouteReasonSchema } from "../tools";
import {
  INTEGRATION_DISPLAY_NAMES,
  INTEGRATION_SLUGS,
  isIntegrationSlug,
  type IntegrationSlug,
} from "../integrations";
import { credentialRepairSchema, type CredentialRepair } from "./repair";

export {
  accountRepair,
  accountRepairTarget,
  accountRepairTargetSchema,
  repairCheckItemSchema,
  repairCheckRequestSchema,
  repairCheckResponseSchema,
  repairNeedKey,
  repairTargetKey,
  REPAIR_CHECK_MAX_ITEMS,
  REPAIR_STATES,
  type AccountRepairTarget,
  type CredentialRepair,
  type RepairCheckItem,
  type RepairCheckResponse,
  type RepairNeed,
  type RepairState,
  type RepairTarget,
} from "./repair";

const integrationSlug = z.enum(INTEGRATION_SLUGS);

/** How a human or the model can act on a failure. Consumers switch on `kind`. */
export type Fix =
  | { kind: "connect"; integration: IntegrationSlug }
  /**
   * `repair` names the credential and its need when the failure knows them (ADR-0138 amendment
   * 2026-12-07). The chat offers a repair only for a reconnect that has one.
   */
  | { kind: "reconnect"; integration: IntegrationSlug; repair?: CredentialRepair }
  | { kind: "retry"; afterSeconds?: number }
  | { kind: "correct_input" }
  /**
   * A script read cannot run, and only the direct tool call can. The script makes that call with
   * the same input (run-surface.md §4 rule 4).
   */
  | { kind: "call_directly" }
  | { kind: "start_new_thread" }
  /** A setting blocks the call. Each listed setting removes the block (ADR-0130 decision 4). */
  | { kind: "change_setting"; settings: readonly ApprovalSetting[] }
  | { kind: "none" };

/** The fix that names the direct tool call. One constant, so the catalog and Code Mode agree. */
export const CALL_DIRECTLY_FIX = "call_directly" satisfies Fix["kind"];

// A record, not an array, so a missing or an extra kind fails to compile.
const FIX_KIND_SET = {
  connect: true,
  reconnect: true,
  retry: true,
  correct_input: true,
  call_directly: true,
  start_new_thread: true,
  change_setting: true,
  none: true,
} satisfies Record<Fix["kind"], true>;

export const FIX_KINDS: readonly Fix["kind"][] = typedKeys(FIX_KIND_SET);

export const isFixKind = enumGuard(FIX_KINDS);

/** No `z.string()`: free text must not reach the transcript through a template. */
type ClosedParamSchema =
  | z.ZodEnum
  | z.ZodNumber
  | z.ZodOptional<z.ZodEnum>
  | z.ZodOptional<z.ZodNumber>;

type ClosedParamsSchema = z.ZodObject<Record<string, ClosedParamSchema>>;

type RenderedParams = Record<string, string | number>;

interface Rendered {
  readonly params: RenderedParams;
  readonly message: string;
  readonly fix: Fix;
}

interface StaticEntry {
  readonly message: string;
  /** The cause a developer reads; never shown to the user or the model. */
  readonly why: string;
  readonly fix: Fix;
}

/** Built only by `withParams`, so one schema both validates and types the params. */
interface ParamEntry<S extends ClosedParamsSchema = ClosedParamsSchema> {
  readonly params: S;
  readonly why: string;
  /** `undefined` when `params` fail the schema. */
  readonly render: (params: unknown) => Rendered | undefined;
}

type CatalogEntry = StaticEntry | ParamEntry;

function withParams<S extends ClosedParamsSchema>(
  params: S,
  entry: {
    readonly message: (params: z.output<S>) => string;
    readonly why: string;
    readonly fix: (params: z.output<S>) => Fix;
  },
): ParamEntry<S> {
  return {
    params,
    why: entry.why,
    render(raw) {
      const parsed = params.safeParse(raw);

      if (!parsed.success) return undefined;

      return {
        params: definedParams(parsed.data),
        message: entry.message(parsed.data),
        fix: entry.fix(parsed.data),
      };
    },
  };
}

/** Drop absent optional params so the result is clean JSON. */
function definedParams(parsed: z.output<ClosedParamsSchema>) {
  return Object.fromEntries(
    Object.entries(parsed).filter(
      (entry): entry is [string, string | number] => entry[1] !== undefined,
    ),
  );
}

function defineFailureCatalog<const C extends Record<string, CatalogEntry>>(catalog: C): C {
  return catalog;
}

const integrationParams = z.object({ integration: integrationSlug });

type IntegrationParams = z.output<typeof integrationParams>;

function label(integration: IntegrationSlug): string {
  return INTEGRATION_DISPLAY_NAMES[integration];
}

const reconnect = ({ integration }: IntegrationParams): Fix => ({ kind: "reconnect", integration });

export const APP_ERROR_REGISTRY = defineFailureCatalog({
  artifact_create_failed: {
    message: "Saving the artifact failed; nothing was created.",
    why: "The artifact insert or its file write threw before commit.",
    fix: { kind: "retry" },
  },
  account_read_failed: withParams(integrationParams, {
    message: ({ integration }) => `A connected ${label(integration)} account could not be read.`,
    why: "One credential's provider call failed while a sibling credential may still answer.",
    fix: reconnect,
  }),
  integration_unavailable: withParams(integrationParams, {
    message: ({ integration }) =>
      `${label(integration)} could not be read from any connected account.`,
    why: "Every connected credential for this integration failed the same read.",
    fix: reconnect,
  }),
  connection_required: withParams(integrationParams, {
    message: ({ integration }) => `${label(integration)} is not connected.`,
    why: "The tool found no active credential for the integration when it ran.",
    fix: ({ integration }) => ({ kind: "connect", integration }),
  }),
  reauth_required: withParams(integrationParams, {
    message: ({ integration }) => `${label(integration)} needs to be reconnected.`,
    why: "The provider refused the refresh token while the tool ran, so the credential is now needs_reauth.",
    fix: reconnect,
  }),
  scope_required: withParams(integrationParams, {
    message: ({ integration }) =>
      `${label(integration)} is connected without the permission this call needs.`,
    why: "No active credential holds a scope of the authority the tool asked for.",
    fix: reconnect,
  }),
  run_cancelled: {
    message: "The run was cancelled; this action did not run.",
    why: "A cancellation fence advanced between dispatch and execution.",
    fix: { kind: "none" },
  },
  mcp_reauth_required: {
    message:
      "This MCP server needs to be reconnected. Tell the user to reconnect it in Settings; the same call fails until then.",
    why: "The MCP server asked for a new OAuth consent: no refresh token, a revoked grant, or a missing scope.",
    fix: { kind: "reconnect", integration: "mcp" },
  },
  mcp_catalog_stale: {
    message:
      "This MCP server's tool list changed after Alfred checked this call, so the call did not run. Call mcp.call again with the same connectionId, remoteName, and arguments: Alfred checks it against the new tool list.",
    why: "The server binds each call to the connection's current catalog revision when the call is proposed (ADR-0088 amendment 2026-11-18). The live catalog had another revision at delivery, so the broker refused instead of running a descriptor that nobody checked.",
    fix: { kind: "retry" },
  },
  mcp_catalog_changed: {
    message:
      "This MCP server's tool list changed while the script ran, so this read did not run. Run the script again: the new run reads the new tool list.",
    why: "A Code Mode pass pins one catalog revision for each connection at its first read (ADR-0116 amendment 2026-11-18). The live catalog changed during the pass, and the host does not refresh it silently.",
    fix: { kind: "retry" },
  },
  mcp_arguments_rejected: {
    message:
      "These arguments do not match this MCP tool's schema, so the server was not called. Call mcp.inspect_tool with the same ref to read the exact schema, then call mcp.call again with only the properties it lists.",
    why: "The arguments failed the tool's imported JSON Schema before delivery. Search results do not carry the full schema, so the model guessed a property name.",
    fix: { kind: "correct_input" },
  },
  mcp_connection_outside_scope: {
    message:
      "This MCP connection is outside the integrations of this run, so the server was not called. Use a connection of an allowed integration.",
    why: "The run has an integration allowlist, and the connection's server belongs to no listed integration. The check reads the input that runs, after any approval edit.",
    fix: { kind: "correct_input" },
  },
  mcp_read_route_changed: withParams(z.object({ reason: directReadRouteReasonSchema }), {
    message: ({ reason }) =>
      "This MCP call runs as a direct call now, not in a script. " +
      `${DIRECT_READ_ROUTE_REASON_TEXT[reason]} Call it through mcp.call with the same ref and arguments.`,
    why: "The broker's descriptor and read-authority check no longer permits a script read.",
    fix: (): Fix => ({ kind: CALL_DIRECTLY_FIX }),
  }),
  script_read_output_too_large: withParams(
    z.object({ kib: z.number().int().nonnegative(), limitKib: z.number().int().positive() }),
    {
      message: ({ kib, limitKib }) =>
        `The read returned ${kib} KiB, above the ${limitKib} KiB that a script can receive. ` +
        "Ask for fewer items.",
      why: "A script read gets the whole sanitized response up to the host's delivery cap. Dispatch refuses a larger one before it saves the result, so a replay returns the same failure (ADR-0124 amendment 2026-11-18 (b)).",
      fix: (): Fix => ({ kind: "correct_input" }),
    },
  ),
  mcp_effect_not_applied: {
    message: "You confirmed that this MCP operation did not apply. It was not repeated.",
    why: "The user resolved an unresolved MCP invocation as not applied; the effect is closed.",
    fix: { kind: "none" },
  },
  tool_input_invalid: {
    message: "The tool input is invalid. Correct it and try again.",
    why: "The input failed the tool's schema after normalization.",
    fix: { kind: "correct_input" },
  },
  tool_execution_failed: {
    message: "The tool failed unexpectedly. Please try again.",
    why: "The tool threw something the dispatcher could not classify.",
    fix: { kind: "retry" },
  },
  upstream_rejected_input: withParams(
    z.object({ integration: integrationSlug.optional(), status: z.number() }),
    {
      message: ({ integration, status }) =>
        `${integration ? label(integration) : "The provider"} rejected these arguments (HTTP ${status}). ` +
        "The same call will fail again — change the arguments before you repeat it.",
      why: "An upstream 400/413/422 names the request body, not the connection, as the problem.",
      fix: (): Fix => ({ kind: "correct_input" }),
    },
  ),
  upstream_rate_limited: withParams(z.object({ integration: integrationSlug.optional() }), {
    message: ({ integration }) =>
      `${integration ? label(integration) : "The service"} answered HTTP 429: it got too many requests. ` +
      "Do not call it again in this turn. Answer from what you already have, and tell the user that " +
      "the service is at its limit.",
    why: "The provider or the MCP server answered HTTP 429. The status does not say when the limit clears, or whether a write had an effect, so the message claims neither.",
    fix: (): Fix => ({ kind: "none" }),
  }),
  web_search_quota_exhausted: {
    message:
      "Web search is unavailable: the search provider's quota is used up. Do not call web search again in this turn; answer from other sources or tell the user.",
    why: "The grounded Gemini search returned a quota or billing fault with no refill delay.",
    fix: { kind: "none" },
  },
});

export type AppErrorCode = keyof typeof APP_ERROR_REGISTRY;

/** The params an entry takes, or `never` for a static entry. */
export type AppErrorParams<C extends AppErrorCode> = (typeof APP_ERROR_REGISTRY)[C] extends {
  params: infer S extends z.ZodType;
}
  ? z.output<S>
  : never;

/** Codes with no params. Only these can be a fallback. */
export type StaticAppErrorCode = {
  [C in AppErrorCode]: [AppErrorParams<C>] extends [never] ? C : never;
}[AppErrorCode];

/** `[params, options?]` for a parametrized code, `[options?]` for a static one. */
type AppErrorArgs<C extends AppErrorCode> = [AppErrorParams<C>] extends [never]
  ? [options?: AppErrorOptions]
  : [params: AppErrorParams<C>, options?: AppErrorOptions];

/** `repair` names the credential of a reconnect fix (ADR-0138 amendment 2026-12-07). */
export interface AppErrorOptions extends ErrorOptions {
  repair?: CredentialRepair | undefined;
}

declare const publicMessageBrand: unique symbol;

/** Branded so a raw `err.message` cannot pass as a public message. */
export type PublicAppErrorMessage = string & { readonly [publicMessageBrand]: true };

export type PublicAppError = {
  readonly code: AppErrorCode;
  readonly params?: RenderedParams;
  readonly message: PublicAppErrorMessage;
  readonly fix: Fix;
};

export const FALLBACK_APP_ERROR_CODE = "tool_execution_failed" satisfies StaticAppErrorCode;

export const APP_ERROR_CODES: readonly AppErrorCode[] = typedKeys(APP_ERROR_REGISTRY);

export const isAppErrorCode = enumGuard(APP_ERROR_CODES);

function isParamEntry(entry: CatalogEntry): entry is ParamEntry {
  return "params" in entry;
}

/** Call only from `renderEntry`, which reads the string from the catalog. */
function brand(message: string): PublicAppErrorMessage {
  // SAFETY: the only caller passes catalog text.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the brand's only mint, over catalog text
  return message as PublicAppErrorMessage;
}

/** `undefined` when a parametrized entry rejects `params`. A static entry ignores them. */
function renderEntry(code: AppErrorCode, params: unknown): PublicAppError | undefined {
  const entry: CatalogEntry = APP_ERROR_REGISTRY[code];

  if (!isParamEntry(entry)) return { code, message: brand(entry.message), fix: entry.fix };
  const rendered = entry.render(params);

  if (!rendered) return undefined;

  return { code, params: rendered.params, message: brand(rendered.message), fix: rendered.fix };
}

/** Bad params throw. The error names only the code, because the params may leak data. */
function mint(code: AppErrorCode, params: unknown): PublicAppError {
  const rendered = renderEntry(code, params);

  if (rendered) return rendered;
  throw new TypeError(`AppError "${code}" was minted with params that fail its schema`);
}

/**
 * The same error, with the credential that its reconnect fix repairs. Any other fix stays as it
 * is: only a reconnect names a credential.
 */
export function withRepair(error: PublicAppError, repair: CredentialRepair): PublicAppError {
  if (error.fix.kind !== "reconnect") return error;

  return { ...error, fix: { ...error.fix, repair } };
}

/** Mint a public error when nothing was thrown. */
export function publicAppError<C extends AppErrorCode>(
  code: C,
  ...rest: [AppErrorParams<C>] extends [never] ? [] : [params: AppErrorParams<C>]
): PublicAppError {
  return mint(code, rest[0]);
}

export class AppError<C extends AppErrorCode = AppErrorCode> extends Error {
  readonly _tag = "AppError" as const;
  readonly code: C;
  readonly public: PublicAppError;

  constructor(code: C, ...rest: AppErrorArgs<C>) {
    const entry: CatalogEntry = APP_ERROR_REGISTRY[code];
    // A widened `AppErrorCode` breaks `AppErrorArgs`, so the entry shape picks the params slot.
    const args: readonly unknown[] = rest;

    const [params, options] = isParamEntry(entry)
      ? [args[0], asErrorOptions(args[1])]
      : [undefined, asErrorOptions(args[0])];

    const rendered = mint(code, params);
    super(rendered.message, options);
    this.name = "AppError";
    this.code = code;
    this.public = options?.repair ? withRepair(rendered, options.repair) : rendered;
  }
}

function asErrorOptions(value: unknown): AppErrorOptions | undefined {
  if (!isRecord(value)) return undefined;
  const repair = credentialRepairSchema.safeParse(value.repair);

  return {
    ...("cause" in value ? { cause: value.cause } : {}),
    ...(repair.success ? { repair: repair.data } : {}),
  };
}

/**
 * An `AppError` keeps its shape. Anything else becomes `fallback`, except a
 * per-input `HttpError` (400/413/422): `retry` would make the model resend a call
 * that cannot pass, so it gets `correct_input`. A 429 gets its own code for the same reason.
 */
export function toPublicAppError(
  err: unknown,
  fallback: PublicAppError = publicAppError(FALLBACK_APP_ERROR_CODE),
): PublicAppError {
  if (err instanceof AppError) return err.public;

  if (!isHttpError(err)) return fallback;

  // A provider that is not a slug, such as an embedding vendor, gets generic wording.
  const source = isIntegrationSlug(err.provider) ? { integration: err.provider } : {};

  if (err.status === 429) return publicAppError("upstream_rate_limited", source);

  if (err.perInputPermanent) {
    return publicAppError("upstream_rejected_input", { ...source, status: err.status });
  }

  return fallback;
}

/** Re-mint a stored `execute_error`. Bad or old rows become the fallback; stored text is never trusted. */
export function publicAppErrorFromStored(stored: unknown): PublicAppError {
  const fallback = publicAppError(FALLBACK_APP_ERROR_CODE);

  if (!isRecord(stored) || !isAppErrorCode(stored.code)) return fallback;
  const rendered = renderEntry(stored.code, stored.params);

  if (rendered === undefined) return fallback;

  // The catalog cannot render the repair, because it names a row. Keep the stored one when it
  // parses, so a replay offers the same repair (ADR-0138 amendment 2026-12-07).
  const repair = credentialRepairSchema.safeParse(isRecord(stored.fix) ? stored.fix.repair : null);

  return repair.success ? withRepair(rendered, repair.data) : rendered;
}
