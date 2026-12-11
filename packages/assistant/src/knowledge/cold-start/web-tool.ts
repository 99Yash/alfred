import { tool, untrustedText, type ToolSet } from "@alfred/ai";
import { z } from "zod";
import { runWebSearch } from "../web-search";

/**
 * A local `web_search` tool for cold-start's capped agent loops. It calls `runWebSearch`,
 * so each search logs its own `api_call_log` row. It avoids `alfred.run.agents.spawn`,
 * which is too slow for a signup callback. `citations` grows in place across the loop.
 * `runWebSearch` refuses a query with a value that code refuses (outbound-data.md rule 4), and the model gets
 * the fix hint as the result. `searchCount` counts only the searches that went out.
 */
export interface ColdStartWebTool {
  tools: ToolSet;
  citations: string[];
  searchCount: () => number;
}

export function buildColdStartWebTool(args: {
  userId: string;
  /** An omitted run meters as null, not "". */
  runId?: string | undefined;
  stepId?: string | undefined;
  abortSignal?: AbortSignal | undefined;
}): ColdStartWebTool {
  const citations: string[] = [];
  const seen = new Set<string>();
  let count = 0;

  const webSearch = tool({
    description:
      "Search the live web and get back a short, cited answer. Use focused, specific queries; pair the subject's full name with a distinguishing detail (employer, city, public handle, work email domain) so results disambiguate from other people with the same name. The query goes to a search engine, so it names only the subject and never holds an email address: a query with one is refused.",
    inputSchema: z.object({
      query: z
        .string()
        .min(1)
        .max(300)
        .describe(
          "A focused web search query that names the subject: the person's name, a public handle, or a domain. Never an email address.",
        ),
    }),
    execute: async ({ query }, { toolCallId }) => {
      const searched = await runWebSearch({
        query,
        userId: args.userId,
        runId: args.runId,
        stepId: args.stepId,
        abortSignal: args.abortSignal,
        idempotencyKey: toolCallId,
      });

      // Alfred's own fix hint, so it is not an untrusted element.
      if (!searched.ok) return searched.message;

      count++;
      const { answer, citations: cites } = searched;

      for (const c of cites) {
        if (c.url && !seen.has(c.url)) {
          seen.add(c.url);
          citations.push(c.url);
        }
      }

      // Web text, so the result is one untrusted element with the JSON inside it.
      return untrustedText(
        { source: "web", field: "web_search_result" },
        JSON.stringify({ answer, citations: cites }),
      );
    },
  });

  return { tools: { web_search: webSearch }, citations, searchCount: () => count };
}
