import { db } from "@alfred/db";
import { integrationCredentials, memoryChunks, userFacts } from "@alfred/db/schemas";
import {
  UNCONFIRMED_CLAIM_LABEL,
  type CorrespondentHistory,
  type IanaTimezone,
} from "@alfred/contracts";
import { and, asc, desc, eq, gt, inArray, isNull, or } from "drizzle-orm";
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
    currentLocation: string | null;
    /** The Background text. What else Alfred knows about the user is in `facts`, in words. */
    bioSummary: string | null;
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

const MEMORY_LIMIT = 6;

const MEMORY_PREVIEW_CHARS = 900;

const FACT_COLUMNS = {
  id: userFacts.id,
  key: userFacts.key,
  value: userFacts.value,
  author: userFacts.author,
  validFrom: userFacts.validFrom,
  validUntil: userFacts.validUntil,
  updatedAt: userFacts.updatedAt,
} as const;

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

  const profile = {
    name: identity.name,
    email: identity.primaryEmail,
    currentLocation,
    bioSummary,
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
  const items: UserContextItem[] = [
    { store: "user", id: userId, depth: "body", item: profile },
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
