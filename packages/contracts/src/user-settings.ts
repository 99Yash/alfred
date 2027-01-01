import { z } from "zod";
import { getStringPath, isNonBlankString, isRecord } from "./guards";

/**
 * The settings that hold a value about the user which code reads by its name (memory.md section 3.3
 * rule 10). A Note statement is words with no key, so no Note copies one of these values.
 */

/** Where the user lives: "Pune, India", or `{ lat, lng, label }`. */
export const PLACE_SETTING_KEY = "location";

/** What the user wants Alfred to know in each run, in the user's words. */
export const BACKGROUND_SETTING_KEY = "background";

/**
 * Longest place text. The longest official place name has 85 characters, and "city, region,
 * country" fits in 100. The text goes into a bounded provenance reason.
 */
export const PLACE_TEXT_MAX = 100;

/** Longest background text. A run reads it in each prompt. */
export const BACKGROUND_TEXT_MAX = 2_000;

/**
 * Why a setting cannot take the value of a claim: the text is too long, or a country has no confirmed
 * city that the place setting holds.
 */
export const SETTING_CLAIM_PROBLEMS = ["too_long", "no_city"] as const;

export type SettingClaimProblem = (typeof SETTING_CLAIM_PROBLEMS)[number];

/** A stored coordinate: a number, or a string `parseFloat` reads. `z.number()` rejects NaN and Infinity. */
const storedCoordSchema = z
  .union([z.number(), z.string().transform((value) => Number.parseFloat(value))])
  .pipe(z.number());

/** The coordinates of a stored place. Null for the user's own words, which a reader geocodes. */
export function parseStoredCoordinates(
  value: unknown,
): { lat: number; lng: number; label: string } | null {
  if (!isRecord(value)) return null;
  const lat = storedCoordSchema.safeParse(value.lat ?? value.latitude);
  const lng = storedCoordSchema.safeParse(value.lng ?? value.lon ?? value.longitude);

  if (!lat.success || !lng.success) return null;

  const label =
    getStringPath(value, "label") ??
    getStringPath(value, "city") ??
    getStringPath(value, "name") ??
    `${lat.data},${lng.data}`;

  return { lat: lat.data, lng: lng.data, label };
}

/**
 * The name of a stored place, as the server and the Settings card both show it. Null when the setting
 * holds no place.
 */
export function storedPlaceLabel(value: unknown): string | null {
  const text = isNonBlankString(value) ? value.trim() : null;

  return parseStoredCoordinates(value)?.label ?? text;
}
