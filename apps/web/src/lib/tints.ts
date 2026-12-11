/** Pastel tile classes, one `bg-app-{tone}-1 text-app-{tone}-4` pair per tone. */
export const APP_TINTS = {
  sky: "bg-app-sky-1 text-app-sky-4",
  blue: "bg-app-blue-1 text-app-blue-4",
  amber: "bg-app-amber-1 text-app-amber-4",
  yellow: "bg-app-yellow-1 text-app-yellow-4",
  purple: "bg-app-purple-1 text-app-purple-4",
  green: "bg-app-green-1 text-app-green-4",
  pink: "bg-app-pink-1 text-app-pink-4",
  orange: "bg-app-orange-1 text-app-orange-4",
} as const;

export type AppTint = keyof typeof APP_TINTS;

/**
 * Tints a person can get. Each `-4` meets AA on its own `-1` in both themes. Purple is out: it is
 * the accent and only 4:1 on its tint. Red is out: it means urgent.
 */
const PERSON_TINTS = [
  "blue",
  "sky",
  "green",
  "amber",
  "yellow",
  "pink",
  "orange",
] as const satisfies ReadonlyArray<AppTint>;

/**
 * One stable tint per person. Pass the email address when there is one, else the name, so one
 * sender keeps one color across the inbox, the thread, and the rail.
 */
export function personTint(key: string): AppTint {
  const seed = key.normalize("NFKC").trim().toLowerCase();
  let hash = 5381;

  for (const glyph of seed) {
    hash = (hash * 33 + (glyph.codePointAt(0) ?? 0)) | 0;
  }

  return PERSON_TINTS[Math.abs(hash) % PERSON_TINTS.length] ?? "sky";
}
