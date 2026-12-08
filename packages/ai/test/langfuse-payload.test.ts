import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";

import { context as otelContext, trace as otelTrace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
  type ReadableSpan,
} from "@opentelemetry/sdk-trace-base";
import { LangfuseSpanProcessor } from "@langfuse/otel";
import { LangfuseOtelSpanAttributes as A } from "@langfuse/tracing";

import {
  _setLangfuseRuntimeForTests,
  buildDispatchRejectionSpanPayload,
  buildGenerationEndPayload,
  buildGenerationPayload,
  buildRuntimeSpanEndPayload,
  buildRuntimeSpanPayload,
  buildTracePayload,
  langfuseTraceId,
  recordDispatchRejection,
  resolveTraceId,
  resolveTraceName,
  startLangfuseSpan,
  startRuntimeSpan,
  startToolSpan,
  traceTags,
} from "../src/metering/langfuse";
import type { RedactedToolInput } from "../src/metering/langfuse";
import type { MeteredMeta } from "../src/metering/metered";

/** These payload builders only pass `input` through, so a fixture stands in for redacted input. */
function redactedFixture(value: unknown): RedactedToolInput {
  // SAFETY: test fixtures hold no secrets; production mints only in `BoundToolCall.redactedInput`.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a test fixture, not a second production mint
  return value as RedactedToolInput;
}

/**
 * Langfuse payloads regress silently. Tests the pure builders, then real span emission end to end.
 * Trace attributes must never land on a non-Langfuse active span.
 * `propagateAttributes` reads the OTel active context, so install a context manager.
 */
otelContext.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());

// `serverEnv()` validates the whole schema on first read, so seed it to run without `--env-file`.
const SERVER_ENV_FIXTURES = {
  DATABASE_URL: "postgres://user:pass@localhost:5432/test",
  REDIS_URL: "redis://localhost:6379",
  BETTER_AUTH_SECRET: "test better auth secret with length",
  // A 32-byte KEK is required in every environment.
  OAUTH_CREDENTIAL_KEK: "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY",
  BETTER_AUTH_URL: "http://localhost:3001",
  ALFRED_ALLOWED_EMAIL: "test@example.com",
  RESEND_API_KEY: "test-resend",
  RESEND_FROM_EMAIL: "Alfred <hey@alfred.beauty>",
  CLOUDFLARE_AI_GATEWAY_TOKEN: "test-cf-token",
  CLOUDFLARE_ACCOUNT_ID: "test-cf-account",
  CLOUDFLARE_GATEWAY_ID: "test-cf-gateway",
  GOOGLE_OAUTH_CLIENT_ID: "test-google-client",
  GOOGLE_OAUTH_CLIENT_SECRET: "test-google-secret",
  GOOGLE_OAUTH_REDIRECT_URI: "http://localhost:3001/api/auth/callback/google",
  GITHUB_APP_ID: "1",
  GITHUB_APP_SLUG: "test-app",
  GITHUB_APP_CLIENT_ID: "test-github-client",
  GITHUB_APP_CLIENT_SECRET: "test-github-secret",
  GITHUB_APP_PRIVATE_KEY: "test-private-key",
  GITHUB_WEBHOOK_SECRET: "test-webhook-secret",
  GITHUB_APP_REDIRECT_URI: "http://localhost:3001/api/integrations/github/callback",
  ENTITY_ID_NAMESPACE: "stable namespace secret for tests",
} satisfies Record<string, string>;

for (const [key, value] of Object.entries(SERVER_ENV_FIXTURES)) {
  process.env[key] ??= value;
}

const baseMeta: MeteredMeta = {
  kind: "llm",
  provider: "anthropic",
  model: "claude-sonnet-4-6",
};

