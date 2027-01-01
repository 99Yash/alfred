-- docs/theory/memory.md section 3.3 rule 10: a value about the user that code reads by its name
-- lives in Settings. Copy the confirmed place and the confirmed background text, when the user has
-- no such setting. The claims stay: the server of the last release reads them until the new server
-- passes its health check. That server reads a `location` setting with text as no setting.
WITH "claim" AS (
  SELECT DISTINCT ON ("user_id", "key") "user_id", "key", btrim("value" #>> '{}') AS "text"
  FROM "user_facts"
  WHERE "status" = 'confirmed'
    AND "key" IN ('home_city', 'home_country', 'location', 'bio_summary')
    AND jsonb_typeof("value") = 'string'
    AND btrim("value" #>> '{}') <> ''
    AND ("valid_from" IS NULL OR "valid_from" <= now())
    AND ("valid_until" IS NULL OR "valid_until" > now())
  ORDER BY "user_id", "key", "created_at" DESC
),
"setting" AS (
  SELECT "place"."user_id", 'location' AS "key", "place"."text", 100 AS "max"
  FROM (
    SELECT "u"."id" AS "user_id",
      coalesce("city"."text" || coalesce(', ' || "country"."text", ''), "free"."text") AS "text"
    FROM "user" AS "u"
    LEFT JOIN "claim" AS "city" ON "city"."user_id" = "u"."id" AND "city"."key" = 'home_city'
    LEFT JOIN "claim" AS "country" ON "country"."user_id" = "u"."id" AND "country"."key" = 'home_country'
    LEFT JOIN "claim" AS "free" ON "free"."user_id" = "u"."id" AND "free"."key" = 'location'
  ) AS "place"
  UNION ALL
  SELECT "user_id", 'background', "text", 2000 FROM "claim" WHERE "key" = 'bio_summary'
)
INSERT INTO "user_preferences" ("id", "user_id", "key", "value")
SELECT 'pref_' || substr(md5("user_id" || ':' || "key"), 1, 12), "user_id", "key", to_jsonb("text")
FROM "setting"
WHERE "text" IS NOT NULL AND char_length("text") <= "max"
ON CONFLICT ("user_id", "key") DO NOTHING;
