import {
  assertNever,
  BACKGROUND_SETTING_KEY,
  BACKGROUND_TEXT_MAX,
  canonicalizeFactKey,
  FACT_KEY_ALIASES,
  PLACE_SETTING_KEY,
  PLACE_TEXT_MAX,
  type FactKey,
  type SettingClaimProblem,
} from "@alfred/contracts";
import { settings } from "@alfred/assistant/settings";
import type { DbTransaction } from "@alfred/db";
import { userFacts, type UserFact } from "@alfred/db/schemas";
import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import { z } from "zod";

/**
 * The claims whose value lives in Settings (memory.md section 3.3 rule 10). Code reads these values
 * by name, and a Note statement has no name. So a confirm writes the setting, and no Note gets a
 * copy. It goes away with `user_facts`.
 */
const SETTING_CLAIM_KEYS = [
  "home_city",
  "home_country",
  "location",
  "bio_summary",
] as const satisfies readonly FactKey[];

type SettingClaimKey = (typeof SETTING_CLAIM_KEYS)[number];

const settingClaimKeyOf = (rawKey: string): SettingClaimKey | undefined => {
  const canon = canonicalizeFactKey(rawKey);

  return canon.ok ? SETTING_CLAIM_KEYS.find((key) => key === canon.key) : undefined;
};

/** Each spelling of these keys that a stored claim can have, for a reader that filters in SQL. */
export const SETTING_CLAIM_RAW_KEYS: readonly string[] = [
  ...SETTING_CLAIM_KEYS,
  ...Object.keys(FACT_KEY_ALIASES).filter((alias) => settingClaimKeyOf(alias) !== undefined),
];

export const isSettingClaimKey = (key: string): boolean => settingClaimKeyOf(key) !== undefined;

const claimTextSchema = z.string().trim().min(1);

const CONFIRM_EVIDENCE = JSON.stringify([{ kind: "user_edit", action: "confirm" }]);

const placeOf = (city: string, country: string): string => `${city}, ${country}`;

/**
 * The confirmed city that the place setting holds, alone or with a country that the user confirmed
 * before. A country completes only this city, so it never changes a place that the user typed.
 */
async function heldCity(tx: DbTransaction, userId: string): Promise<string | null> {
  const place = (await settings({ userId, exec: tx }).get(PLACE_SETTING_KEY))?.value;

  if (place === undefined) return null;

  const rows = await tx
    .select({ key: userFacts.key, value: userFacts.value, status: userFacts.status })
    .from(userFacts)
    .where(
      and(
        eq(userFacts.userId, userId),
        inArray(userFacts.key, [...SETTING_CLAIM_RAW_KEYS]),
        // The rule of the CHECK `user_facts_confirmed_by_user`. A status does not tell it: a claim
        // with an end can be one that the user never confirmed.
        or(eq(userFacts.author, "user"), sql`${userFacts.evidence} @> ${CONFIRM_EVIDENCE}::jsonb`),
      ),
    )
    .orderBy(desc(userFacts.createdAt));

  const textsOf = (key: SettingClaimKey, from: typeof rows): string[] =>
    from.flatMap((row) =>
      settingClaimKeyOf(row.key) === key ? (claimTextSchema.safeParse(row.value).data ?? []) : [],
    );

  // A confirm of a newer city supersedes the older one.
  const [city] = textsOf(
    "home_city",
    rows.filter((row) => row.status === "confirmed"),
  );

  if (city === undefined) return null;

  const isHeld =
    place === city ||
    textsOf("home_country", rows).some((country) => place === placeOf(city, country));

  return isHeld ? city : null;
}

/** What the confirm of a claim writes in Settings, or why Settings cannot take the value. */
type ClaimSetting =
  | { ok: true; key: string; value: string }
  /** `problem` is null when the value is not text. No writer proposes one for these keys now. */
  | { ok: false; problem: SettingClaimProblem | null };

const fitted = (key: string, value: string, max: number): ClaimSetting =>
  value.length > max ? { ok: false, problem: "too_long" } : { ok: true, key, value };

/**
 * The setting of each claim that has its home in Settings, by the id of the claim. The confirm and
 * the memory page both read this rule, so the page never offers a confirm that the server refuses.
 * A city replaces the full place, because the country of the place before it can be wrong. Only a
 * country needs the stored place, so a call with no country does no query.
 */
export async function readClaimSettings(
  tx: DbTransaction,
  userId: string,
  claims: readonly Pick<UserFact, "id" | "key" | "value">[],
): Promise<ReadonlyMap<string, ClaimSetting>> {
  const own = claims.flatMap(({ id, key: rawKey, value }) => {
    const key = settingClaimKeyOf(rawKey);

    return key ? [{ id, key, text: claimTextSchema.safeParse(value).data }] : [];
  });

  const city = own.some(({ key }) => key === "home_country") ? await heldCity(tx, userId) : null;

  const settingOf = ({ key, text }: (typeof own)[number]): ClaimSetting => {
    if (text === undefined) return { ok: false, problem: null };

    switch (key) {
      case "bio_summary":
        return fitted(BACKGROUND_SETTING_KEY, text, BACKGROUND_TEXT_MAX);
      case "home_city":
      case "location":
        return fitted(PLACE_SETTING_KEY, text, PLACE_TEXT_MAX);
      case "home_country":
        return city === null
          ? { ok: false, problem: "no_city" }
          : fitted(PLACE_SETTING_KEY, placeOf(city, text), PLACE_TEXT_MAX);
      default:
        return assertNever(key, "setting claim key");
    }
  };

  return new Map(own.map((claim) => [claim.id, settingOf(claim)]));
}
