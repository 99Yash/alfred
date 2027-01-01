import { google } from "@ai-sdk/google";
import type { SharedV4ProviderOptions } from "@ai-sdk/provider";
import {
  chatEffortSchema,
  chatModelTierValues,
  getPath,
  getStringPath,
  safeJsonParse,
  type ChatEffort,
  type ChatModelTier,
} from "@alfred/contracts";
import { findApiCallError, isCallerAbort } from "./abort";
import { APICallError, RetryError, type ToolSet } from "ai";
// Narrower than `ai`'s `LanguageModel`, which also admits gateway string ids.
import type { LanguageModel as LanguageModelV4 } from "ai-retry";
import { createRetryableModel, error, or, timeout } from "ai-retry/language-model";
import {
  anthropicLeg,
  createProviderRouteModel,
  googleLeg,
  openAiLeg,
  type RouteLeg,
  type RouteReasoning,
} from "./provider-adapter";
import { isGatewayMintedError } from "./gateway";
import { resolveContextWindowById } from "./metering/prices";
import { identifyLanguageModel } from "./models";

export type { ChatModelTier };

export const MEDIA_INPUT_MODALITIES = ["text", "image", "audio", "video", "pdf"] as const;

export type MediaInputModality = (typeof MEDIA_INPUT_MODALITIES)[number];

/** The generic `reasoning` setting never turns on Google thought summaries, so ask for them here. */
const GOOGLE_THOUGHT_SUMMARIES = {
  google: { thinkingConfig: { includeThoughts: true } },
} as const satisfies SharedV4ProviderOptions;

interface ModelRoute {
  /** In fallback order. */
  readonly legs: readonly (() => RouteLeg)[];
  /** The provider package maps and clamps it. */
  readonly reasoning: RouteReasoning;
  /** What the generic reasoning setting cannot express, for example OpenAI `max`. */
  readonly providerOptions?: SharedV4ProviderOptions;
}

/** Product model routes: ordered legs plus the reasoning level every leg gets. */
const MODEL_ROUTES = {
  // Background work: briefings, cold start, skill compose. Moved to Haiku 5.5 at `high` on
  // 2026-11-25 (owner decision); `high` is the Anthropic API default for this model.
  boss: {
    legs: [() => anthropicLeg("claude-haiku-5-5"), () => googleLeg("gemini-3.8-flash")],
    reasoning: "high",
    providerOptions: GOOGLE_THOUGHT_SUMMARIES,
  },
  // The final text of a briefing (ADR-0077 amendment 2027-01-01, owner decision). `boss` gathers.
  // One leg: when this model fails, the draft of the gather pass goes out (`draftBriefing`).
  briefingWriter: {
    legs: [() => anthropicLeg("claude-sonnet-5-6")],
    reasoning: "high",
  },
  // Brief and cold-start sub-agents. Chat moved to Haiku on 2026-11-19; this route was not measured there.
  subAgent: {
    legs: [() => openAiLeg("gpt-6-luna"), () => googleLeg("gemini-3.8-flash")],
    reasoning: "medium",
    providerOptions: GOOGLE_THOUGHT_SUMMARIES,
  },
  // Triage, fact and chat-memory extraction, titles, and other short structured calls. Moved to
  // Haiku 5.5 on 2026-12-03 (owner decision, ADR-0077 amendment): Google refused some triage calls
  // for the server's region, and a 400 does not switch legs. Luna is not a Google leg either.
  // Strict mode is off because the triage schema has optional fields, which strict mode refuses.
  cheap: {
    legs: [() => anthropicLeg("claude-haiku-5-5"), () => openAiLeg("gpt-6-luna")],
    reasoning: "none",
    providerOptions: { openai: { strictJsonSchema: false } },
  },
  // The model line of an `alfred.record.find` card (ADR-0077 amendment 2026-12-11, owner
  // decision). Google can refuse a call for the server's region, as on `cheap`, and that 400 does
  // not switch legs; the card then keeps its code line.
  cardLine: {
    legs: [() => googleLeg("gemini-2.5-flash-lite"), () => anthropicLeg("claude-haiku-5-5")],
    reasoning: "none",
  },
  webSearch: {
    legs: [() => googleLeg("gemini-3.8-flash")],
    reasoning: "none",
  },
  compactor: {
    legs: [() => anthropicLeg("claude-haiku-5-5")],
    reasoning: "none",
  },
  compactorFallback: {
    legs: [() => googleLeg("gemini-3.8-flash")],
    reasoning: "none",
  },
  // Alfred: the everyday chat tier (ADR-0077 amendment 2026-11-19). `medium` is explicit: the
  // Anthropic API default is `high`, and the paired Code Mode eval measured Haiku at `medium`.
  standard: {
    legs: [() => anthropicLeg("claude-haiku-5-5"), () => googleLeg("gemini-3.8-flash")],
    reasoning: "medium",
    providerOptions: GOOGLE_THOUGHT_SUMMARIES,
  },
  // Alfred Pro (ADR-0077 amendment 2026-11-19): the same model as Alfred, with more reasoning.
  deep: {
    legs: [() => anthropicLeg("claude-haiku-5-5"), () => googleLeg("gemini-3.8-flash")],
    reasoning: "high",
    providerOptions: GOOGLE_THOUGHT_SUMMARIES,
  },
} as const satisfies Record<string, ModelRoute>;

