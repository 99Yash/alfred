import { isPassThrough, type ChatErrorKind } from "@alfred/contracts";
import type { SyncedChatAttachment, SyncedChatMessage } from "@alfred/sync";
import { Check, Copy, CornerDownRight, RotateCcw } from "lucide-react";
import { Fragment, memo, useEffect, useMemo, useRef, useState } from "react";
import type { Components } from "react-markdown";
import ReactMarkdown from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import { altTextImageComponents, markdownComponents } from "~/components/markdown-renderer";
import { animateWords } from "~/lib/chat/animate-text";
import { cn } from "~/lib/utils";
import { AttachmentFileTile } from "./attachment-file-tile";
import { useAttachmentLightbox, type AttachmentOpener } from "./attachment-lightbox";
import { ConnectNudgeRows } from "./connect-nudge-rows";
import { useMarkdownImageMode } from "./published-transcript";
import { splitPersistedToolCalls } from "./connect-nudges";
import { ApprovalSettingRows, collectApprovalReasons } from "./approval-setting-rows";
import { splitQuote } from "./quote";
import { ReasoningSection } from "./reasoning-section";
import { quotableProps } from "./selection-quote";
import { SourcesStrip } from "./sources-strip";
import { healStreamingMarkdown } from "./streaming-markdown";
import { splitMarkdownBlocks } from "./markdown-blocks";
import { collectSources } from "./sources";
import { ToolCallGroup } from "./tool-call-group";
import { WorkflowRecoveryCta } from "./workflow-recovery-cta";
import { UsageLine } from "./usage-line";
import { MessageTime } from "./message-time";
import { SentMessageText } from "./mention-chip";
import { API_URL } from "~/lib/eden";

const MARKDOWN_CLASSES = cn(
  "[&_p]:leading-relaxed [&_p]:tracking-tight [&>*+*]:mt-6",
  // The citation pill keeps its look with its own `!` utilities.
  "[&_a]:text-app-purple-4 [&_a]:underline [&_a]:underline-offset-2",
  "[&_li]:my-0.5 [&_ol]:list-decimal [&_ol]:pl-5 [&_ul]:list-disc [&_ul]:pl-5",
  // Inline code only; fenced blocks render through the shared `pre` override.
  "[&_:not(pre)>code]:rounded-control-xs [&_:not(pre)>code]:bg-app-bg-2 [&_:not(pre)>code]:px-1 [&_:not(pre)>code]:py-0.5 [&_:not(pre)>code]:text-[0.9em]",
  "[&_h1]:text-lg [&_h1]:font-semibold [&_h2]:text-base [&_h2]:font-semibold",
  "[&_blockquote]:border-l-2 [&_blockquote]:border-app-fg-a1 [&_blockquote]:pl-3 [&_blockquote]:text-app-fg-3 [&_strong]:font-semibold",
  // GFM tables: the table scrolls inside the bubble, with row dividers and tabular figures.
  "[&_table]:block [&_table]:w-fit [&_table]:max-w-full [&_table]:overflow-x-auto",
  "[&_table]:border-collapse [&_table]:text-[13px] [&_table]:tabular-nums",
  "[&_thead_th]:border-b [&_thead_th]:border-app-fg-a3",
  "[&_th]:px-3 [&_th]:py-1.5 [&_th]:text-left [&_th]:font-medium [&_th]:whitespace-nowrap [&_th]:text-app-fg-4",
  "[&_td]:px-3 [&_td]:py-1.5 [&_td]:text-left [&_td]:align-top",
  "[&_tbody_tr]:border-b [&_tbody_tr]:border-app-fg-a1 [&_tbody_tr:last-child]:border-b-0",
  "[&_tbody_tr]:transition-colors [&_tbody_tr:hover]:bg-app-bg-2/60",
);

const REMARK_PLUGINS = [remarkGfm, remarkBreaks];

/**
 * Reply code stays 13px; the shared CodeBlock defaults to 11.5px. `CSSProperties` has no
 * custom properties, so the type adds this one.
 */
const REPLY_CODE_FONT_STYLE: React.CSSProperties & { "--md-code-fs": string } = {
  "--md-code-fs": "13px",
};

/**
 * Failed-turn copy by {@link ChatErrorKind}. The server sends a tag, never raw provider errors.
 * `retry: "none"` hides Retry when retrying cannot help.
 */
