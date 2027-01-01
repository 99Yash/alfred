import {
  assertNever,
  httpErrorFromResponse,
  parseStoredCoordinates,
  PLACE_SETTING_KEY,
  PLACE_TEXT_MAX,
  storedPlaceLabel,
  weatherFallbackFor,
  type IanaTimezone,
  type Place,
  type PlaceArea,
} from "@alfred/contracts";
import type { UserSettings } from "@alfred/assistant/settings";
import { logger } from "@alfred/logging";
import { z } from "zod";

/**
 * The user's place (ADR-0117 decision 3). This is the one reader for every server consumer, as
 * `settings({ userId }).timezone()` is for the zone. A default never wins over what the user stated:
 *
 * 1. `preference`: the `location` setting. It holds coordinates with a label, or the user's own
 *    words ("Pune, India"), which the reader geocodes. `stated` is those words, or null.
 * 2. `timezone_default`: the city that `weatherFallbackFor` maps the zone to. A consumer must
 *    mark a value from this place as a fallback.
 * 3. `none`: Alfred knows no place.
 *
 * Words that the geocode does not match go on to the next step. Then `unplaced` holds them: the
 * default won over the user's own place, which is a defect for the operator log (decision 3), not
 * "no city". `fault`: the setting read or the geocode failed. That is temporary, so the reader does
 * not go on to a default.
 */
export type UserLocation =
  | { readonly basis: "preference"; readonly place: Place; readonly stated: string | null }
  | {
      readonly basis: "timezone_default";
      readonly place: Place;
      readonly unplaced: string | null;
    }
  | { readonly basis: "none"; readonly unplaced: string | null }
  | { readonly basis: "fault"; readonly step: "setting_read" }
  | { readonly basis: "fault"; readonly step: "geocode"; readonly stated: string };

/**
 * `signal`: the caller's deadline. The geocode also stops at `GEOCODE_TIMEOUT_MS`. The reader
 * does not throw: each fault is the `fault` basis, and a log line under `err`.
 */
export async function readUserLocation(args: {
  userId: string;
  settings: UserSettings;
  timezone: IanaTimezone;
  signal?: AbortSignal | undefined;
}): Promise<UserLocation> {
  let stored: unknown;

  try {
    stored = (await args.settings.get(PLACE_SETTING_KEY))?.value;
  } catch (err) {
    logger.warn({ err, userId: args.userId }, "[location] place setting read failed");

    return { basis: "fault", step: "setting_read" };
  }

  const coordinates = parseStoredCoordinates(stored);

  if (coordinates) return { basis: "preference", place: coordinates, stated: null };
  const stated = statedPlaceText(args.userId, stored);

  if (stated !== null) {
    const found = await geocode(args.userId, geocodeQueryOf(stated), args.signal);

    switch (found.kind) {
      case "placed":
        return { basis: "preference", place: found.place, stated };
      case "fault":
        return { basis: "fault", step: "geocode", stated };
      case "no_match":
        break;
      default:
        return assertNever(found, "geocode result");
    }
  }

  const fallback = weatherFallbackFor(args.timezone);

  return fallback
    ? { basis: "timezone_default", place: fallback, unplaced: stated }
    : { basis: "none", unplaced: stated };
}

/**
 * The user's place in the user's own words, for a consumer that needs a name and not
 * coordinates (chat). A time-zone default is not the user's place, so it gives `null`. Words that
 * Alfred could not place are still the user's own, so it gives them.
 */
export function statedLocationLabel(located: UserLocation): string | null {
  switch (located.basis) {
    case "preference":
      return located.stated ?? located.place.label;
    case "fault":
      return located.step === "geocode" ? located.stated : null;
    case "timezone_default":
    case "none":
      return located.unplaced;
    default:
      return assertNever(located, "user location basis");
  }
}

/**
 * The name of the place for a prompt, with no geocode: a prompt does not wait for the network.
 * Null when the user set no place.
 */
export async function readStatedPlace(
  userId: string,
  userSettings: UserSettings,
): Promise<string | null> {
  const stored = (await userSettings.get(PLACE_SETTING_KEY))?.value;

  return parseStoredCoordinates(stored)?.label ?? statedPlaceText(userId, stored);
}