export type ModelRouteName = keyof typeof MODEL_ROUTES;

export interface ModelRouteHandle {
  /** Route options are installed on the model. Do not pass them again. */
  model(): LanguageModelV4;
  /** The smallest input window over every leg, in fallback order. A facade reports only its primary. */
  inputWindowTokens(): Promise<number>;
}

function createRouteHandle(definition: ModelRoute): ModelRouteHandle {
  let legs: readonly RouteLeg[] | undefined;
  let model: LanguageModelV4 | undefined;

  // The window and the model read the same built legs.
  const builtLegs = () => (legs ??= definition.legs.map((makeLeg) => makeLeg()));

  return {
    model: () =>
      (model ??= createProviderRouteModel(
        builtLegs().map((leg) => () => leg),
        withFallback,
        {
          reasoning: definition.reasoning,
          ...(definition.providerOptions ? { providerOptions: definition.providerOptions } : {}),
        },
      )),
    // Not memoized: a failed price read must not stick for the life of the process.
    inputWindowTokens: async () => {
      const windows = await Promise.all(
        builtLegs().map((leg) => resolveContextWindowById(leg.provider, leg.modelId)),
      );

      return Math.min(...windows);
    },
  };
}

const namedRouteHandles = new Map<ModelRouteName, ModelRouteHandle>();

/** Test and eval overrides, set only through `_setRouteOverrideForTests`. */
const routeOverrides = new Map<ModelRouteName, ModelRouteHandle>();

/** Memoized per name. */
export function route(name: ModelRouteName): ModelRouteHandle {
  const override = routeOverrides.get(name);

  if (override) return override;

  let handle = namedRouteHandles.get(name);

  if (!handle) {
    handle = createRouteHandle(MODEL_ROUTES[name]);
    namedRouteHandles.set(name, handle);
  }

  return handle;
}

/** The chat tiers: the routes that `route(state.tier)` can select. */
const CHAT_ROUTE_NAMES = chatModelTierValues satisfies readonly ModelRouteName[];

/**
 * Test-only: `route(name)` returns `handle` for each named route, or for every chat route
 * with `"chat"`. `routeEffort` still reads the product route. Returns a restore function.
 */
export function _setRouteOverrideForTests(
  names: "chat" | readonly ModelRouteName[],
  handle: ModelRouteHandle,
): () => void {
  const targets = names === "chat" ? CHAT_ROUTE_NAMES : names;
  const previous = new Map(targets.map((name) => [name, routeOverrides.get(name)] as const));

  for (const name of targets) routeOverrides.set(name, handle);

  return () => {
    for (const [name, earlier] of previous) {
      if (earlier) routeOverrides.set(name, earlier);
      else routeOverrides.delete(name);
    }
  };
}

/** A one-leg route for probes and evals. Not memoized. */
export function probeRoute(leg: RouteLeg, reasoning: RouteReasoning): ModelRouteHandle {
  return createRouteHandle({ legs: [() => leg], reasoning });
}

/** The route's effort as a displayable level. Throws on `provider-default`, which is not a level. */
export function routeEffort(name: ModelRouteName): ChatEffort {
  const parsed = chatEffortSchema.safeParse(MODEL_ROUTES[name].reasoning);

  if (!parsed.success) throw new Error(`route "${name}" selects a non-level reasoning effort`);

  return parsed.data;
}

interface MediaEnrichmentLeg {
  readonly modalities: readonly MediaInputModality[];
  readonly maxInlineBytes: number;
  readonly make: () => LanguageModelV4;
}