const FAILURE_PRESENTATION = {
  attachment: {
    message: "I couldn't read one of the attached files. I can try again with just your message.",
    retry: "without_attachments",
  },
  attachment_history: {
    message:
      "I couldn't read an image from earlier in this thread, and it'll keep affecting replies here. Start a new chat to continue.",
    retry: "none",
  },
  overloaded: { message: "I hit a brief glitch on my end.", retry: "same" },
  rate_limited: {
    message: "I'm getting a lot of requests right now. Give it a moment, then try again.",
    retry: "same",
  },
  spend_limited: {
    message:
      "My model budget is used up, so I can't reply right now. Top it up, then send your message again.",
    retry: "none",
  },
  timeout: {
    message: "That one ran long and I had to stop before finishing. Try again.",
    retry: "same",
  },
  too_long: {
    message: "This conversation got too long for me to continue. Start a new chat to keep going.",
    retry: "none",
  },
  generic: { message: "Something interrupted this reply.", retry: "same" },
} satisfies Record<
  ChatErrorKind,
  { message: string; retry: "same" | "without_attachments" | "none" }
>;

/** Failed rows with no `errorKind`: saved before it existed, or a kind this bundle does not know. */
const LEGACY_FAILURE = { message: "This reply didn't finish.", retry: "same" } as const;

const FAILURE_ACTION_CLASS = cn(
  "inline-flex shrink-0 items-center gap-1 rounded-control px-2 py-1 text-[13px] font-medium",
  "text-app-fg-3 hover:bg-app-red-2 hover:text-app-fg-4",
  "transition-[background-color,color] duration-150",
  "outline-none focus-visible:ring-2 focus-visible:ring-app-purple-2",
  "focus-visible:ring-offset-2 focus-visible:ring-offset-app-background",
);

/**
 * The reply reads the shared overrides: links open in a new tab, `"cite"` links become pills, fenced code uses `CodeBlock`.
 * Streaming adds a per-word reveal: each word fades up out of a blur.
 */
const STREAMING_COMPONENTS: Components = {
  ...markdownComponents,
  p: ({ children }) => <p>{animateWords(children)}</p>,
  li: ({ children }) => <li>{animateWords(children)}</li>,
};

/**
 * One slice of the reply. Memoized, so a streamed reply re-parses only the slice that grew;
 * `components` must keep its identity between renders for that.
 */
const MarkdownBlock = memo(function MarkdownBlock({
  text,
  components,
}: {
  text: string;
  components: Components;
}) {
  return (
    <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={components}>
      {text}
    </ReactMarkdown>
  );
});

/** Assistant markdown, with a caret and per-word reveal while streaming. */
export function AssistantMarkdown({ text, streaming }: { text: string; streaming?: boolean }) {
  const body = streaming ? healStreamingMarkdown(text, { math: false }) : text;

  // No `MarkdownRenderer` here, so merge its image override by hand. Keep it last so no remote `<img>` returns.
  const imageMode = useMarkdownImageMode();

  const components = useMemo(() => {
    const baseComponents = streaming ? STREAMING_COMPONENTS : markdownComponents;

    return imageMode === "alt-text"
      ? { ...baseComponents, ...altTextImageComponents("surface") }
      : baseComponents;
  }, [imageMode, streaming]);

  return (
    <div
      style={REPLY_CODE_FONT_STYLE}
      className={cn("text-sm leading-relaxed tracking-tight text-app-fg-4", MARKDOWN_CLASSES)}
    >
      {/* The "\n" between slices is the text node that one whole-text render puts between blocks. */}
      {splitMarkdownBlocks(body).map((block) => (
        <Fragment key={block.start}>
          {block.start > 0 ? "\n" : null}
          <MarkdownBlock text={block.text} components={components} />
        </Fragment>
      ))}
      {streaming ? (
        <span className="animate-chat-caret ml-0.5 inline-block h-4 w-[2px] translate-y-0.5 bg-app-fg-3 align-middle" />
      ) : null}
    </div>
  );
}

/** Attachments (ADR-0065) through the auth-gated proxy, with placeholders for pending or failed. */
function MessageAttachments({ attachments }: { attachments: SyncedChatAttachment[] }) {
  const lightbox = useAttachmentLightbox(
    attachments.map((a) => ({
      key: a.id,
      src: `${API_URL}/api/chat/attachments/${a.id}/content`,
      name: a.name,
      mime: a.mime,
      // Only ready images enter the preview; a PDF, a text file, or a pending row never does.
      ready: a.status === "ready",
    })),
  );

  return (
    <div className="mb-1.5 flex flex-wrap justify-end gap-2">
      {attachments.map((a) => (
        <MessageAttachment
          key={a.id}
          attachment={a}
          src={`${API_URL}/api/chat/attachments/${a.id}/content`}
          onOpen={lightbox.openerFor(a.id)}
        />
      ))}
      {lightbox.preview}
    </div>
  );
}

