import { INTEGRATION_DISPLAY_NAMES as NAMES } from "@alfred/contracts";
import { Brain, NotebookPen, type LucideIcon } from "lucide-react";
import type { IntegrationBrand } from "~/lib/integrations/integration-icons";

export interface MentionOption {
  value: string;
  label: string;
  subtitle: string;
  brand?: IntegrationBrand | undefined;
  icon?: LucideIcon | undefined;
}

export const MENTION_OPTIONS: ReadonlyArray<MentionOption> = [
  { value: "gmail", label: NAMES.gmail, brand: "gmail", subtitle: "Search your inbox" },
  {
    value: "calendar",
    label: NAMES.calendar,
    brand: "google_calendar",
    subtitle: "Today's events",
  },
  { value: "drive", label: NAMES.drive, brand: "google_drive", subtitle: "Docs and files" },
  { value: "slack", label: NAMES.slack, brand: "slack", subtitle: "Recent messages" },
  { value: "github", label: NAMES.github, brand: "github", subtitle: "Repos and PRs" },
  { value: "linear", label: NAMES.linear, brand: "linear", subtitle: "Issues" },
  { value: "web", label: "Web", brand: "web", subtitle: "Search the web" },
  { value: "memory", label: "Memory", icon: Brain, subtitle: "What Alfred remembers" },
  { value: "notes", label: "Notes", icon: NotebookPen, subtitle: "Your private notes" },
];

const BY_VALUE = new Map(MENTION_OPTIONS.map((o) => [o.value, o]));

export function getMentionOption(value: string | null | undefined): MentionOption | undefined {
  if (!value) return undefined;

  return BY_VALUE.get(value);
}

const BY_LABEL = new Map(MENTION_OPTIONS.map((o) => [o.label.toLowerCase(), o]));

/**
 * `@word` after the start or a non-word character, so `me@web.dev` stays text.
 * A label with a space cannot match; it then stays plain text, which is safe.
 */
const SENT_MENTION_RE = /(^|[^\w@])@([A-Za-z][\w]*)/g;

export type SentMessagePart =
  | { kind: "text"; at: number; text: string }
  | { kind: "mention"; at: number; option: MentionOption; label: string };

/**
 * Splits sent message text at each `@Label` of a known option. The composer's mention
 * `renderText` writes `@${label}`, so this is its reverse. An unknown `@word` stays text.
 */
export function splitSentMentions(text: string): SentMessagePart[] {
  const parts: SentMessagePart[] = [];
  let cursor = 0;

  for (const match of text.matchAll(SENT_MENTION_RE)) {
    const lead = match[1] ?? "";
    const word = match[2] ?? "";
    const option = BY_LABEL.get(word.toLowerCase());

    if (!option) continue;

    const start = match.index + lead.length;

    if (start > cursor) parts.push({ kind: "text", at: cursor, text: text.slice(cursor, start) });
    parts.push({ kind: "mention", at: start, option, label: word });
    cursor = start + 1 + word.length;
  }

  if (cursor < text.length) parts.push({ kind: "text", at: cursor, text: text.slice(cursor) });

  return parts;
}

export function filterMentionOptions(query: string): ReadonlyArray<MentionOption> {
  const q = query.trim().toLowerCase();

  if (!q) return MENTION_OPTIONS;

  return MENTION_OPTIONS.filter(
    (o) => o.label.toLowerCase().includes(q) || o.value.toLowerCase().includes(q),
  );
}
