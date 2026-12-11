/**
 * The one line on the chat card of `alfred.record.find` (owner decision, 2026-12-11;
 * docs/theory/product-flow.md §5, "The record.find card line"). Code writes the first line from
 * the facts of the result. A model can write a better line after the turn, and that line
 * replaces the code line. Each guard falls back to the code line.
 */

import { z } from "zod";

import { decodeHtmlEntities } from "./html-entities";
import { collapseWhitespace, stripInvisibleChars } from "./text";
import { currentToolName, type ToolName } from "./tools";

const RECORD_FIND_TOOL = "alfred.record.find" satisfies ToolName;

/** The longest line a card shows, model line or code line. */
const CARD_LINE_MAX_CHARS = 90;

/** A stored or published card line. The wire schemas read it with `.catch`, so a bad line drops alone. */
export const cardLineSchema = z.string().min(1).max(CARD_LINE_MAX_CHARS);

/** The most sources that a code line names. Each source is a registered Context Search source. */
const CODE_LINE_MAX_SOURCES = 5;

/**
 * The facts of one `alfred.record.find` result. They are numbers and source ids, which the lossy
 * tool preview keeps: it cuts strings and lists, never a number or a short object.
 */
export const recordFindFactsSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("records"),
    included: z.number().int().nonnegative(),
    omitted: z.number().int().nonnegative(),
    /** Source id and its count of included cards, in rank order of the first card. */
    sources: z
      .array(z.object({ source: z.string().min(1).max(40), count: z.number().int().positive() }))
      .max(CODE_LINE_MAX_SOURCES),
  }),
  z.object({ kind: z.literal("chat"), matches: z.number().int().nonnegative() }),
]);

export type RecordFindFacts = z.infer<typeof recordFindFactsSchema>;

/** The context read: `sources` is absent on a result from before the field. */
const recordsResultSchema = z.object({
  mode: z.undefined().optional(),
  ok: z.literal(true),
  includedCount: z.number().int().nonnegative(),
  omittedCount: z.number().int().nonnegative(),
  sources: z.record(z.string(), z.number()).optional().catch(undefined),
});

/** The keyword search of one thread. `matchCount` is absent on a result from before the field. */
const chatResultSchema = z.object({
  mode: z.literal("search"),
  ok: z.literal(true),
  matchCount: z.number().int().nonnegative().optional(),
  results: z.array(z.unknown()).optional(),
});

/**
 * The facts of an `alfred.record.find` result: the full result or its parsed preview. `null` for
 * a failed read or a shape that is not a `record.find` result.
 */
export function recordFindFacts(result: unknown): RecordFindFacts | null {
  const chat = chatResultSchema.safeParse(result);

  if (chat.success) {
    return { kind: "chat", matches: chat.data.matchCount ?? chat.data.results?.length ?? 0 };
  }

  const records = recordsResultSchema.safeParse(result);

  if (!records.success) return null;

  const sources = Object.entries(records.data.sources ?? {})
    .filter(([source, count]) => source.length > 0 && Number.isInteger(count) && count > 0)
    .slice(0, CODE_LINE_MAX_SOURCES)
    .map(([source, count]) => ({ source: source.slice(0, 40), count }));

  return {
    kind: "records",
    included: records.data.includedCount,
    omitted: records.data.omittedCount,
    sources,
  };
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** The line from facts only, for example "7 results · documents, chat · 3 left out". */
function codeLineOfFacts(facts: RecordFindFacts): string {
  if (facts.kind === "chat") {
    return facts.matches === 0
      ? "No matches in the chat"
      : `${plural(facts.matches, "match", "matches")} in the chat`;
  }

  const parts = [facts.included === 0 ? "No results" : plural(facts.included, "result", "results")];

  // A source id is a registry id, so the line shows it as it is, with no word for each source.
  if (facts.sources.length > 0) {
    parts.push(facts.sources.map(({ source }) => source.replaceAll("-", " ")).join(", "));
  }

  if (facts.omitted > 0) parts.push(`${facts.omitted} left out`);

  return capCardLine(parts.join(" · "));
}

/**
 * The code line of one chat card, or `null` when the card is not a succeeded `alfred.record.find`
 * call or its result has no facts. A call from before the merge keeps its old name and its old
 * card (run-surface.md decision 26), so only the current path matches.
 */
export function recordFindCodeLine(call: {
  readonly toolName: string;
  readonly status: string;
  readonly result: unknown;
}): string | null {
  if (currentToolName(call.toolName) !== RECORD_FIND_TOOL || call.status !== "succeeded") {
    return null;
  }

  const facts = recordFindFacts(call.result);

  return facts ? codeLineOfFacts(facts) : null;
}

/** Cut a line to {@link CARD_LINE_MAX_CHARS} at a word end, with an ellipsis. */
function capCardLine(line: string): string {
  if (line.length <= CARD_LINE_MAX_CHARS) return line;

  // Keep a surrogate pair whole: a lone high surrogate at the cut goes.
  const cut = line.slice(0, CARD_LINE_MAX_CHARS - 1).replace(/[\uD800-\uDBFF]$/, "");
  const space = cut.lastIndexOf(" ");
  const kept = space >= CARD_LINE_MAX_CHARS / 2 ? cut.slice(0, space) : cut;

  return `${kept.trimEnd()}…`;
}

/**
 * Clean a model line to plain text, or `null` when nothing usable remains. Code, not the prompt,
 * holds each rule: no URL, no markdown, no HTML, one line of collapsed whitespace, and at most
 * {@link CARD_LINE_MAX_CHARS} characters. A line with no letter and no digit is empty.
 */
export function cleanCardLine(raw: string): string | null {
  // Control characters go, except the line breaks that the list-mark rule below reads.
  let line = stripInvisibleChars(raw).replace(/[^\P{Cc}\n]/gu, " ");

  // Entities first, so an escaped tag is a tag when the tag rule runs. An unknown entity goes.
  line = decodeHtmlEntities(line).replace(/&#?[a-z0-9]+;/gi, " ");
  line = line.replace(/<[^>]*>/g, " ");
  // A markdown link or image keeps its text and loses its target.
  line = line.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1");
  line = line.replace(/\b(?:https?|ftp|mailto|file|data|javascript):\S*/gi, " ");
  line = line.replace(/\bwww\.\S+/gi, " ");
  // Markdown marks: a heading, quote, or list mark at the start of a line, then emphasis, code,
  // strike, and table bars anywhere.
  line = line.replace(/^[ \t]*(?:#{1,6}|>+|[-+•]|\d+[.)])[ \t]+/gm, "");
  line = line.replace(/[*`~|]/g, "");
  line = line.replace(/(^|\s)_+|_+(?=\s|$)/g, "$1");
  line = collapseWhitespace(line);
  line = line.replace(/^["'“”‘’]+|["'“”‘’]+$/g, "").trim();

  if (!/[\p{L}\p{N}]/u.test(line)) return null;

  return capCardLine(line);
}
