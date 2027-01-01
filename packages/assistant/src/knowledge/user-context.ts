import { db } from "@alfred/db";
import { integrationCredentials, memoryChunks, type UserFact, userFacts } from "@alfred/db/schemas";
import {
  assertNever,
  isNonBlankString,
  UNCONFIRMED_CLAIM_LABEL,
  type ClaimAuthor,
  type CorrespondentHistory,
  type IanaTimezone,
} from "@alfred/contracts";
import { and, asc, desc, eq, gt, inArray, isNull, lte, or } from "drizzle-orm";
import {
  settings,
  userIdentity,
  type UserIdentity,
  type UserSettings,
} from "@alfred/assistant/settings";
import { USER_FACING_MEMORY_CHUNK_KINDS } from "./chunks";
import { readCorrespondents } from "./correspondents";
import { proposalText } from "./claim-notes";
import { factTimes, readBackground, readHeldStatements } from "./note-reads";
import { readUserLocation, statedLocationLabel } from "./location";
import { inZone } from "@alfred/assistant/time";
import { logger } from "@alfred/logging";

/** Sections `include` can select. */
type UserContextSection =
  | "profile"
  | "integrations"
  | "facts"
  | "preferences"
  | "people"
  | "recent_memory";

export interface ReadUserContextOptions {
  /** The exact address for the people section (ADR-0127), also for a first mail. */
  subjectEmail?: string | undefined;
  /** Words matched against correspondent names and addresses (ADR-0127), until name links. */
  query?: string | undefined;
  /** Only these sections are filled; profile is always kept. Bounded either way. */
  include?: readonly UserContextSection[] | undefined;
  /** The caller's bind for this user. Pass it so `preferences` reuses its load; else a new bind. */
  settings?: UserSettings | undefined;
}

export interface UserContext {
  profile: {
    name: UserIdentity["name"];
    email: UserIdentity["primaryEmail"];
    currentCompany: string | null;
    currentRole: string | null;
    currentWork: string | null;
    currentLocation: string | null;
    bioSummary: string | null;
    identityFacts: Array<{
      key: string;
      value: string;
      confidence: number;
    }>;
  };
  activeIntegrations: Array<{
    provider: string;
    accountLabel: string | null;
  }>;
  /**
   * The statements of the Notes that hold now, what the user said or confirmed first. Then the
   * claims that wait for the user. What the user has not confirmed is weak evidence and carries
   * `label` (docs/theory/memory.md §9 Q6).
   */
  facts: Array<{
    /** The person or the thing that the text is about. Null for the user. */
    about: string | null;
    text: string;
    label?: typeof UNCONFIRMED_CLAIM_LABEL;
    /** On a fact that starts later, at `trueFrom`. */
    notTrueYet?: true;
    /** An instant in the zone of the user, as the Note tools give it. Absent when unknown. */
    trueFrom?: string;
    trueUntil?: string;
  }>;
  preferences: Array<{
    key: string;
    value: unknown;
  }>;
  /** Mail history for exact addresses, query matches, or the most recently written to. */
  people: CorrespondentHistory[];
  recentMemory: Array<{
    kind: string;
    preview: string;
    /** On the cold-start summary: a model's synthesis of web pages that the user never confirmed. */
    label?: typeof UNCONFIRMED_CLAIM_LABEL;
  }>;
}

const FACT_LIMIT = 30;

const PREF_LIMIT = 50;

/**
 * The keys of the profile that a confirmed claim gives. The place and the background text come from
 * Settings (memory.md section 3.3 rule 10).
 */
const IDENTITY_FACT_KEYS = ["employer", "work_summary", "job_title"] as const;

type IdentityFactKey = (typeof IDENTITY_FACT_KEYS)[number];

const MEMORY_LIMIT = 6;

const MEMORY_PREVIEW_CHARS = 900;

type FactContextRow = Pick<
  UserFact,
  | "id"
  | "key"
  | "value"
  | "confidence"
  | "author"
  | "status"
  | "validFrom"
  | "validUntil"
  | "updatedAt"
  | "createdAt"
>;

type StringFactContextRow = FactContextRow & { value: string };

