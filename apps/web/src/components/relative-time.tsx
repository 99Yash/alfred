import * as Tooltip from "@radix-ui/react-tooltip";
import { useNow } from "~/hooks/use-now";
import { formatFullDate, formatRelative, type RelativeFormat } from "~/lib/date-format";
import { Tip } from "~/routes/-chat/tip";

/** "5m ago" that moves on with the shared clock. For a label inside other text or a `title`. */
export function useRelativeTime(iso: string, format: RelativeFormat = {}): string {
  const now = useNow();

  return formatRelative(iso, { ...format, now });
}

/**
 * A relative time label that stays correct on screen, with the full date in a tooltip.
 * It brings its own tooltip provider, so it works outside the chat shell too.
 */
export function RelativeTime({
  iso,
  format,
  prefix,
  className,
}: {
  iso: string;
  format?: RelativeFormat | undefined;
  /** Text before the time, inside the same label: "Ran 5m ago". */
  prefix?: string | undefined;
  className?: string | undefined;
}) {
  const label = useRelativeTime(iso, format);
  const full = formatFullDate(iso);
  const text = prefix ? `${prefix} ${label}` : label;

  if (full === null) return <span className={className}>{text}</span>;

  return (
    <Tooltip.Provider delayDuration={300}>
      <Tip label={full}>
        <time dateTime={iso} className={className}>
          {text}
        </time>
      </Tip>
    </Tooltip.Provider>
  );
}
