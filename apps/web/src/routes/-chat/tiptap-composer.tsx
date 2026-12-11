import { getStringField } from "@alfred/contracts";
import Mention from "@tiptap/extension-mention";
import {
  EditorContent,
  NodeViewWrapper,
  ReactNodeViewRenderer,
  useEditor,
  type Editor,
  type JSONContent,
  type NodeViewProps,
} from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { useEffect, useImperativeHandle, useRef, type Ref } from "react";
import { cn } from "~/lib/utils";
import { COMPOSER_EDITOR_BOX, ComposerPlaceholder } from "./composer-editor-chrome";
import { MENTION_CHIP_CLASS, MentionChipContent } from "./mention-chip";
import { useMentionConnections } from "./mention-connection";
import { filterMentionOptions, getMentionOption, type MentionOption } from "./mention-options";

/** Touch or pen input: Enter inserts a newline there, since Shift+Enter is unreliable. */
function isCoarsePointer(): boolean {
  return typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches;
}

/** A text node may not be empty, so a blank line is an empty paragraph. */
function textToDoc(text: string): JSONContent {
  return {
    type: "doc",
    content: text
      .split("\n")
      .map((line) =>
        line
          ? { type: "paragraph", content: [{ type: "text", text: line }] }
          : { type: "paragraph" },
      ),
  };
}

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

export interface SuggestionRenderState {
  query: string;
  /** Insert the option as a mention node and close the popup. */
  command: (item: MentionOption) => void;
  /** Remove the `@<query>` range, to dismiss on Esc or outside click. */
  dismiss: () => void;
}

export interface TiptapComposerHandle {
  focusEnd: () => void;
  /** Insert a character at the caret, for type-anywhere. */
  insertText: (text: string) => void;
  /** Insert `@`, with a leading space if needed, to open the palette. */
  insertAtTrigger: () => void;
  clear: () => void;
  /** No text and no mentions. */
  isEmpty: () => boolean;
  /** The whole document, to put back later with `setJSON`. */
  getJSON: () => JSONContent;
  setJSON: (json: JSONContent) => void;
  /** Replace the document with plain text, one paragraph per line. */
  setText: (text: string) => void;
}

export interface TiptapComposerProps {
  ref?: Ref<TiptapComposerHandle> | undefined;
  initialJSON?: JSONContent | undefined;
  placeholder?: string | undefined;
  className?: string | undefined;
  disabled?: boolean | undefined;
  onChange: (text: string, json: JSONContent, isEmpty: boolean) => void;
  onSubmit: () => void;
  /** ⌘↵ / Ctrl+↵. Steers while a reply streams; otherwise the parent sends. */
  onSubmitNow?: (() => void) | undefined;
  /** Suggestion lifecycle. The parent renders the palette. */
  onSuggestionChange: (state: SuggestionRenderState | null) => void;
  /** Key handler while a suggestion is active. Return `true` to consume the key. */
  suggestionKeyDownRef: React.RefObject<((event: KeyboardEvent) => boolean) | null>;
  /** Dimmed suggested prompt in the empty editor. Tab accepts; Escape dismisses. */
  ghostText?: string | undefined;
  onGhostAccept?: (() => void) | undefined;
  onGhostDismiss?: (() => void) | undefined;
  /** A plain-text paste with no files. Return `true` to take it; the editor then inserts nothing. */
  onPasteText?: ((text: string) => boolean) | undefined;
  /** The owner's sent messages in this thread, oldest first. ArrowUp in an empty editor recalls them. */
  promptHistory?: readonly string[] | undefined;
}

/**
 * Tiptap composer. The suggestion plugin reports through `onSuggestionChange`; the parent renders the palette.
 * Key handling goes through a ref, so the editor is not recreated each render.
 */