describe("traceTags", () => {
  test("splits call shape and surface into independent namespaces", () => {
    assert.deepEqual(traceTags({ ...baseMeta, role: "boss", kind: "llm" }), [
      "role:boss",
      "call_kind:llm",
    ]);
  });

  test("normalizes the briefing cost bucket to its llm shape + a cost_kind tag", () => {
    // Briefing calls must match a `call_kind:llm` filter; the cost bucket is a separate tag.
    assert.deepEqual(traceTags({ ...baseMeta, role: "briefing", kind: "briefing" }), [
      "role:briefing",
      "call_kind:llm",
      "cost_kind:briefing",
    ]);
  });

  test("embedding/web_search stay as their own shape with no cost_kind", () => {
    assert.deepEqual(traceTags({ ...baseMeta, kind: "embedding" }), ["call_kind:embedding"]);
    assert.deepEqual(traceTags({ ...baseMeta, kind: "web_search" }), ["call_kind:web_search"]);
  });
});

describe("resolveTraceId / resolveTraceName", () => {
  test("runId groups calls into one trace tree", () => {
    const meta = { ...baseMeta, runId: "run_123" };
    assert.equal(resolveTraceId(meta), "run_123");
    assert.equal(resolveTraceName(meta), "run:run_123");
  });

  test("ad-hoc calls key off the idempotency key", () => {
    const meta = { ...baseMeta, idempotencyKey: "idem_abc", name: "probe" };
    assert.equal(resolveTraceId(meta), "adhoc:idem_abc");
    assert.equal(resolveTraceName(meta), "probe");
  });

  test("ad-hoc name falls back to provider/model", () => {
    assert.equal(resolveTraceName(baseMeta), "anthropic/claude-sonnet-4-6");
  });
});

describe("buildTracePayload", () => {
  test("sets sessionId only when the caller supplies a real one", () => {
    const chat = buildTracePayload({ ...baseMeta, runId: "run_1", sessionId: "thread_42" });

    assert.equal(chat.sessionId, "thread_42");

    // Not `runId`: that fills the Sessions view with one-trace sessions.
    const job = buildTracePayload({ ...baseMeta, runId: "run_1" });
    assert.equal(job.sessionId, undefined);
  });

  test("carries the hashed trace identity and filterable tags", () => {
    const payload = buildTracePayload({ ...baseMeta, runId: "run_9", role: "boss" });

    assert.equal(payload.id, "run_9");
    assert.equal(payload.name, "run:run_9");
    assert.deepEqual(payload.tags, ["role:boss", "call_kind:llm"]);
  });
});

describe("buildGenerationPayload", () => {
  const startedAt = new Date("2026-06-26T00:00:00.000Z");

  test("opens the generation with the requested model and attribution metadata", () => {
    const gen = buildGenerationPayload({
      meta: { ...baseMeta, runId: "run_1", stepId: "step_1", role: "boss", attempt: 2 },
      startedAt,
      captureIo: false,
    });

    assert.equal(gen.model, "claude-sonnet-4-6");
    assert.equal(gen.startTime, startedAt);
    assert.equal(gen.input, undefined);
    assert.deepEqual(gen.metadata, {
      kind: "llm",
      role: "boss",
      userId: undefined,
      runId: "run_1",
      stepId: "step_1",
      attempt: 2,
      idempotencyKey: undefined,
    });
  });

  test("attaches input only when capture is on", () => {
    const gen = buildGenerationPayload({
      meta: { ...baseMeta, input: { prompt: "hi" } },
      startedAt,
      captureIo: true,
    });

    assert.deepEqual(gen.input, { prompt: "hi" });
  });
});

