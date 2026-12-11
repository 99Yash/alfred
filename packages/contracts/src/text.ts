/** Text folds for a reader. Not in `sanitize.ts`, which strips what Postgres cannot store. */

/**
 * Collapse whitespace runs to one space and trim. Display text only: this may
 * change, so keys, hashes, and dedup tokens keep their own fold, as
 * `loop-key.ts`'s `normalizeSubject` does.
 */
export function collapseWhitespace(text: string): string {
  // drift-ok: the one definition the `hand-rolled-whitespace-collapse` rule names.
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Remove characters that have no width, such as U+034F, U+200B to U+200F, and
 * U+FEFF. Marketing mail pads its preheader with long runs of these characters
 * and spaces. Gmail copies the padding into the snippet, so a one-line preview
 * overflows on blank text and ends in an ellipsis. A ZWJ (U+200D) after an
 * emoji stays, because it joins an emoji sequence. The model's copy of a mail
 * body uses it too, so the model does not read text that the owner cannot see
 * (#1891). The set includes the Unicode Tag characters.
 */
export function stripInvisibleChars(text: string): string {
  return text
    .replace(/[\p{Default_Ignorable_Code_Point}--[‍]]/gv, "")
    .replace(/(?<!\p{Extended_Pictographic}[️\p{Emoji_Modifier}]?)‍/gu, "");
}

/**
 * A character that a screen does not draw, or that changes the direction of the text near it:
 * C0 and C1 controls other than tab, line feed, and the CR of a CRLF; line and paragraph
 * separators; format characters (zero-width, bidi, and Tag characters); and the other
 * default-ignorable code points. A ZWJ between two emoji and one variation selector after an
 * emoji stay, because they only shape the emoji. A Tag character is always named, also inside a
 * flag, because it can carry hidden ASCII.
 */
const HIDDEN_CHAR =
  // oxlint-disable-next-line no-control-regex, no-misleading-character-class -- naming these characters is the purpose; the last class is a set to subtract, not a sequence.
  /(?<!\p{Extended_Pictographic}[\uFE0F\p{Emoji_Modifier}]?)\u200D|\u200D(?!\p{Extended_Pictographic})|(?<!\p{Emoji})[\uFE0E\uFE0F]|\r(?!\n)|[[\0-\x08\x0B-\x1F\x7F-\x9F\p{Zl}\p{Zp}\p{Cf}\p{Default_Ignorable_Code_Point}]--[\r\u200D\uFE0E\uFE0F]]/gv;

/** A run of text as it is, or one hidden character as its code point, such as `U+202E`. */
export interface RevealedPart {
  text: string;
  hidden: boolean;
}

/**
 * Text in parts, each hidden character (see `HIDDEN_CHAR`) named by its code point, so a
 * reader sees what the text holds. Display only: the value that is sent stays as it is. The
 * approval views use it, because a hidden character can change what a value says.
 */
export function revealHiddenChars(text: string): RevealedPart[] {
  const parts: RevealedPart[] = [];
  let end = 0;

  for (const match of text.matchAll(HIDDEN_CHAR)) {
    if (match.index > end) parts.push({ text: text.slice(end, match.index), hidden: false });
    const codePoint = match[0].codePointAt(0) ?? 0;

    parts.push({
      text: `U+${codePoint.toString(16).toUpperCase().padStart(4, "0")}`,
      hidden: true,
    });
    end = match.index + match[0].length;
  }

  if (end < text.length) parts.push({ text: text.slice(end), hidden: false });

  return parts;
}

/**
 * A value as text for a reader: a string as it is, anything else as JSON. A
 * missing value reads as `null`, because `JSON.stringify(undefined)` returns
 * `undefined`, not a string. `indent` pretty-prints the JSON form for a block
 * display. Display text only, like `collapseWhitespace`.
 */
export function toDisplayText(value: unknown, indent?: number): string {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- display text renders an unknown value; a string shows as it is, and any other value shows as JSON.
  return typeof value === "string" ? value : JSON.stringify(value ?? null, null, indent);
}
