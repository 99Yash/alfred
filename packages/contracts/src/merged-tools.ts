import { assertNever } from "./errors";
import {
  appendArtifactInput,
  appendArtifactPageInput,
  appendArtifactSectionInput,
  corpusSearchInput,
  readChatHistoryInput,
  searchContextInput,
} from "./tool-schemas";
import {
  canonicalJson,
  fnv1a64,
  hashNameOfTool,
  MERGED_TOOL_NAMES,
  type MergedToolName,
  type ToolName,
} from "./tools";

/** A call of a current tool, mapped from a call of a merged tool. */
export interface MergedToolCall {
  toolName: ToolName;
  input: unknown;
}

/**
 * The current call for a call of a merged tool (run-surface.md decision 26). Only input at a
 * boundary uses it: a call that a checkpoint saved, a call of the model, and a staging row that
 * holds an old name. A reader of history keeps the old name. An old input that does not parse goes
 * to the first path unchanged, so the parse of dispatch refuses it with the message of the new
 * schema (for example, an unknown key), not the message of the old tool.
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

/**
 * The name and the input that a hash of a call holds. A merged write hashes as the old tool with
 * its old input (run-surface.md decision 26), so the old server and the new server make the same
 * key for one append. A read that a merge changed makes a new key: a read runs again safely. An
 * append input that does not parse hashes under its path, as no old call had it.
 */
function hashedCall(toolName: ToolName, input: unknown): readonly [string, unknown] {
  if (toolName !== "alfred.artifacts.append") return [hashNameOfTool(toolName), input];
  const parsed = appendArtifactInput.safeParse(input);

  if (!parsed.success) return [toolName, input];
  const { artifactId, section, page } = parsed.data;

  if (page === undefined) {
    return ["system.append_artifact_section", { artifactId, markdown: section }];
  }

  return ["system.append_artifact_page", { artifactId, title: page.title, html: page.html }];
}

/** The retry key of a tool call (decision 16 and decision 26). */
export function hashToolInput(toolName: ToolName, input: unknown): string {
  const [name, hashed] = hashedCall(toolName, input);

  return `fnv1a64:${fnv1a64(`${name}:${canonicalJson(hashed)}`)}`;
}

/**
 * Effect-ledger hash (#559a). Adds `target`, so the same args on another account are
 * a different effect. Separate from `hashToolInput`: changing that re-keys stored hashes.
 */
export function hashToolRequest(
  toolName: ToolName,
  input: unknown,
  target: string | undefined,
): string {
  const binding = target === undefined ? "" : `:${target}`;
  const [name, hashed] = hashedCall(toolName, input);

  return `req:fnv1a64:${fnv1a64(`${name}${binding}:${canonicalJson(hashed)}`)}`;
}
