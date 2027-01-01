import {
  assertNever,
  BACKGROUND_SETTING_KEY,
  BACKGROUND_TEXT_MAX,
  canonicalizeFactKey,
  PLACE_SETTING_KEY,
  PLACE_TEXT_MAX,
  type FactKey,
} from "@alfred/contracts";
import { settings } from "@alfred/assistant/settings";
import type { DbTransaction } from "@alfred/db";
import { userFacts, type UserFact } from "@alfred/db/schemas";
import { logger } from "@alfred/logging";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";

/**
 * The claims whose value lives in Settings (memory.md section 3.3 rule 10). Code reads these values
 * by name, and a Note statement has no name. So a confirm writes the setting, and no Note gets a
 * copy. It goes away with `user_facts`.
 */
export const SETTING_CLAIM_KEYS = [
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

export const isSettingClaimKey = (key: string): boolean => settingClaimKeyOf(key) !== undefined;

const claimTextSchema = z.string().trim().min(1);

/** The newest confirmed city. A confirm of a newer one supersedes the older one. */
async function confirmedCity(tx: DbTransaction, userId: string): Promise<string | undefined> {
  const [row] = await tx
    .select({ value: userFacts.value })
    .from(userFacts)
    .where(
      and(
        eq(userFacts.userId, userId),
        eq(userFacts.key, "home_city"),
        eq(userFacts.status, "confirmed"),
      ),
    )
    .orderBy(desc(userFacts.createdAt))
    .limit(1);

  return claimTextSchema.safeParse(row?.value).data;
}

/**
 * The setting that a confirmed claim gives. A city replaces the full place, because the country of
 * the place before it can be wrong. A country only completes the confirmed city that the setting
 * holds now.
 */
async function settingOf(
  tx: DbTransaction,
  { userId, key, text }: { userId: string; key: SettingClaimKey; text: string },
): Promise<{ key: string; value: string; max: number } | null> {
  switch (key) {
    case "bio_summary":
      return { key: BACKGROUND_SETTING_KEY, value: text, max: BACKGROUND_TEXT_MAX };
    case "home_city":
    case "location":
      return { key: PLACE_SETTING_KEY, value: text, max: PLACE_TEXT_MAX };
    case "home_country": {
      const city = await confirmedCity(tx, userId);
      const place = (await settings({ userId, exec: tx }).get(PLACE_SETTING_KEY))?.value;

      return city !== undefined && place === city
        ? { key: PLACE_SETTING_KEY, value: `${city}, ${text}`, max: PLACE_TEXT_MAX }
        : null;
    }

    default:
      return assertNever(key, "setting claim key");
  }
}

/**
 * Write the setting of a claim that the user confirmed, in the transaction of the confirm. A claim
 * with a different key does nothing. A value that the setting cannot hold never fails the confirm.
 */
export async function writeClaimSetting(
  tx: DbTransaction,
  claim: Pick<UserFact, "id" | "userId" | "key" | "value">,
): Promise<void> {
  const key = settingClaimKeyOf(claim.key);

  if (!key) return;
  const { userId } = claim;
  const text = claimTextSchema.safeParse(claim.value).data;
  const setting = text === undefined ? null : await settingOf(tx, { userId, key, text });

  if (!setting || setting.value.length > setting.max) {
    logger.warn(
      { userId, claimId: claim.id, key },
      "[memory.settings] a confirmed claim did not change its setting",
    );

    return;
  }

  await settings({ userId, exec: tx }).set(setting.key, setting.value);
}