/** Largest inline attachment each provider reads natively. Larger ones degrade to text. */
const GOOGLE_INLINE_MEDIA_BYTES = 50 * 1024 * 1024;

const ANTHROPIC_INLINE_MEDIA_BYTES = 32 * 1024 * 1024;

/** Multimodal legs in attempt order. */
const MEDIA_ENRICHMENT_LEGS: readonly MediaEnrichmentLeg[] = [
  {
    modalities: ["text", "image", "audio", "video", "pdf"],
    maxInlineBytes: GOOGLE_INLINE_MEDIA_BYTES,
    make: () => withDisabledReasoning(googleLeg("gemini-3.8-flash")),
  },
  {
    modalities: ["text", "image", "audio", "video"],
    maxInlineBytes: GOOGLE_INLINE_MEDIA_BYTES,
    make: () => withDisabledReasoning(googleLeg("gemini-2.5-flash")),
  },
  {
    modalities: ["text", "image", "audio", "video", "pdf"],
    maxInlineBytes: GOOGLE_INLINE_MEDIA_BYTES,
    make: () => withDisabledReasoning(googleLeg("gemini-2.5-flash-lite")),
  },
  {
    modalities: ["text", "image", "pdf"],
    maxInlineBytes: ANTHROPIC_INLINE_MEDIA_BYTES,
    make: () => withDisabledReasoning(anthropicLeg("claude-sonnet-4-6")),
  },
];

/** Reasoning `none`. Gemini 3 cannot fully disable thinking, so it gets its minimum level. */
function withDisabledReasoning(leg: RouteLeg): LanguageModelV4 {
  return createProviderRouteModel([() => leg], withFallback, { reasoning: "none" });
}

/** The legs that can read this payload, in attempt order. */
export function getMediaEnrichmentModels(
  modality: MediaInputModality,
  byteSize: number,
): LanguageModelV4[] {
  if (!Number.isInteger(byteSize) || byteSize < 0) throw new Error("byteSize must be non-negative");

  const models = MEDIA_ENRICHMENT_LEGS.filter(
    (leg) => leg.modalities.includes(modality) && byteSize <= leg.maxInlineBytes,
  ).map((leg) => leg.make());

  if (models.length === 0) throw new Error("media_enrichment_input_unsupported");

  return models;
}

/**
 * Google Search grounding. Use with `route("webSearch")`.
 * Sources land in `providerMetadata.google.groundingMetadata`.
 */
export function googleSearchGroundingTools(): ToolSet {
  return { google_search: google.tools.googleSearch({}) };
}

/**
 * The newest provider error in `err` names a spend cap, exhausted usage limit, or credit
 * balance. Anthropic sends its workspace spend cap as a 400; the Cloudflare gateway sends
 * its Unified Billing credit fault as a 402 with no money phrase. A body with a Google
 * `RetryInfo` delay is never money.
 * `withFallback`, `isCapacityError`, and the chat failure taxonomy all read this, so keep
 * one phrase list.
 */
export function isQuotaOrBillingError(err: unknown): boolean {
  const apiError = findApiCallError(err);

  if (!apiError) return false;

  // 402 Payment Required names money by definition, whatever the body says.
  if (apiError.statusCode === 402) return true;

  if (hasRetryDelay(apiError)) return false;

  const haystack = `${apiError.message} ${apiError.responseBody ?? ""}`.toLowerCase();

  return (
    haystack.includes("usage limit") ||
    haystack.includes("credit balance") ||
    haystack.includes("billing")
  );
}

/**
 * Gemini's quota 429 says "check your plan and billing details" but carries a `RetryInfo`
 * delay. A quota that names its own refill time is rate, not money. A per-day quota also
 * carries it, so that case reads as capacity too (item 14).
 * Not a `retry-after` header test: OpenAI can send rate headers on a real `insufficient_quota`.
 */
function hasRetryDelay(e: APICallError): boolean {
  const details = getPath(safeJsonParse(e.responseBody ?? ""), "error", "details");

  return (
    Array.isArray(details) && details.some((d) => getStringPath(d, "retryDelay") !== undefined)
  );
}

/**
 * A 429, 408, or 5xx worth waiting for (`afterCapacityError`). Status only, no message
 * matching (ADR-0072), so a fault that never clears cannot park a run.
 * Money faults (`isQuotaOrBillingError`) are excluded: money does not refill on a backoff.
 * A quota 429 that names its refill time is not money, so it stays capacity.
 */
