import { assertNever } from "./errors";
import {
  appendArtifactPageInput,
  appendArtifactSectionInput,
  corpusSearchInput,
  readChatHistoryInput,
  searchContextInput,
} from "./tool-schemas";
import { MERGED_TOOL_NAMES, type MergedToolName, type ToolName } from "./tools";

/** A call of a current tool, mapped from a call of a merged tool. */
export interface MergedToolCall {
  toolName: ToolName;
  input: unknown;
}

/**
 * The current call for a call of a merged tool (run-surface.md decision 26). Only input at a
 * boundary uses it: a call that a checkpoint saved, and a call of the model. A reader of history
 * keeps the old name. An old input that does not parse goes to the first path unchanged, so the
 * parse of dispatch refuses it with its message, as the old tool did.
 */
export function mergedToolCall(name: MergedToolName, input: unknown): MergedToolCall {
  const mapped = mapInput(name, input);

  return mapped ?? { toolName: MERGED_TOOL_NAMES[name].into[0], input };
}

function mapInput(name: MergedToolName, input: unknown): MergedToolCall | null {
  switch (name) {
    case "system.search_context": {
      const parsed = searchContextInput.safeParse(input);

      return parsed.success ? { toolName: "alfred.record.find", input: parsed.data } : null;
    }

    case "system.corpus_search": {
      const parsed = corpusSearchInput.safeParse(input);

      return parsed.success
        ? {
            toolName: "alfred.record.find",
            input: { query: parsed.data.query, source: "documents" },
          }
        : null;
    }

    case "system.read_chat_history": {
      const parsed = readChatHistoryInput.safeParse(input);

      if (!parsed.success) return null;
      const { mode, query, limit, kind, id } = parsed.data;

      if (mode === "search") {
        return {
          toolName: "alfred.record.find",
          input: { query, limit, source: "chat", thread: "current" },
        };
      }

      return { toolName: "alfred.record.get", input: { kind, id } };
    }

    case "system.append_artifact_section": {
      const parsed = appendArtifactSectionInput.safeParse(input);

      return parsed.success
        ? {
            toolName: "alfred.artifacts.append",
            input: { artifactId: parsed.data.artifactId, section: parsed.data.markdown },
          }
        : null;
    }

    case "system.append_artifact_page": {
      const parsed = appendArtifactPageInput.safeParse(input);

      if (!parsed.success) return null;
      const { artifactId, title, html } = parsed.data;

      return { toolName: "alfred.artifacts.append", input: { artifactId, page: { title, html } } };
    }

    default:
      return assertNever(name, "merged tool name");
  }
}