describe("buildGenerationEndPayload", () => {
  test("keeps the requested model when the served model is unchanged", () => {
    const end = buildGenerationEndPayload({
      meta: baseMeta,
      costUsd: 0.01,
      servedModel: "claude-sonnet-4-6",
      usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 2 },
      responseMeta: { finishReason: "stop" },
      captureIo: false,
    });

    // Unchanged served model → leave generation model untouched (undefined).
    assert.equal(end.model, undefined);
    assert.deepEqual(end.metadata, { finishReason: "stop" });
    assert.deepEqual(end.usageDetails, { input: 10, output: 5, cached: 2, cacheWrite: 0 });
    assert.deepEqual(end.costDetails, { total: 0.01 });
  });

  test("restamps the model and records requestedModel when fallback diverges", () => {
    const end = buildGenerationEndPayload({
      meta: baseMeta,
      costUsd: 0.02,
      servedModel: "gemini-2.5-flash",
      responseMeta: { finishReason: "stop" },
      captureIo: false,
    });

    assert.equal(end.model, "gemini-2.5-flash");
    assert.deepEqual(end.metadata, {
      finishReason: "stop",
      requestedModel: "claude-sonnet-4-6",
    });
  });

  test("attaches output only when capture is on", () => {
    const on = buildGenerationEndPayload({
      meta: baseMeta,
      costUsd: 0,
      output: "the answer",
      captureIo: true,
    });

    assert.equal(on.output, "the answer");

    const off = buildGenerationEndPayload({
      meta: baseMeta,
      costUsd: 0,
      output: "the answer",
      captureIo: false,
    });

    assert.equal(off.output, undefined);
  });
});

describe("buildDispatchRejectionSpanPayload", () => {
  const startedAt = new Date("2026-06-29T00:00:00.000Z");

  const base = {
    runId: "run_1",
    toolName: "integrations.sheets.appendValues",
    toolCallId: "tc_1",
    outcome: "invalid_input" as const,
    reason: "Invalid input: expected array, received string",
    signature: "integrations.sheets.appendValues:invalid_input:invalid_type@values",
    userId: "user_1",
    caller: "boss",
    stepId: "dispatch-tools",
    detail: [{ code: "invalid_type", path: ["values"] }],
    input: redactedFixture({ values: "[[1]]" }),
    startedAt,
  };

  test("omits input and issue detail when capture is off", () => {
    const payload = buildDispatchRejectionSpanPayload(base, false);

    assert.equal(payload.span.name, "tool:integrations.sheets.appendValues");
    assert.equal(payload.span.input, undefined);
    assert.deepEqual(payload.span.metadata, {
      kind: "tool",
      outcome: "invalid_input",
      rejectionSignature: "integrations.sheets.appendValues:invalid_input:invalid_type@values",
      toolName: "integrations.sheets.appendValues",
      candidateToolName: undefined,
      toolCallId: "tc_1",
      caller: "boss",
      userId: "user_1",
      runId: "run_1",
      stepId: "dispatch-tools",
      detail: undefined,
    });
    assert.deepEqual(payload.end, {
      level: "WARNING",
      statusMessage: "integrations.sheets.appendValues:invalid_input:invalid_type@values",
    });
  });

  test("attaches only caller-supplied safe input, detail, and reason when capture is on", () => {
    const payload = buildDispatchRejectionSpanPayload(
      {
        ...base,
        input: redactedFixture({ url: "https://example.com/?token=[REDACTED]" }),
      },
      true,
    );

    assert.deepEqual(payload.span.input, { url: "https://example.com/?token=[REDACTED]" });
    assert.deepEqual(payload.span.metadata.detail, [{ code: "invalid_type", path: ["values"] }]);
    assert.deepEqual(payload.end, {
      level: "WARNING",
      statusMessage: "Invalid input: expected array, received string",
    });
  });

  test("normalizes unknown tool observations and keeps only a sanitized candidate hint", () => {
    const payload = buildDispatchRejectionSpanPayload(
      {
        ...base,
        toolName: "<unknown>",
        candidateToolName: "list_events",
        outcome: "unknown_tool",
        reason: "Tool is not declared",
        signature: "<unknown>:unknown_tool",
        input: undefined,
      },
      true,
    );

    assert.equal(payload.span.name, "tool:<unknown>");
    assert.equal(payload.span.metadata.toolName, "<unknown>");
    assert.equal(payload.span.metadata.candidateToolName, "list_events");
    assert.equal(payload.span.input, undefined);
    assert.deepEqual(payload.end, { level: "WARNING", statusMessage: "Tool is not declared" });
  });
});