/**
 * Open-Meteo answers a name search in well under a second. Five seconds covers a slow network,
 * and a chat turn waits for it at most one time in each process for each place.
 */
const GEOCODE_TIMEOUT_MS = 5_000;

/**
 * Candidates to read for one name, the most that Open-Meteo permits. Many cities share a name:
 * Springfield, New Jersey is not in the first 10. The answer has at most about 40 KB.
 */
const GEOCODE_CANDIDATES = 100;

const geocodeResponseSchema = z.object({
  results: z
    .array(
      z.object({
        name: z.string(),
        latitude: z.number(),
        longitude: z.number(),
        country: z.string().optional(),
        country_code: z.string().optional(),
        admin1: z.string().optional(),
        admin2: z.string().optional(),
      }),
    )
    .optional(),
});

type GeocodeCandidate = NonNullable<z.infer<typeof geocodeResponseSchema>["results"]>[number];

/**
 * One name to geocode. `qualifiers`: the parts after the first comma of the user's words. A match must
 * have each of them as its country or one of its regions.
 */
interface GeocodeQuery {
  readonly name: string;
  readonly qualifiers: readonly string[];
}

function geocodeQueryOf(stated: string): GeocodeQuery {
  const [name = stated, ...qualifiers] = stated
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

  return { name, qualifiers };
}

/**
 * The words of a place setting with no coordinates, inside `PLACE_TEXT_MAX`. Longer text is not a
 * place name.
 */
function statedPlaceText(userId: string, stored: unknown): string | null {
  const text = storedPlaceLabel(stored);

  if (text === null) return null;

  if (text.length > PLACE_TEXT_MAX) {
    logger.warn(
      { userId, length: text.length },
      "[location] place setting is too long to be a place name; not read",
    );

    return null;
  }

  return text;
}

type GeocodeResult =
  | { readonly kind: "placed"; readonly place: Place }
  | { readonly kind: "no_match" }
  | { readonly kind: "fault" };

/**
 * The place of each query that this process has geocoded; `null` is a miss. The setting keeps the
 * user's own words, so the process keeps the geocode. A restart costs one more request.
 */
const geocoded = new Map<string, Place | null>();

async function geocode(
  userId: string,
  query: GeocodeQuery,
  signal: AbortSignal | undefined,
): Promise<GeocodeResult> {
  const key = [query.name, ...query.qualifiers].join("|").toLowerCase();
  const cached = geocoded.get(key);

  if (cached !== undefined)
    return cached ? { kind: "placed", place: cached } : { kind: "no_match" };

  try {
    const url = new URL("https://geocoding-api.open-meteo.com/v1/search");
    url.searchParams.set("name", query.name);
    url.searchParams.set("count", String(GEOCODE_CANDIDATES));
    url.searchParams.set("language", "en");
    url.searchParams.set("format", "json");

    const deadline = AbortSignal.any([
      AbortSignal.timeout(GEOCODE_TIMEOUT_MS),
      ...(signal ? [signal] : []),
    ]);

    const res = await fetch(url, { signal: deadline });

    if (!res.ok) throw await httpErrorFromResponse("open-meteo-geocoding", res);

    const { results = [] } = geocodeResponseSchema.parse(await res.json());
    const match = bestMatch(results, query);
    const place = match ? placeOf(match) : null;

    // Keep a miss too: the same words give the same miss.
    geocoded.set(key, place);

    if (!place) {
      logger.warn(
        { userId, name: query.name, qualifiers: query.qualifiers },
        "[location] place setting has no geocode match",
      );

      return { kind: "no_match" };
    }

    return { kind: "placed", place };
  } catch (err) {
    // Not kept: a network fault can pass, so the next read tries again.
    logger.warn({ err, userId }, "[location] place setting geocode failed");

    return { kind: "fault" };
  }
}

/**
 * The candidate as a place. The administrative areas go with it, so a national warning feed can
 * match the place by its district (ADR-0117 decision 4).
 */
