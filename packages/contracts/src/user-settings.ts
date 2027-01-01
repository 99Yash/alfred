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