const FACT_COLUMNS = {
  id: userFacts.id,
  key: userFacts.key,
  value: userFacts.value,
  confidence: userFacts.confidence,
  author: userFacts.author,
  status: userFacts.status,
  validFrom: userFacts.validFrom,
  validUntil: userFacts.validUntil,
  updatedAt: userFacts.updatedAt,
  createdAt: userFacts.createdAt,
} as const;

/** Keyed by plain `string`, so a non-identity key reads `undefined` and sorts last. */
const identityKeyRank: ReadonlyMap<string, number> = new Map<IdentityFactKey, number>(
  IDENTITY_FACT_KEYS.map((key, index) => [key, index]),
);

function isIdentityFactKey(key: string): key is IdentityFactKey {
  return identityKeyRank.has(key);
}

function stringIdentityValue(rows: FactContextRow[], key: IdentityFactKey): string | null {
  const value = rows.find((row) => row.key === key)?.value;

  return isNonBlankString(value) ? value : null;
}

/** The user's own claim outranks a claim that the agent concluded and the user confirmed. */
function authorRank(author: ClaimAuthor): number {
  switch (author) {
    case "user":
      return 0;
    case "agent":
      return 1;
    default:
      return assertNever(author, "claim author");
  }
}

function timestampMs(value: Date | null): number {
  return value?.getTime() ?? Number.NEGATIVE_INFINITY;
}

function sortIdentityFacts<T extends FactContextRow>(rows: T[]): T[] {
  return rows.toSorted((a, b) => {
    const rankA = identityKeyRank.get(a.key) ?? Number.MAX_SAFE_INTEGER;
    const rankB = identityKeyRank.get(b.key) ?? Number.MAX_SAFE_INTEGER;

    return rankA - rankB;
  });
}

/** The rows are confirmed: each is the user's own claim or carries the user's confirm (ADR-0123). */
function profileIdentityFacts(rows: FactContextRow[]): StringFactContextRow[] {
  const candidates = rows.filter(
    (row): row is StringFactContextRow =>
      isIdentityFactKey(row.key) && typeof row.value === "string" && !!row.value.trim(),
  );

  return bestIdentityFacts(candidates);
}

function compareIdentityCandidates(a: FactContextRow, b: FactContextRow): number {
  const authorDiff = authorRank(a.author) - authorRank(b.author);

  if (authorDiff !== 0) return authorDiff;

  if (a.confidence !== b.confidence) return b.confidence - a.confidence;
  const updatedDiff = timestampMs(b.updatedAt) - timestampMs(a.updatedAt);

  if (updatedDiff !== 0) return updatedDiff;
  const createdDiff = timestampMs(b.createdAt) - timestampMs(a.createdAt);

  if (createdDiff !== 0) return createdDiff;

  return b.id.localeCompare(a.id);
}

function bestIdentityFacts<T extends FactContextRow>(rows: T[]): T[] {
  const byKey = new Map<IdentityFactKey, T>();

  for (const row of rows) {
    if (!isIdentityFactKey(row.key)) continue;
    const existing = byKey.get(row.key);

    if (!existing || compareIdentityCandidates(row, existing) < 0) byKey.set(row.key, row);
  }

  return sortIdentityFacts([...byKey.values()]);
}

/**
 * Alfred's bounded user context, with mail history in the people section (ADR-0127).
 * One row that the user-context read delivered, for the evidence record of a script read
 * (ADR-0124 amendment 2026-11-18). `item` is the row as the context gives it.
 */
export interface UserContextItem {
  store: string;
  id: string;
  depth: "hit" | "body";
  version?: string;
  item: unknown;
}

type FactItem = UserContextItem & { item: UserContext["facts"][number] };

export async function readUserContext(
  userId: string,
  options: ReadUserContextOptions = {},
): Promise<UserContext> {
  return (await readUserContextItems(userId, options)).context;
}