function AttachmentPlaceholder({ label, onRetry }: { label: string; onRetry?: () => void }) {
  const className =
    "grid size-40 place-items-center rounded-surface border border-app-fg-a1/30 bg-app-bg-2 px-2 text-center text-xs text-app-fg-3";

  if (onRetry) {
    return (
      <button type="button" onClick={onRetry} className={`${className} hover:bg-app-bg-3`}>
        {label}
      </button>
    );
  }

  return <div className={className}>{label}</div>;
}

function MessageAttachment({
  attachment,
  src,
  onOpen,
}: {
  attachment: SyncedChatAttachment;
  src: string;
  /** Set only for an attachment in the preview's image list. Passes the click through so the opener can keep the thumbnail for focus return. */
  onOpen?: AttachmentOpener | undefined;
}) {
  // Bump to remount the <img> and refetch after a load failure.
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [loadFailed, setLoadFailed] = useState(false);

  if (attachment.status !== "ready") {
    return (
      <AttachmentPlaceholder
        label={attachment.status === "failed" ? "Couldn't process" : "Processing…"}
      />
    );
  }

  if (loadFailed) {
    return (
      <AttachmentPlaceholder
        label="Couldn't load. Tap to retry."
        onRetry={() => {
          setLoadFailed(false);
          setLoadAttempt((n) => n + 1);
        }}
      />
    );
  }

  const className =
    "block size-40 overflow-hidden rounded-surface border border-app-fg-a1/30 bg-app-bg-2";

  // A PDF or text file has no image to show. Its tile opens the file in a new tab.
  if (!isPassThrough(attachment.mime)) {
    return (
      <a
        href={src}
        target="_blank"
        rel="noreferrer"
        aria-label={`Open ${attachment.name}`}
        className={cn(className, "app-focus hover:bg-app-bg-3")}
      >
        <AttachmentFileTile name={attachment.name} />
      </a>
    );
  }

  const thumbnail = (
    <img
      key={loadAttempt}
      src={src}
      alt={attachment.name}
      loading="lazy"
      decoding="async"
      className="size-full object-cover"
      onError={() => setLoadFailed(true)}
    />
  );

  if (onOpen) {
    return (
      <button
        type="button"
        aria-label={`Preview ${attachment.name}`}
        onClick={onOpen}
        className={cn(className, "app-focus cursor-zoom-in")}
      >
        {thumbnail}
      </button>
    );
  }

  return <div className={className}>{thumbnail}</div>;
}

