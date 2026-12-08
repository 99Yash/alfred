import { corpusSearchInput } from "@alfred/contracts";
import type { Corpus } from "@alfred/corpus";
import type { RegisteredTool } from "@alfred/assistant/tool-runtime";
import { liveTool } from "@alfred/assistant/tool-runtime";
import { itemEvidence } from "../../item-evidence";

/** `system.corpus_search` result. Named so the Code Mode index reads its type (ADR-0124). */
export interface CorpusSearchToolResult {
  ok: true;
  query: string;
  hits: Awaited<ReturnType<Corpus["search"]>>;
}

/**
 * `system.corpus_search`: semantic search over the user's ingested corpus (ADR-0091 D8).
 * `ctx.corpus` is bound to the call's user and already returns model-facing hits.
 */
export const corpusTools: readonly RegisteredTool[] = [
  liveTool({
    integration: "system",
    name: "system.corpus_search",
    riskTier: "no_risk",
    replay: "safe",
    lifetime: "thread",
    codeModeRead: "ordinary",
    // Its result is text from outside Alfred, so a URL in it is an integrations.web.fetch source (ADR-0130).
    outsideText: true,
    staging: "fast_path",
    // Lazy, not kernel: the kernel prompt budget is tight.
    description:
      "Search the user's personal document corpus — everything Alfred has ingested: emails, email attachments (PDFs included), GitHub activity, and connected-source documents. Activity hits carry the provider in `source`, the receipt `kind`, and a `url` when the provider supplied a link; use that URL when citing the event. Use this for questions such as what changed on my pull requests yesterday. Returns ranked passages with their source, title, date, and, for PDFs, the exact page number the passage sits on (cite it as 'page N'; non-PDF hits carry no page and you must not invent one). Attachment hits may also carry `occurrences`: every email that carried byte-identical content of that file (filename, mimeType, threadId), so a hit titled by one carrier can be matched to another name the user mentions. Use this for anything that lives in the user's own records — 'what does my resume say about X', 'find the contract clause about termination', 'which email mentioned the invoice number'. For live public information use integrations.web.search instead; to open a specific known URL use integrations.web.fetch.",
    inputSchema: corpusSearchInput,
    execute: async (input, ctx): Promise<CorpusSearchToolResult> => {
      const hits = await ctx.corpus.search({ query: input.query });

      return { ok: true, query: input.query, hits };
    },
    // The evidence record (ADR-0124): each hit is a passage of one document, not its body.
    readEvidence: (output) =>
      itemEvidence(
        output.hits.map((hit) => ({
          ref: { kind: "record", store: "document", id: hit.documentId, depth: "hit" },
          item: hit,
        })),
      ),
  }),
];
