import { IntegrationGlyph } from "~/lib/integrations/integration-icons";
import { cn } from "~/lib/utils";
import { splitSentMentions, type MentionOption } from "./mention-options";

/** The pill box of a mention chip. The composer node view and the sent bubble use the same box. */
export const MENTION_CHIP_CLASS = cn(
  "inline-flex items-center gap-[3px] align-baseline",
  "mx-px rounded-control-xs px-1.5 py-px",
  "bg-app-bg-a2 font-medium text-app-fg-4",
  "ring-1 ring-app-fg-a1/20 ring-inset",
  "text-[0.92em] leading-[1.35]",
  "cursor-default select-none",
);

/** The glyph and label inside a mention chip. The glyph marks it, so no `@` is drawn. */
export function MentionChipContent({
  option,
  label,
  disconnected = false,
}: {
  option: MentionOption | undefined;
  label: string;
  disconnected?: boolean;
}) {
  const Icon = option?.icon;

  return (
    <>
      <span aria-hidden className="inline-flex shrink-0 items-center">
        {option?.brand ? (
          <IntegrationGlyph brand={option.brand} size={11} />
        ) : Icon ? (
          <Icon
            size={11}
            strokeWidth={2}
            className={cn("text-app-fg-3", disconnected && "opacity-50")}
          />
        ) : null}
      </span>
      <span className={cn(disconnected && "opacity-60")}>{label}</span>
    </>
  );
}

/** Sent user text with each known `@Label` drawn as the same chip that the composer showed. */
export function SentMessageText({ text }: { text: string }) {
  return (
    <>
      {splitSentMentions(text).map((part) =>
        part.kind === "text" ? (
          <span key={part.at}>{part.text}</span>
        ) : (
          <span key={part.at} data-mention={part.option.value} className={MENTION_CHIP_CLASS}>
            <MentionChipContent option={part.option} label={part.label} />
          </span>
        ),
      )}
    </>
  );
}