/** A synced user or assistant message. */
export function MessageBubble({
  message,
  attachments,
  onRetry,
  onRetryWithoutAttachments,
}: {
  message: SyncedChatMessage;
  attachments?: SyncedChatAttachment[] | undefined;
  /** On a failed reply: re-send the user turn behind it. */
  onRetry?: (() => void) | undefined;
  /** When dropping attachments can recover the failed turn. */
  onRetryWithoutAttachments?: (() => void) | undefined;
}) {
  // For the copy button's text/html. Declared before the role branch, as hooks must be.
  const bodyRef = useRef<HTMLDivElement | null>(null);

  if (message.role === "user") {
    // A quoted reply (see `quote.ts`) shows its quote as a muted line above the bubble.
    const { quote, body } = splitQuote(message.content);

    return (
      <div className="flex flex-col items-end gap-1">
        {attachments && attachments.length > 0 ? (
          <MessageAttachments attachments={attachments} />
        ) : null}
        {quote ? (
          <div className="flex max-w-[80%] items-start gap-1.5 px-1 text-[13px] leading-snug text-app-fg-3">
            <CornerDownRight size={13} aria-hidden className="mt-0.5 shrink-0 text-app-fg-2" />
            <span className="line-clamp-3 whitespace-pre-wrap">{quote}</span>
          </div>
        ) : null}
        {body.length > 0 ? (
          // The time sits beside the bubble's last line, so it adds no height to the feed.
          <div className="group/sent flex w-full items-end justify-end gap-2">
            <MessageTime
              iso={message.createdAt}
              revealClassName="pb-1 group-hover/sent:opacity-100 group-has-focus-visible/sent:opacity-100"
            />
            <div className="max-w-[80%] min-w-0 rounded-surface bg-app-bg-2 px-4 py-2.5 text-sm leading-relaxed tracking-tight wrap-break-word whitespace-pre-wrap text-app-fg-4">
              <SentMessageText text={body} />
            </div>
          </div>
        ) : null}
      </div>
    );
  }

  // Connection bounces are repair offers, not cards (#378 item 3).
  const { cards: tools, nudges } = splitPersistedToolCalls(message.toolCalls ?? []);
  // The reasons of this turn's cards; the rows derive the settings (ADR-0130 amendment (c)).
  const approvalReasons = collectApprovalReasons(message.toolCalls ?? []);
  const sources = collectSources(tools);
  const failed = message.status === "failed";

  const failure = failed
    ? message.errorKind
      ? FAILURE_PRESENTATION[message.errorKind]
      : LEGACY_FAILURE
    : null;

  const failureMessage =
    failure?.retry === "without_attachments" && !onRetryWithoutAttachments
      ? "I couldn't read the attached file. Start a new chat with a different file, or send a text message instead."
      : failure?.message;

  return (
    <div className="group/reply flex flex-col gap-2">
      {message.reasoning && message.reasoning.trim().length > 0 ? (
        <ReasoningSection
          reasoning={message.reasoning}
          active={false}
          durationMs={message.reasoningMs}
          startedTs={null}
        />
      ) : null}
      {/* No `tools.length` gate: an all-bounced turn still has prose. */}
      <ToolCallGroup tools={tools} narration={message.narration ?? []} active={false} />
      <WorkflowRecoveryCta tools={tools} />
      {message.content.length > 0 ? (
        <div ref={bodyRef} {...quotableProps}>
          <AssistantMarkdown text={message.content} />
        </div>
      ) : null}
      <ConnectNudgeRows nudges={nudges} />
      <ApprovalSettingRows reasons={approvalReasons} threadId={message.threadId} />
      {sources.length > 0 ? <SourcesStrip sources={sources} /> : null}
      {failure ? (
        <div
          role="alert"
          className={cn(
            "inline-flex w-fit max-w-[80%] flex-wrap items-center gap-x-3 gap-y-1.5",
            "rounded-surface bg-app-red-1 px-3 py-2",
          )}
        >
          <p className="text-[13px] leading-snug text-app-red-4">{failureMessage}</p>
          {failure.retry === "same" && onRetry ? (
            <button type="button" onClick={onRetry} className={FAILURE_ACTION_CLASS}>
              <RotateCcw size={13} />
              Retry
            </button>
          ) : failure.retry === "without_attachments" && onRetryWithoutAttachments ? (
            <button
              type="button"
              onClick={onRetryWithoutAttachments}
              className={FAILURE_ACTION_CLASS}
            >
              <RotateCcw size={13} />
              Send without it
            </button>
          ) : null}
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-1">
        {message.content.length > 0 ? (
          <CopyMessageButton content={message.content} htmlRef={bodyRef} />
        ) : null}
        {message.usage ? (
          <div className="min-w-0">
            <UsageLine usage={message.usage} tone={failed ? "failed" : "ok"} />
          </div>
        ) : null}
        {/* `has-focus-visible`, not `focus-within`: a mouse click on Copy would latch `focus-within`. */}
        <MessageTime
          iso={message.createdAt}
          revealClassName="px-1 group-hover/reply:opacity-100 group-has-focus-visible/reply:opacity-100"
        />
      </div>
    </div>
  );
}

/** Copy the reply as text/html (pastes keep formatting) and markdown, or markdown alone without ClipboardItem. */
export function CopyMessageButton({
  content,
  htmlRef,
}: {
  content: string;
  htmlRef: React.RefObject<HTMLDivElement | null>;
}) {
  const [copied, setCopied] = useState(false);
  const resetTimerRef = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (resetTimerRef.current !== null) window.clearTimeout(resetTimerRef.current);
    },
    [],
  );

  const onCopy = () => {
    if (copied) return;
    const html = htmlRef.current?.innerHTML;

    const write =
      html && typeof ClipboardItem !== "undefined"
        ? navigator.clipboard.write([
            new ClipboardItem({
              "text/html": new Blob([html], { type: "text/html" }),
              "text/plain": new Blob([content], { type: "text/plain" }),
            }),
          ])
        : navigator.clipboard.writeText(content);

    write.then(
      () => {
        setCopied(true);

        if (resetTimerRef.current !== null) window.clearTimeout(resetTimerRef.current);
        resetTimerRef.current = window.setTimeout(() => setCopied(false), 1500);
      },
      () => {
        // Clipboard write can fail; stay quiet.
      },
    );
  };

  return (
    <div className="-ml-1.5 flex items-center">
      <button
        type="button"
        onClick={onCopy}
        aria-label={copied ? "Copied" : "Copy message"}
        title={copied ? "Copied" : "Copy message"}
        className={cn(
          "inline-flex size-7 items-center justify-center rounded-control-sm",
          "text-app-fg-2 hover:bg-app-bg-2 hover:text-app-fg-4",
          "transition-[background-color,color] duration-150",
          "outline-none focus-visible:ring-2 focus-visible:ring-app-purple-2",
          "focus-visible:ring-offset-2 focus-visible:ring-offset-app-background",
        )}
      >
        {copied ? <Check size={13} className="text-app-green-4" /> : <Copy size={13} />}
      </button>
    </div>
  );
}
