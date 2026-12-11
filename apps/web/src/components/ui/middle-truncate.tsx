/** One line of text that cuts in the middle, so the end of a name stays visible. */

import { collapseWhitespace } from "@alfred/contracts";
import type { HTMLAttributes } from "react";
import { cn } from "~/lib/utils";

interface MiddleTruncateProps extends Omit<HTMLAttributes<HTMLSpanElement>, "children" | "title"> {
  text: string;
  /** Characters kept after the cut. The cut moves back to a word start when one is near. */
  tail?: number | undefined;
}

const DEFAULT_TAIL = 8;

/** The cut does not move further back than this, so the head stays the larger part. */
const MAX_TAIL = 16;

/** A tail starts after one of these: "report.pdf", not "eport.pdf". */
const WORD_BREAK = /^[\s\-_./]$/;

let graphemeSegmenter: Intl.Segmenter | undefined;

function graphemes(text: string): string[] {
  graphemeSegmenter ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });

  return Array.from(graphemeSegmenter.segment(text), (part) => part.segment);
}

/** `tail` is empty when the text is too short to cut. */
function splitForMiddleTruncate(text: string, tail: number) {
  const chars = graphemes(text);

  if (chars.length <= tail + 4) return { head: text, tail: "" };

  let cut = chars.length - tail;

  for (let index = cut; index >= Math.max(1, chars.length - MAX_TAIL); index--) {
    if (WORD_BREAK.test(chars[index - 1] ?? "")) {
      cut = index;
      break;
    }
  }

  return { head: chars.slice(0, cut).join(""), tail: chars.slice(cut).join("") };
}

/**
 * The head takes the CSS ellipsis and the tail never shrinks, so no measurement is needed. The
 * `title` carries the full text. The parent sets font and color.
 */
export function MiddleTruncate({
  text,
  tail = DEFAULT_TAIL,
  className,
  ...rest
}: MiddleTruncateProps) {
  // Both parts render `pre`, so a space at the cut survives. Collapse runs as normal flow would.
  const split = splitForMiddleTruncate(collapseWhitespace(text), tail);

  return (
    <span
      title={text}
      className={cn("flex max-w-full min-w-0 overflow-hidden whitespace-pre", className)}
      {...rest}
    >
      <span className="min-w-0 overflow-hidden text-ellipsis">{split.head}</span>
      {split.tail ? <span className="shrink-0">{split.tail}</span> : null}
    </span>
  );
}