export function TiptapComposer({
  ref,
  initialJSON,
  placeholder,
  className,
  disabled = false,
  onChange,
  onSubmit,
  onSubmitNow,
  onSuggestionChange,
  suggestionKeyDownRef,
  ghostText,
  onGhostAccept,
  onGhostDismiss,
  onPasteText,
  promptHistory,
}: TiptapComposerProps) {
  // Refs keep Tiptap's closures stable. An effect syncs them; a render-phase write can leak from a discarded render.
  const onChangeRef = useRef(onChange);
  const onSubmitRef = useRef(onSubmit);
  const onSubmitNowRef = useRef(onSubmitNow);
  const onSuggestionChangeRef = useRef(onSuggestionChange);
  const disabledRef = useRef(disabled);
  const ghostTextRef = useRef(ghostText);
  const onGhostAcceptRef = useRef(onGhostAccept);
  const onGhostDismissRef = useRef(onGhostDismiss);
  const onPasteTextRef = useRef(onPasteText);
  const promptHistoryRef = useRef(promptHistory);
  // The recalled entry and its text. A walk continues only while the editor still holds that text.
  const recallRef = useRef<PromptRecall | null>(null);
  // Skip Enter-submit while picking a mention.
  const suggestionOpenRef = useRef(false);
  useEffect(() => {
    onChangeRef.current = onChange;
    onSubmitRef.current = onSubmit;
    onSubmitNowRef.current = onSubmitNow;
    onSuggestionChangeRef.current = onSuggestionChange;
    disabledRef.current = disabled;
    ghostTextRef.current = ghostText;
    onGhostAcceptRef.current = onGhostAccept;
    onGhostDismissRef.current = onGhostDismiss;
    onPasteTextRef.current = onPasteText;
    promptHistoryRef.current = promptHistory;

    if (disabled) suggestionOpenRef.current = false;
  }, [
    onChange,
    onSubmit,
    onSubmitNow,
    onSuggestionChange,
    disabled,
    ghostText,
    onGhostAccept,
    onGhostDismiss,
    onPasteText,
    promptHistory,
  ]);

  const editor = useEditor({
    extensions: [
      StarterKit.configure({
        blockquote: false,
        codeBlock: false,
        heading: false,
        horizontalRule: false,
        bulletList: false,
        orderedList: false,
        listItem: false,
      }),
      Mention.extend({
        addNodeView() {
          return ReactNodeViewRenderer(MentionChipNodeView);
        },
      }).configure({
        // So `editor.getText()` keeps the mention.
        renderText({ node }) {
          const label =
            getStringField(node.attrs, "label") ?? getStringField(node.attrs, "id") ?? "";

          return `@${label}`;
        },
        // Backspace before a chip deletes all of it, not just to a stray `@`.
        deleteTriggerWithBackspace: true,
        HTMLAttributes: {
          class: "tiptap-mention-chip",
        },
        suggestion: {
          char: "@",
          allowSpaces: false,
          items: ({ query }) => Array.from(filterMentionOptions(query)),
          render: () => ({
            onStart: (props) => {
              suggestionOpenRef.current = true;
              onSuggestionChangeRef.current({
                query: props.query,
                command: (item) => props.command({ id: item.value, label: item.label }),
                dismiss: () => {
                  props.editor.chain().focus().deleteRange(props.range).run();
                },
              });
            },
            onUpdate: (props) => {
              onSuggestionChangeRef.current({
                query: props.query,
                command: (item) => props.command({ id: item.value, label: item.label }),
                dismiss: () => {
                  props.editor.chain().focus().deleteRange(props.range).run();
                },
              });
            },
            onExit: () => {
              suggestionOpenRef.current = false;
              onSuggestionChangeRef.current(null);
            },
            onKeyDown: ({ event }) => suggestionKeyDownRef.current?.(event) ?? false,
          }),
        },
      }),
    ],
    ...(initialJSON ? { content: initialJSON } : {}),
    autofocus: "end",
    editable: !disabled,
    editorProps: {
      attributes: {
        // `aria-label` is prohibited on a generic element; `role="textbox"` makes it valid.
        role: "textbox",
        "aria-multiline": "true",
        "aria-label": "Message",
        class: cn(
          "tiptap",
          COMPOSER_EDITOR_BOX,
          "wrap-break-word whitespace-pre-wrap outline-none",
          "max-h-64 overflow-y-auto",
          // Fade content scrolled under the padding instead of a hard clip.
          "mask-[linear-gradient(to_bottom,transparent,#000_10px,#000_calc(100%-8px),transparent)]",
          "[-webkit-mask-image:linear-gradient(to_bottom,transparent,#000_10px,#000_calc(100%-8px),transparent)]",
          "text-app-fg-4",
          "caret-app-purple-3",
          className ?? "",
        ),
      },
      // Runs before ProseMirror inserts the text. A file paste goes to the composer's `onPaste`.
      handlePaste: (_view, event) => {
        const data = event.clipboardData;

        if (!data || data.files.length > 0) return false;
        const text = data.getData("text/plain");

        return text.length > 0 && (onPasteTextRef.current?.(text) ?? false);
      },
      handleKeyDown: (view, event) => {
        if (disabledRef.current) return true;

        // The suggestion plugin handles its own keys.
        if (suggestionOpenRef.current) return false;

        if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          (onSubmitNowRef.current ?? onSubmitRef.current)();

          return true;
        }

        if (event.key === "Enter" && !event.shiftKey) {
          // Touch: Enter inserts a newline, as in mobile chat apps. Send uses the button.
          if (isCoarsePointer()) return false;
          event.preventDefault();
          onSubmitRef.current();

          return true;
        }

        if (
          (event.key === "ArrowUp" || event.key === "ArrowDown") &&
          !event.shiftKey &&
          !event.altKey &&
          !event.metaKey &&
          !event.ctrlKey &&
          !event.isComposing
        ) {
          const step = stepPromptRecall({
            direction: event.key === "ArrowUp" ? "older" : "newer",
            history: promptHistoryRef.current ?? [],
            recall: recallRef.current,
            draft: editor.getText({ blockSeparator: "\n" }),
            empty: editor.isEmpty,
            caretAtEdge: caretOnEdgeLine(view, event.key === "ArrowUp" ? "up" : "down"),
          });

          if (step) {
            event.preventDefault();
            recallRef.current = step.recall;
            editor.chain().setContent(textToDoc(step.text)).focus("end").run();

            return true;
          }
        }

        // Ghost text, only while empty. `editor` is set before any keydown fires.
        const ghostActive = Boolean(ghostTextRef.current) && editor.isEmpty;

        if (ghostActive && event.key === "Tab") {
          event.preventDefault();
          const ghost = ghostTextRef.current;

          if (ghost) {
            editor.chain().focus("end").insertContent(ghost).run();
            onGhostAcceptRef.current?.();
          }

          return true;
        }

        if (event.key === "Escape") {
          if (ghostActive) {
            onGhostDismissRef.current?.();

            return true;
          }

          // Blur so global shortcuts (⌘K) get the keys.
          if (view.dom instanceof HTMLElement) view.dom.blur();

          return false;
        }

        return false;
      },
    },
    onUpdate: ({ editor }) => {
      const empty = editor.isEmpty;
      onChangeRef.current(editor.getText(), editor.getJSON(), empty);
    },
  });

  const isEmpty = editor.isEmpty;

  useEffect(() => {
    editor.setEditable(!disabled);
  }, [editor, disabled]);

  useImperativeHandle(
    ref,
    () => ({
      focusEnd: () => editor.commands.focus("end"),
      insertText: (text) => {
        if (disabledRef.current) return;
        editor.chain().focus("end").insertContent(text).run();
      },
      insertAtTrigger: () => {
        if (disabledRef.current) return;
        // Suggestion's `allowedPrefixes` defaults to [' '], so the `@` needs a space or doc start before it.
        const { from } = editor.state.selection;
        const prev = from > 1 ? editor.state.doc.textBetween(from - 1, from, "\n", "\n") : "";
        const needsSpace = prev !== "" && prev !== " " && prev !== "\n";
        editor
          .chain()
          .focus()
          .insertContent(needsSpace ? " @" : "@")
          .run();
      },
      clear: () => editor.commands.clearContent(true),
      isEmpty: () => editor.isEmpty,
      getJSON: () => editor.getJSON(),
      setJSON: (json) => {
        editor.chain().setContent(json).focus("end").run();
      },
      setText: (text) => {
        editor.chain().setContent(textToDoc(text)).focus("end").run();
      },
    }),
    [editor],
  );

  const ghostVisible = Boolean(ghostText) && isEmpty && !disabled;

  return (
    <div className="relative">
      <EditorContent editor={editor} />
      {ghostVisible ? (
        <span
          aria-hidden
          className={cn(
            "pointer-events-none absolute inset-x-3 top-2",
            "flex items-center gap-1.5",
            "text-[15px] leading-7 font-medium tracking-tight text-app-fg-2",
          )}
        >
          <span className="min-w-0 truncate">{ghostText}</span>
          <kbd
            className={cn(
              "inline-flex h-[18px] shrink-0 items-center justify-center rounded-control-sm px-1.5",
              "font-sans text-[10.5px] leading-none font-medium",
              "bg-app-bg-a2 text-app-fg-2",
            )}
          >
            Tab
          </kbd>
        </span>
      ) : null}
      {placeholder && isEmpty && !ghostVisible ? (
        <ComposerPlaceholder>{placeholder}</ComposerPlaceholder>
      ) : null}
    </div>
  );
}

/**
 * Mention chip: an inline-block pill with glyph and label.
 * A chip can outlive its connection (disconnect after insert); then it dims and gets a tooltip.
 */
function MentionChipNodeView({ node }: NodeViewProps) {
  // Tiptap types `attrs` as `Record<string, any>`; read the two string fields.
  const id = getStringField(node.attrs, "id") ?? "";
  const label = getStringField(node.attrs, "label") ?? id;
  const option = getMentionOption(id);
  const connections = useMentionConnections();
  const disconnected = connections(id) === "connectable";

  return (
    <NodeViewWrapper
      as="span"
      data-mention={id}
      title={disconnected ? `@${label} is not connected` : undefined}
      className={MENTION_CHIP_CLASS}
    >
      <MentionChipContent option={option} label={label} disconnected={disconnected} />
      {disconnected ? <span className="sr-only">Not connected</span> : null}
    </NodeViewWrapper>
  );
}