describe("buildRuntimeSpanPayload / buildRuntimeSpanEndPayload", () => {
  const startedAt = new Date("2026-07-14T00:00:00.000Z");

  const base = {
    runId: "run_9",
    name: "runtime.dispatch.batch",
    startedAt,
    metadata: { stepId: "dispatch-tools", workflow: "__chat-turn__", caller: "boss", callCount: 3 },
  };

  test("stamps the runtime kind + runId on the opening attributes", () => {
    const payload = buildRuntimeSpanPayload(base, false);
    assert.equal(payload.name, "runtime.dispatch.batch");
    assert.equal(payload.startTime, startedAt);
    assert.deepEqual(payload.metadata, {
      kind: "runtime",
      runId: "run_9",
      stepId: "dispatch-tools",
      workflow: "__chat-turn__",
      caller: "boss",
      callCount: 3,
    });
  });

  test("attaches input only when capture is on (privacy gate)", () => {
    const off = buildRuntimeSpanPayload({ ...base, input: { secret: "value" } }, false);
    assert.equal(off.input, undefined);
    const on = buildRuntimeSpanPayload({ ...base, input: { secret: "value" } }, true);
    assert.deepEqual(on.input, { secret: "value" });
  });

  test("end payload defaults to DEFAULT level and folds status into metadata", () => {
    const end = buildRuntimeSpanEndPayload(
      { status: "committed", metadata: { executed: 2 } },
      false,
    );

    assert.equal(end.level, "DEFAULT");
    assert.equal(end.output, undefined);
    assert.deepEqual(end.metadata, { status: "committed", executed: 2 });
  });

  test("end payload honors an explicit ERROR level and gates output", () => {
    const errored = buildRuntimeSpanEndPayload(
      { status: "error", level: "ERROR", output: "boom" },
      false,
    );

    assert.equal(errored.level, "ERROR");
    assert.equal(errored.output, undefined);
    assert.deepEqual(errored.metadata, { status: "error" });

    const captured = buildRuntimeSpanEndPayload(
      { status: "committed", output: { ok: true } },
      true,
    );

    assert.deepEqual(captured.output, { ok: true });
  });
});

// ── v5 emission shape ────────────────────────────────────────────────────────

/** A real `BasicTracerProvider` wired to an in-memory exporter via the SDK's own processor. */
function makeRecordingProvider() {
  const exporter = new InMemorySpanExporter();

  const processor = new LangfuseSpanProcessor({
    exporter,
    publicKey: "pk-test",
    secretKey: "sk-test",
    exportMode: "immediate",
    mediaUploadEnabled: false,
    environment: "test",
  });

  const provider = new BasicTracerProvider({ spanProcessors: [processor] });

  return { exporter, processor, provider };
}

