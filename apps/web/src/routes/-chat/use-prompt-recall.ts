import type { Editor } from "@tiptap/react";
import { useCallback, useEffect, useRef } from "react";

/** A recalled prompt: its place in the history and the text it put in the editor. */
interface PromptRecall {
  index: number;
  text: string;
}

/**
 * ArrowUp in an empty editor loads the last sent prompt. More ArrowUp and ArrowDown presses walk
 * the history only while the editor holds the recalled text unchanged; an edit ends the walk.
 * ArrowDown past the newest prompt empties the editor. `null` leaves the key to the editor.
 */
function stepPromptRecall({
  direction,
  history,
  recall,
  draft,
  empty,
  caretAtEdge,
}: {
  direction: "older" | "newer";
  /** Oldest first. */
  history: readonly string[];
  recall: PromptRecall | null;
  draft: string;
  empty: boolean;
  /** The caret is on the first line (older) or the last line (newer). */
  caretAtEdge: boolean;
}): { recall: PromptRecall | null; text: string } | null {
  if (!caretAtEdge) return null;
  const walking = recall !== null && recall.text === draft && history[recall.index] === recall.text;

  if (direction === "older") {
    if (!walking && !empty) return null;
    const index = walking ? recall.index - 1 : history.length - 1;
    const text = history[index];

    return text === undefined ? null : { recall: { index, text }, text };
  }

  if (!walking) return null;
  const index = recall.index + 1;
  const text = history[index];

  return text === undefined ? { recall: null, text: "" } : { recall: { index, text }, text };
}

/** The caret is on the first visual line of the document (`up`) or on its last (`down`). */
function caretOnEdgeLine(view: Editor["view"], direction: "up" | "down"): boolean {
  const { selection, doc } = view.state;

  if (!selection.empty) return false;
  const blockIndex = selection.$from.index(0);
  const edgeBlock = direction === "up" ? 0 : doc.childCount - 1;

  return blockIndex === edgeBlock && view.endOfTextblock(direction);
}

/**
 * Prompt recall for the composer. The returned key handler is stable, so Tiptap's closure can
 * hold it. It gives the text to load for a plain ArrowUp or ArrowDown, or `null` to pass the key on.
 */
export function usePromptRecall(
  promptHistory: readonly string[] | undefined,
): (editor: Editor, event: KeyboardEvent) => string | null {
  const historyRef = useRef(promptHistory);
  // The recalled entry and its text. A walk continues only while the editor still holds that text.
  const recallRef = useRef<PromptRecall | null>(null);
  useEffect(() => {
    historyRef.current = promptHistory;
  }, [promptHistory]);

  return useCallback((editor: Editor, event: KeyboardEvent) => {
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return null;

    if (event.shiftKey || event.altKey || event.metaKey || event.ctrlKey || event.isComposing) {
      return null;
    }

    const up = event.key === "ArrowUp";

    const step = stepPromptRecall({
      direction: up ? "older" : "newer",
      history: historyRef.current ?? [],
      recall: recallRef.current,
      draft: editor.getText({ blockSeparator: "\n" }),
      empty: editor.isEmpty,
      caretAtEdge: caretOnEdgeLine(editor.view, up ? "up" : "down"),
    });

    if (!step) return null;
    recallRef.current = step.recall;

    return step.text;
  }, []);
}
