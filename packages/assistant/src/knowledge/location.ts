import {
  assertNever,
  getStringPath,
  httpErrorFromResponse,
  isRecord,
  PLACE_SETTING_KEY,
  PLACE_TEXT_MAX,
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

  const coordinates = parseStoredLocation(stored);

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

  return parseStoredLocation(stored)?.label ?? statedPlaceText(userId, stored);
}

/** A stored coordinate: a number, or a string `parseFloat` reads. `z.number()` rejects NaN and Infinity. */
const storedCoordSchema = z
  .union([z.number(), z.string().transform((value) => Number.parseFloat(value))])
  .pipe(z.number());

function parseStoredLocation(value: unknown): Place | null {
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

const placeTextSchema = z.string().trim().min(1);

/**
 * Open-Meteo answers a name search in well under a second. Five seconds covers a slow network,
 * and a chat turn waits for it at most one time in each process for each place.
 */
const GEOCODE_TIMEOUT_MS = 5_000;

/** Candidates to read for one name. Several cities share a name (Bhubaneswar is also in Bangladesh). */
const GEOCODE_CANDIDATES = 10;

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
 * One name to geocode. `qualifiers`: the parts after the first comma of the user's words; a match
 * must have one of them as its country or its first-level region.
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

/** The words of the place setting inside `PLACE_TEXT_MAX`. Longer text is not a place name. */
function statedPlaceText(userId: string, stored: unknown): string | null {
  const text = placeTextSchema.safeParse(stored);

  if (!text.success) return null;

  if (text.data.length > PLACE_TEXT_MAX) {
    logger.warn(
      { userId, length: text.data.length },
      "[location] place setting is too long to be a place name; not read",
    );

    return null;
  }

  return text.data;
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
    const match = results.find((candidate) => matchesQuery(candidate, query));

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
 * With no qualifier, Open-Meteo's top-ranked match counts. Otherwise the first candidate with a
 * qualifier as its country or first-level region.
 */
function matchesQuery(candidate: GeocodeCandidate, query: GeocodeQuery): boolean {
  if (query.qualifiers.length === 0) return true;

  return query.qualifiers.some(
    (qualifier) =>
      inCountry(candidate, qualifier) ||
      (candidate.admin1 !== undefined && sameName(candidate.admin1, qualifier)),
  );
}

const regionNames = new Intl.DisplayNames(["en"], { type: "region", fallback: "none" });

/** A two-letter or three-digit region code, the forms that `Intl.DisplayNames` accepts. */
const REGION_CODE = /^(?:[a-z]{2}|\d{3})$/i;

/** The English name of a region code ("US", or "UK", which ICU reads as "GB"), else `null`. */
function regionName(code: string): string | null {
  return REGION_CODE.test(code) ? (regionNames.of(code.toUpperCase()) ?? null) : null;
}

/** The stated country as a name or an ISO code, against the candidate's name and code. */
function inCountry(candidate: GeocodeCandidate, stated: string): boolean {
  const statedName = regionName(stated) ?? stated;

  if (candidate.country !== undefined && sameName(candidate.country, statedName)) return true;

  const codeName = candidate.country_code ? regionName(candidate.country_code) : null;

  return codeName !== null && sameName(codeName, statedName);
}

/** Case and accent do not count ("Sao Paulo" is "São Paulo"). */
function sameName(a: string, b: string): boolean {
  return a.localeCompare(b, "en", { sensitivity: "base" }) === 0;
}