describe("v5 emission shape (in-memory exporter)", () => {
  let exporter!: InMemorySpanExporter;
  let processor!: LangfuseSpanProcessor;
  let restoreRuntime: (() => void) | undefined;

  before(() => {
    const recording = makeRecordingProvider();

    exporter = recording.exporter;
    processor = recording.processor;
    restoreRuntime = _setLangfuseRuntimeForTests(recording.provider);
  });

  after(() => {
    restoreRuntime?.();
  });

  beforeEach(() => {
    exporter.reset();
  });

  async function emittedSpans(): Promise<ReadableSpan[]> {
    await processor.forceFlush();

    return exporter.getFinishedSpans();
  }

  test("a run generation joins the hashed trace and carries the trace attributes", async () => {
    const meta: MeteredMeta = {
      ...baseMeta,
      role: "boss",
      runId: "run_verify",
      sessionId: "thread_1",
      userId: "user_1",
      name: "agent:chat",
    };

    const closer = startLangfuseSpan({ meta, startedAt: new Date() });

    closer.success({
      usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 2 },
      costUsd: 0.01,
      responseMeta: { finishReason: "stop" },
    });

    const gen = (await emittedSpans()).find((s) => s.name === "agent:chat");

    assert.ok(gen, "generation span exported");
    assert.equal(gen.spanContext().traceId, langfuseTraceId("run_verify"));
    assert.equal(gen.attributes[A.OBSERVATION_TYPE], "generation");
    assert.equal(gen.attributes[A.OBSERVATION_MODEL], "claude-sonnet-4-6");
    assert.equal(gen.attributes[A.TRACE_NAME], "run:run_verify");
    assert.equal(gen.attributes[A.TRACE_USER_ID], "user_1");
    assert.equal(gen.attributes[A.TRACE_SESSION_ID], "thread_1");
    assert.deepEqual(gen.attributes[A.TRACE_TAGS], ["role:boss", "call_kind:llm"]);
    assert.equal(gen.attributes[A.ENVIRONMENT], "test");
    assert.equal(gen.attributes[`${A.OBSERVATION_METADATA}.role`], "boss");
    assert.deepEqual(JSON.parse(String(gen.attributes[A.OBSERVATION_USAGE_DETAILS])), {
      input: 10,
      output: 5,
      cached: 2,
      cacheWrite: 0,
    });
    assert.deepEqual(JSON.parse(String(gen.attributes[A.OBSERVATION_COST_DETAILS])), {
      total: 0.01,
    });
  });

  test("a tool span carries the run's trace attributes from the generation that preceded it", async () => {
    // Regression: tool spans open after the generation's OTel context ends, so they lost the session.
    const meta: MeteredMeta = {
      ...baseMeta,
      role: "boss",
      runId: "run_attrib",
      sessionId: "thread_attrib",
      userId: "user_attrib",
      name: "agent:chat",
    };

    startLangfuseSpan({ meta, startedAt: new Date() }).success({ costUsd: 0 });

    const toolCloser = startToolSpan({
      runId: "run_attrib",
      toolName: "alfred.instructions.list",
      toolCallId: "tc_attrib",
      startedAt: new Date(),
    });

    toolCloser.success({ ok: true });

    const span = (await emittedSpans()).find((s) => s.name === "tool:alfred.instructions.list");

    assert.ok(span, "tool span exported");
    assert.equal(span.attributes[A.TRACE_USER_ID], "user_attrib");
    assert.equal(span.attributes[A.TRACE_SESSION_ID], "thread_attrib");
    assert.deepEqual(span.attributes[A.TRACE_TAGS], ["role:boss", "call_kind:llm"]);
  });

  test("a span for a run with no generation carries no invented identity", async () => {
    const closer = startToolSpan({
      runId: "run_never_ran",
      toolName: "alfred.run.now",
      toolCallId: "tc_none",
      startedAt: new Date(),
    });

    closer.success({ ok: true });

    const span = (await emittedSpans()).find((s) => s.name === "tool:alfred.run.now");

    assert.ok(span, "tool span exported");
    assert.equal(span.attributes[A.TRACE_SESSION_ID], undefined);
    assert.equal(span.attributes[A.TRACE_USER_ID], undefined);
  });

  test("a tool span exports under the run trace with structural metadata", async () => {
    const closer = startToolSpan({
      runId: "run_tools",
      toolName: "integrations.sheets.appendValues",
      toolCallId: "tc_1",
      userId: "user_1",
      caller: "boss",
      startedAt: new Date(),
    });

    closer.success({ ok: true }, { truncated: true });

    const span = (await emittedSpans()).find(
      (s) => s.name === "tool:integrations.sheets.appendValues",
    );

    assert.ok(span, "tool span exported");
    assert.equal(span.spanContext().traceId, langfuseTraceId("run_tools"));
    assert.equal(span.attributes[A.OBSERVATION_TYPE], "span");
    assert.equal(span.attributes[`${A.OBSERVATION_METADATA}.kind`], "tool");
    assert.equal(span.attributes[`${A.OBSERVATION_METADATA}.toolCallId`], "tc_1");
    // update() merges with the open-time metadata.
    assert.equal(span.attributes[`${A.OBSERVATION_METADATA}.truncated`], "true");
    // I/O capture is off by default, so neither payload is exported.
    assert.equal(span.attributes[A.OBSERVATION_INPUT], undefined);
    assert.equal(span.attributes[A.OBSERVATION_OUTPUT], undefined);
  });

  test("a dispatch rejection exports a WARNING span keyed by its signature", async () => {
    recordDispatchRejection({
      runId: "run_reject",
      toolName: "<unknown>",
      candidateToolName: "list_events",
      toolCallId: "tc_2",
      outcome: "unknown_tool",
      reason: "Tool is not declared",
      signature: "<unknown>:unknown_tool",
      startedAt: new Date(),
    });

    const span = (await emittedSpans()).find((s) => s.name === "tool:<unknown>");

    assert.ok(span, "rejection span exported");
    assert.equal(span.attributes[A.OBSERVATION_TYPE], "span");
    assert.equal(span.attributes[A.OBSERVATION_LEVEL], "WARNING");
    assert.equal(span.attributes[A.OBSERVATION_STATUS_MESSAGE], "<unknown>:unknown_tool");
    assert.equal(span.attributes[`${A.OBSERVATION_METADATA}.outcome`], "unknown_tool");
    assert.equal(
      span.attributes[`${A.OBSERVATION_METADATA}.rejectionSignature`],
      "<unknown>:unknown_tool",
    );
  });

  test("a runtime span exports its name, kind, and terminal status", async () => {
    startRuntimeSpan({
      runId: "run_runtime",
      name: "runtime.dispatch.batch",
      startedAt: new Date(),
      metadata: { stepId: "dispatch-tools", callCount: 3 },
    }).end({ status: "committed", metadata: { executed: 2 } });

    const span = (await emittedSpans()).find((s) => s.name === "runtime.dispatch.batch");

    assert.ok(span, "runtime span exported");
    assert.equal(span.attributes[A.OBSERVATION_TYPE], "span");
    assert.equal(span.attributes[`${A.OBSERVATION_METADATA}.kind`], "runtime");
    assert.equal(span.attributes[`${A.OBSERVATION_METADATA}.status`], "committed");
    assert.equal(span.attributes[`${A.OBSERVATION_METADATA}.executed`], "2");
  });

  test("does not write trace attributes onto a non-Langfuse active span", () => {
    // Stands in for Sentry's process-global provider.
    const globalExporter = new InMemorySpanExporter();

    const globalProvider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(globalExporter)],
    });

    otelTrace.setGlobalTracerProvider(globalProvider);

    const globalSpan = globalProvider.getTracer("sentry").startSpan("sentry.http.request");

    try {
      otelContext.with(otelTrace.setSpan(otelContext.active(), globalSpan), () => {
        const closer = startLangfuseSpan({
          meta: {
            ...baseMeta,
            runId: "run_leak",
            sessionId: "thread_leak",
            userId: "user_leak",
            role: "boss",
            name: "agent:leak",
          },
          startedAt: new Date(),
        });

        closer.success({ costUsd: 0.001 });
      });
    } finally {
      globalSpan.end();
    }

    const global = globalExporter.getFinishedSpans()[0];

    assert.ok(global, "global span exported");
    assert.equal(global.attributes[A.TRACE_USER_ID], undefined);
    assert.equal(global.attributes[A.TRACE_SESSION_ID], undefined);
    assert.equal(global.attributes[A.TRACE_NAME], undefined);
    assert.equal(global.attributes[A.TRACE_TAGS], undefined);
    assert.equal(global.attributes[A.ENVIRONMENT], undefined);
  });
});
