import { untrustedText, type UntrustedTextElement } from "@alfred/ai";
import {
  OFFICIAL_WARNINGS_MAX,
  type IanaTimezone,
  type OfficialWarning,
  type OfficialWarningSource,
  type Place,
  type Sourced,
  type OfficialWarningsContribution,
} from "@alfred/contracts";
import { logger } from "@alfred/logging";
import { addDays, inZone, type LocalDateKey, type ZoneClock } from "@alfred/assistant/time";
import type { UserLocation } from "../../knowledge";
import {
  placeProvenance,
  officialWarningsProvenance,
  type CoverageGap,
  type PlaceNaming,
} from "../provenance";
import type { FeedRead, RankedWarning } from "./feed";
import { readGdacs } from "./gdacs";
import { readSachet, sachetCovers, sachetDistrict, type SachetDistrict } from "./sachet";

/**
 * One deadline for all feed reads of a gather. It starts after the place read. A cold Sachet read
 * is about 100 CAP files at six at a time, so it can take most of this. When the deadline or the
 * caller's `signal` stops a feed after its list read, the feed keeps what it read and counts the
 * rest as unread.
 */
const OFFICIAL_WARNINGS_DEADLINE_MS = 30_000;

/**
 * How a provenance reason names each feed. `name`: the feed. `unit`: what a partial read could not
 * read.
 */
const FEED_LABEL = {
  gdacs: { name: "GDACS", unit: "events" },
  ndma_sachet: { name: "NDMA Sachet", unit: "alerts" },
} as const satisfies Record<OfficialWarningSource, { name: string; unit: string }>;

/**
 * The official warnings whose area contains the user's place on the briefing day (ADR-0117
 * decision 4). GDACS is read for every place. NDMA Sachet is read when the place is in India and
 * its district has an LGD code. The reader does not throw: a feed that fails is a `read_failed`
 * statement, and the value holds the feeds that Alfred read. `signal` is the caller's cancel; the
 * reads stop on it or on `OFFICIAL_WARNINGS_DEADLINE_MS`, whichever comes first.
 */
export async function gatherOfficialWarnings(args: {
  userId: string;
  located: UserLocation;
  timezone: IanaTimezone;
  briefingDate: LocalDateKey;
  now: Date;
  signal: AbortSignal;
}): Promise<Sourced<OfficialWarningsContribution | null>> {
  const placed = placeProvenance("official_warnings", args.located, args.timezone);

  if (placed.place === null) return { value: null, provenance: [placed.statement] };

  const { place, naming, statement } = placed;

  const signal = AbortSignal.any([args.signal, AbortSignal.timeout(OFFICIAL_WARNINGS_DEADLINE_MS)]);
  const zone = inZone(args.timezone);
  const dayStart = zone.startOf(args.briefingDate);
  const dayEnd = zone.startOf(addDays(args.briefingDate, 1));
  const district = place.area === undefined ? null : sachetDistrict(place.area);

  const reads: readonly (readonly [OfficialWarningSource, Promise<FeedRead>])[] = [
    ["gdacs", readGdacs({ place, dayStart, dayEnd, signal })],
    ...(district === null
      ? []
      : [["ndma_sachet", readSachet({ district, dayEnd, now: args.now, signal })] as const]),
  ];

  const settled = await Promise.allSettled(reads.map(([, read]) => read));
  let readAny = false;
  const found: RankedWarning[] = [];
  const failures: string[] = [];

  for (const [i, result] of settled.entries()) {
    const [source] = reads[i] ?? [];

    if (source === undefined) continue;

    if (result.status === "rejected") {
      logger.warn(
        { err: result.reason, userId: args.userId, source },
        "[briefing.official-warnings] feed read failed",
      );
      failures.push(`The ${FEED_LABEL[source].name} read failed.`);
      continue;
    }

    const { unread, total } = result.value;
    const label = FEED_LABEL[source];

    readAny = true;
    found.push(...result.value.found);

    if (unread > 0) {
      failures.push(`${label.name}: ${unread} of ${total} ${label.unit} could not be read.`);
    }
  }

  const provenance = officialWarningsProvenance({
    fallback: statement,
    coverageGap: coverageGap(place, naming, district),
    failures,
    found: found.length,
  });

  if (!readAny) return { value: null, provenance };

  // `officialWarningSchema` gives `onset` in one UTC form, so the text order is the time order.
  const ranked = found.toSorted(
    (a, b) => a.rank - b.rank || a.warning.onset.localeCompare(b.warning.onset),
  );

  if (ranked.length > OFFICIAL_WARNINGS_MAX) {
    logger.warn(
      { userId: args.userId, found: ranked.length, kept: OFFICIAL_WARNINGS_MAX },
      "[briefing.official-warnings] warnings over the stored bound; the least severe are dropped",
    );
  }

  return {
    value: {
      items: ranked.slice(0, OFFICIAL_WARNINGS_MAX).map(({ warning }) => warning),
    },
    provenance,
  };
}

/**
 * The sentence that says that Alfred read only GDACS for the place, or `null` when Alfred read
 * each feed that covers the place. GDACS covers every place. Only India has a national feed today
 * (NDMA Sachet), so a place in another known country has no gap: no feed could be read there.
 *
 * - No `area`: a `location` preference, or a geocode with no country. Alfred does not know the
 *   country, so it cannot know whether a national feed covers the place.
 * - A place in India with no Sachet district: the geocode gave no district, or LGD does not have
 *   the district that it gave.
 *
 * Each sentence holds one name from `naming`, in words that code or the owner wrote, and each name
 * is inside `provenanceName`, so it fits the provenance bound. The geocoder's label goes beside the
 * sentence, not in it (`PlaceNaming`).
 */
function coverageGap(
  place: Place,
  naming: PlaceNaming,
  district: SachetDistrict | null,
): CoverageGap | null {
  const { name, geocodedPlace } = naming;

  if (place.area === undefined) {
    return {
      reason: `Alfred does not know the country of ${name}, so it read only the global GDACS feed and no national feed.`,
      geocodedPlace,
    };
  }

  if (sachetCovers(place.area) && district === null) {
    return {
      reason: `Alfred has no NDMA Sachet district for ${name}, so it read only the global GDACS feed.`,
      geocodedPlace,
    };
  }

  return null;
}

/**
 * One warning as prompt text: issuer, event, severity word, area, and its window in `zone`. It ends
 * with no full stop, so the reader closes the sentence. The composer seed (`officialWarningFacts`)
 * reads it. The feed writes the issuer, the event, the severity, and the area, so each one is in
 * its untrusted element (docs/theory/untrusted-text.md). Code writes the window.
 */
export function describeWarning(warning: OfficialWarning, zone: ZoneClock): string {
  const feedText = (field: string, text: string): UntrustedTextElement =>
    untrustedText({ source: "web", field: `warning_${field}` }, text);

  return (
    `${feedText("issuer", warning.issuer)}: ${feedText("event", warning.event)}. ` +
    `Severity: ${feedText("severity", warning.severity)}. Area: ${feedText("area", warning.area)}. ` +
    `From ${zone.format(new Date(warning.onset))} to ${zone.format(new Date(warning.expires))}`
  );
}
