# AI SDK

The installed version is whatever `pnpm-workspace.yaml`'s `ai:` catalog entry
pins. Read it there, and take version deltas from upstream's migration guide —
a restated changelog in this file goes stale silently and then teaches names
that do not compile.

What follows is only the part that is Alfred's own convention, which no other
source states.

Model selection: `route(name)` from `@alfred/ai`. The routes, their legs and their models are in `MODEL_ROUTES` (`packages/ai/src/provider.ts`). Call `.model()` on the returned handle. The route's reasoning and provider options are installed on that model, so do not pass them again. Do not hardcode string model IDs in type positions — `LanguageModel` is a union.

Stored model id: store the `response.modelId` of the step that produced the stored output, never `route(...).model().modelId` (that always names the primary leg). Usually that is `result.finalStep.response.modelId`. When a tool stores the output and the loop can continue after it, read the last step whose `toolResults` (not `toolCalls`, which also list a rejected call) include that tool. If the tool can return without a store, match the stored call's `toolCallId`.

Cancellation: pass the caller's run, request or job signal, combined with `AbortSignal.timeout(MS)` through `AbortSignal.any` when both exist. When no parent signal exists, pass `AbortSignal.timeout(MS)` with a named constant that is longer than a normal call. The wrappers' `timeout` is only a backstop.

Web search: `route("webSearch").model()` with Google Search grounding turned on per call (`googleSearchGroundingTools()`), through `meteredGenerateText` with `attribution.kind = 'web_search'` so cost rollups bucket it apart from the LLM line.

Embeddings: `embed` and `embedMany` from `@alfred/ai/embeddings`. All embedding dimensions must be 1024.