export function isCapacityError(err: unknown): boolean {
  const apiError = findApiCallError(err);

  if (!apiError || apiError.statusCode === undefined) return false;
  const code = apiError.statusCode;

  if (code !== 429 && code !== 408 && code < 500) return false;

  return !isQuotaOrBillingError(apiError);
}

/**
 * Retry the primary on transient errors, then switch to `fallback`.
 * A plain 4xx does not switch: it means our request is wrong, and a weaker model would hide the bug.
 * A gateway credit fault does not switch: every leg draws on the same Unified Billing pool.
 * Fallback covers only errors raised before a stream starts.
 * When `primary` is itself a `withFallback`, the rule reads the error that ended its chain.
 *
 * Stateless on purpose: it builds a new retryable model per call. ai-retry keeps the serving leg
 * in an instance field, so concurrent calls on one memoized route sent retries to the wrong leg.
 *
 * `provider` and `modelId` always name the primary. Use `providerForServedModel` with
 * `result.finalStep.response.modelId` to learn which leg answered.
 */
export function withFallback(primary: LanguageModelV4, fallback: LanguageModelV4): LanguageModelV4 {
  // Raw `error`, not `.not()`: `.not()` of an error condition also matches successful results.
  const shouldSwitch = error((e) => {
    // A composite primary (a route of 3+ legs) throws ai-retry's `RetryError` after more than
    // one attempt. Decide on the error that ended its chain, so the rule is the same at every
    // depth. This trusts ai-retry to put that error last in `errors`.
    let fault = e;

    while (RetryError.isInstance(fault)) fault = fault.lastError;

    // A deliberate cancel (hedge loser, stop button) must not bill a second call.
    if (isCallerAbort(fault)) return false;

    if (APICallError.isInstance(fault) && fault.statusCode !== undefined) {
      // A provider's own spend cap switches. The gateway's credit pool is the same for
      // every leg, so a gateway money fault does not.
      if (isQuotaOrBillingError(fault)) return !isGatewayMintedError(fault);

      // A 429 switches, but a gateway `2018` budget 429 is shared across providers,
      // so the fallback rarely escapes it. A provider's own account limit it does escape.
      const code = fault.statusCode;
      const isClientBug = code >= 400 && code < 500 && code !== 408 && code !== 429;

      if (isClientBug) return false;
    }

    return true;
  });

  const compose = (): LanguageModelV4 =>
    createRetryableModel({
      model: primary,
      retries: [
        or(error.isRetryable(true), timeout()).retry({ delay: 1_000, maxAttempts: 2 }),
        shouldSwitch.switch({ model: fallback }),
      ],
    });

  return {
    specificationVersion: primary.specificationVersion,
    provider: primary.provider,
    modelId: primary.modelId,
    // Either leg can serve, so accept what either accepts.
    supportedUrls: mergeSupportedUrls(primary.supportedUrls, fallback.supportedUrls),
    doGenerate: (options) => compose().doGenerate(options),
    doStream: (options) => compose().doStream(options),
  };
}

/** Union of both legs' URL patterns. Await covers both a record and a promise of one. */
function mergeSupportedUrls(
  primary: LanguageModelV4["supportedUrls"],
  fallback: LanguageModelV4["supportedUrls"],
): LanguageModelV4["supportedUrls"] {
  return (async () => {
    const [a, b] = await Promise.all([primary, fallback]);
    const merged: Record<string, RegExp[]> = {};

    for (const record of [a, b]) {
      for (const [kind, patterns] of Object.entries(record)) {
        merged[kind] = [...(merged[kind] ?? []), ...patterns];
      }
    }

    return merged;
  })();
}

/** Every leg of every route, for the boot guard. A route facade reports only its primary. */
export function allRouteLegIdentifiers(): Array<{
  route: string;
  provider: string;
  model: string;
}> {
  const seen = new Set<string>();
  const identifiers: Array<{ route: string; provider: string; model: string }> = [];

  const add = (route: string, provider: string, model: string): void => {
    const key = `${provider}/${model}`;

    if (seen.has(key)) return;
    seen.add(key);
    identifiers.push({ route, provider, model });
  };

  for (const [name, definition] of Object.entries(MODEL_ROUTES)) {
    for (const makeLeg of definition.legs) {
      const leg = makeLeg();
      add(name, leg.provider, leg.modelId);
    }
  }

  for (const entry of MEDIA_ENRICHMENT_LEGS) {
    const { provider, modelId } = identifyLanguageModel(entry.make());
    add("media_enrichment", provider, modelId);
  }

  return identifiers;
}