/** {@link readUserContext}, with the id of each row that it delivered. */
export async function readUserContextItems(
  userId: string,
  options: ReadUserContextOptions = {},
): Promise<{ context: UserContext; items: UserContextItem[] }> {
  const now = new Date();

  const wants = (section: UserContextSection): boolean =>
    !options.include || options.include.includes(section);

  const subjectEmail = options.subjectEmail?.trim().toLowerCase() || undefined;
  const userSettings = options.settings ?? settings({ userId });

  const [
    identity,
    integrationRows,
    heldRows,
    proposalRows,
    identityFactRowsRaw,
    prefRows,
    people,
    memoryRows,
    currentLocation,
    bioSummary,
    timezone,
  ] = await Promise.all([
    userIdentity({ userId }),
    wants("integrations")
      ? db()
          .select({
            id: integrationCredentials.id,
            provider: integrationCredentials.provider,
            accountLabel: integrationCredentials.accountLabel,
          })
          .from(integrationCredentials)
          .where(
            and(
              eq(integrationCredentials.userId, userId),
              eq(integrationCredentials.status, "active"),
            ),
          )
          .orderBy(asc(integrationCredentials.provider), asc(integrationCredentials.accountLabel))
      : Promise.resolve([]),
    wants("facts") ? readHeldStatements(userId, FACT_LIMIT) : Promise.resolve([]),
    wants("facts")
      ? db()
          .select(FACT_COLUMNS)
          .from(userFacts)
          .where(
            and(
              eq(userFacts.userId, userId),
              eq(userFacts.status, "proposed"),
              or(isNull(userFacts.validUntil), gt(userFacts.validUntil, now)),
            ),
          )
          .orderBy(desc(userFacts.confidence), desc(userFacts.updatedAt), desc(userFacts.createdAt))
          .limit(FACT_LIMIT)
      : Promise.resolve([]),
    // Not gated on `facts`: `profile` must hold identity even when only profile is requested (#329).
    // Selection is in code, so the author can outrank recency. The profile says what is current, so a
    // claim that starts later is not in it.
    db()
      .select(FACT_COLUMNS)
      .from(userFacts)
      .where(
        and(
          eq(userFacts.userId, userId),
          eq(userFacts.status, "confirmed"),
          or(isNull(userFacts.validFrom), lte(userFacts.validFrom, now)),
          or(isNull(userFacts.validUntil), gt(userFacts.validUntil, now)),
          inArray(userFacts.key, [...IDENTITY_FACT_KEYS]),
        ),
      )
      .orderBy(userFacts.key, desc(userFacts.confidence), desc(userFacts.updatedAt)),
    // Ordered by key; the first PREF_LIMIT rows, as before.
    wants("preferences")
      ? userSettings.all().then((rows) => rows.slice(0, PREF_LIMIT))
      : Promise.resolve([]),
    wants("people")
      ? readCorrespondents(
          userId,
          subjectEmail
            ? [subjectEmail]
            : options.query
              ? { query: options.query }
              : { recent: true },
        )
      : Promise.resolve([]),
    wants("recent_memory")
      ? db()
          .select({ id: memoryChunks.id, kind: memoryChunks.kind, content: memoryChunks.content })
          .from(memoryChunks)
          .where(
            and(
              eq(memoryChunks.userId, userId),
              // `extraction_run` is bookkeeping, not user memory (#1052).
              inArray(memoryChunks.kind, [...USER_FACING_MEMORY_CHUNK_KINDS]),
            ),
          )
          .orderBy(desc(memoryChunks.createdAt))
          .limit(MEMORY_LIMIT)
      : Promise.resolve([]),
    readCurrentLocation(userId, userSettings),
    // These two share the one load of the bind, so the zone adds no new way to fail.
    readBackground(userSettings),
    userSettings.timezone(),
  ]);

  const profileIdentityRows = profileIdentityFacts(identityFactRowsRaw);

  const profile = {
    name: identity.name,
    email: identity.primaryEmail,
    // DTO names stay stable; they map from canonical keys (#330).
    currentCompany: stringIdentityValue(profileIdentityRows, "employer"),
    currentRole: stringIdentityValue(profileIdentityRows, "job_title"),
    currentWork: stringIdentityValue(profileIdentityRows, "work_summary"),
    currentLocation,
    bioSummary,
    identityFacts: profileIdentityRows.map((row) => ({
      key: row.key,
      value: row.value,
      confidence: row.confidence,
    })),
  };

  const activeIntegrations = integrationRows.map((row) => ({
    provider: row.provider,
    accountLabel: row.accountLabel,
  }));

  const clock = { zone: inZone(timezone), now };

  // What the user stands behind goes first, so a flood of proposals never evicts it (#329).
  const factItems = [
    ...heldRows.map(
      ({ noteId, writtenAt, about, statement }): FactItem => ({
        store: "notes",
        id: noteId,
        depth: "hit",
        version: writtenAt.toISOString(),
        item: {
          about,
          text: statement.text,
          ...(statement.mark === "concluded" ? { label: UNCONFIRMED_CLAIM_LABEL } : {}),
          ...factTimes(statement, clock),
        },
      }),
    ),
    ...proposalRows.map(
      (row): FactItem => ({
        store: "user_fact",
        id: row.id,
        depth: "body",
        ...(row.updatedAt ? { version: row.updatedAt.toISOString() } : {}),
        item: {
          ...proposalText(row),
          label: UNCONFIRMED_CLAIM_LABEL,
          ...factTimes(
            {
              trueFrom: row.validFrom?.toISOString() ?? null,
              trueUntil: row.validUntil?.toISOString() ?? null,
            },
            clock,
          ),
        },
      }),
    ),
  ].slice(0, FACT_LIMIT);

  const facts = factItems.map(({ item }) => item);

  const preferences = prefRows.map((row) => ({ key: row.key, value: row.value }));

  // The cold-start summary is a model's synthesis of web pages, so it reads as an unconfirmed
  // agent claim (ADR-0123, memory.md §9 Q6), like the claims that it holds.
  const recentMemory = memoryRows.map((row): UserContext["recentMemory"][number] => ({
    kind: row.kind,
    preview:
      row.content.length > MEMORY_PREVIEW_CHARS
        ? `${row.content.slice(0, MEMORY_PREVIEW_CHARS - 3)}...`
        : row.content,
    ...(row.kind === "cold_start_research" ? { label: UNCONFIRMED_CLAIM_LABEL } : {}),
  }));

  // Each delivered row by its id, with the same value the context gives.
  const { identityFacts: _identityFacts, ...profileFields } = profile;

  const items: UserContextItem[] = [
    { store: "user", id: userId, depth: "body", item: profileFields },
    ...profileIdentityRows.map(
      (row, i): UserContextItem => ({
        store: "user_fact",
        id: row.id,
        depth: "body",
        ...(row.updatedAt ? { version: row.updatedAt.toISOString() } : {}),
        item: profile.identityFacts[i],
      }),
    ),
    ...integrationRows.map(
      (row, i): UserContextItem => ({
        store: "integration_credential",
        id: row.id,
        depth: "body",
        item: activeIntegrations[i],
      }),
    ),
    ...factItems,
    ...preferences.map(
      (row): UserContextItem => ({ store: "user_setting", id: row.key, depth: "body", item: row }),
    ),
    ...people.map(
      (row): UserContextItem => ({
        store: "correspondent",
        id: row.address,
        depth: "body",
        item: row,
      }),
    ),
    ...memoryRows.map(
      (row, i): UserContextItem => ({
        store: "memory_chunk",
        id: row.id,
        depth: row.content.length > MEMORY_PREVIEW_CHARS ? "hit" : "body",
        item: recentMemory[i],
      }),
    ),
  ];

  return {
    context: {
      profile,
      activeIntegrations,
      facts,
      preferences,
      people,
      recentMemory,
    },
    items,
  };
}

/**
 * The user's place through the one reader, so chat and the briefing give one answer. Chat needs a
 * name, not coordinates. The reader does not throw, and a fault of the zone read is `null`, so a
 * chat turn never fails on its place.
 */
async function readCurrentLocation(
  userId: string,
  userSettings: UserSettings,
): Promise<string | null> {
  let timezone: IanaTimezone;

  try {
    timezone = await userSettings.timezone();
  } catch (err) {
    logger.warn(
      { err, userId },
      "[memory.user-context] time zone read failed; no current location",
    );

    return null;
  }

  return statedLocationLabel(await readUserLocation({ userId, settings: userSettings, timezone }));
}
