/**
 * The app-wide keyboard shortcuts. Each handler matches its key with `matchesShortcut`, and
 * each hint prints it with `shortcutLabel`, so a hint cannot name a key the handler ignores.
 * A key that one component owns (⌘↵ in a form, ⌥digit on a question) stays in that component.
 */

/**
 * `mod`: ⌘ or Ctrl; either one matches. The hint shows ⌘ on Apple platforms and Ctrl elsewhere.
 * `meta`: ⌘ only, so the browser keeps Ctrl with the same key off Apple platforms.
 */
type ShortcutModifier = "mod" | "meta";

interface ShortcutSpec {
  /** `KeyboardEvent.key` in lower case. */
  readonly key: string;
  readonly modifier: ShortcutModifier;
  /** What the key does, for a list of shortcuts. */
  readonly description: string;
}

export const SHORTCUTS = {
  "palette.toggle": { key: "k", modifier: "mod", description: "Open or close search" },
  // Not ⌘N: the browser keeps it.
  "chat.new": { key: "j", modifier: "meta", description: "Start a new chat" },
  "thread.find": { key: "f", modifier: "mod", description: "Find in this chat" },
} as const satisfies Record<string, ShortcutSpec>;

export type ShortcutId = keyof typeof SHORTCUTS;

const APPLE_PLATFORM =
  typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/.test(navigator.userAgent);

/** False while an IME composes: the key belongs to the character, not to the app. */
export function matchesShortcut(event: KeyboardEvent, id: ShortcutId): boolean {
  if (event.isComposing) return false;

  if (event.altKey || event.shiftKey) return false;

  const spec: ShortcutSpec = SHORTCUTS[id];

  if (event.key.toLowerCase() !== spec.key) return false;

  return spec.modifier === "mod" ? event.metaKey || event.ctrlKey : event.metaKey && !event.ctrlKey;
}

/** "⌘K" on Apple platforms; "Ctrl+K" (or "Meta+J" for a ⌘-only key) elsewhere. */
export function shortcutLabel(id: ShortcutId): string {
  const spec: ShortcutSpec = SHORTCUTS[id];
  const key = spec.key.toUpperCase();

  if (APPLE_PLATFORM) return `⌘${key}`;

  return spec.modifier === "mod" ? `Ctrl+${key}` : `Meta+${key}`;
}