function placeOf(match: GeocodeCandidate): Place {
  const area: PlaceArea | undefined = match.country_code
    ? {
        countryCode: match.country_code.toUpperCase(),
        ...(match.admin1 ? { region: match.admin1 } : {}),
        ...(match.admin2 ? { district: match.admin2 } : {}),
      }
    : undefined;

  return {
    lat: match.latitude,
    lng: match.longitude,
    label: match.country ? `${match.name}, ${match.country}` : match.name,
    ...(area ? { area } : {}),
  };
}

/**
 * The first candidate that has each qualifier, because Open-Meteo puts the largest city first. With no
 * qualifier that is its top match. A second-level region counts only when no candidate matches
 * without it: "Franklin, Washington" is the one in the state, not the one in Washington Parish.
 */
function bestMatch(
  candidates: readonly GeocodeCandidate[],
  { qualifiers }: GeocodeQuery,
): GeocodeCandidate | undefined {
  const withEach = (regionsOf: (candidate: GeocodeCandidate) => (string | undefined)[]) =>
    candidates.find((candidate) =>
      qualifiers.every(
        (stated) =>
          regionsOf(candidate).some((region) => isRegion(region, stated)) ||
          inCountry(candidate, stated),
      ),
    );

  return withEach(({ admin1 }) => [admin1]) ?? withEach(({ admin1, admin2 }) => [admin1, admin2]);
}

/**
 * The stated name can leave out the kind of the region: "Brittany" is "Brittany Region", and "Delhi" is
 * "National Capital Territory of Delhi". Other words count: "Virginia" is not "West Virginia".
 */
function isRegion(region: string | undefined, stated: string): boolean {
  if (region === undefined) return false;
  const first = region.split(/\s+/).slice(0, stated.split(/\s+/).length);

  return sameName(first.join(" "), stated) || sameName(region.replace(/^.* of /, ""), stated);
}

const regionNames = new Intl.DisplayNames(["en"], { type: "region", fallback: "none" });

/** A two-letter or three-digit region code, the forms that `Intl.DisplayNames` accepts. */
const REGION_CODE = /^(?:[a-z]{2}|\d{3})$/i;

/** The English name of a region code ("US", or "UK", which ICU reads as "GB"), else `null`. */
function regionName(code: string): string | null {
  return REGION_CODE.test(code) ? (regionNames.of(code.toUpperCase()) ?? null) : null;
}

const LETTERS = "abcdefghijklmnopqrstuvwxyz".split("");

/** The region names of each language that ICU has, long and short. Empty before the first use. */
const regionNamesByLanguage: Intl.DisplayNames[] = [];

/**
 * The names of a country in each language, so no list of them lives here: "USA" and "Deutschland"
 * are German, and "U.K." is short English. The first use costs about 20 ms.
 */
function countryNames(code: string): string[] {
  if (regionNamesByLanguage.length === 0) {
    const languages = Intl.DisplayNames.supportedLocalesOf(
      LETTERS.flatMap((first) => LETTERS.map((second) => first + second)),
    );

    regionNamesByLanguage.push(
      ...languages.flatMap((language) =>
        (["long", "short"] as const).map(
          (style) => new Intl.DisplayNames([language], { type: "region", style, fallback: "none" }),
        ),
      ),
    );
  }

  return REGION_CODE.test(code)
    ? regionNamesByLanguage.flatMap((names) => names.of(code) ?? [])
    : [];
}

/**
 * The stated country as a code or a name, against the candidate's code and name. A code is never read
 * as a name: "SA" is Saudi Arabia, and it is also a short name of the United States in Gaelic.
 */
function inCountry({ country, country_code: code }: GeocodeCandidate, stated: string): boolean {
  const statedRegion = regionName(stated);

  if (statedRegion !== null) return code !== undefined && regionName(code) === statedRegion;

  return [country ?? [], code === undefined ? [] : countryNames(code)]
    .flat()
    .some((name) => sameName(name, stated));
}

const nameCollator = new Intl.Collator("en", { sensitivity: "base", ignorePunctuation: true });

/** Case, accent, and punctuation do not count ("Sao Paulo" is "São Paulo", "U.S.A." is "USA"). */
const sameName = (a: string, b: string): boolean => nameCollator.compare(a, b) === 0;
