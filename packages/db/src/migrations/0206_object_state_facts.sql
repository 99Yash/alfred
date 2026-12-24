-- ADR-0141 slice 2, expand. Each row of "integration_objects" becomes one `migrated` fact in
-- "observations", and "state_fact_id" names it. The previous server does not read these columns or
-- this observation kind, so it keeps working. A row that it writes after this migration has no
-- fact, or a fact that the row no longer matches. The next fold of the thing repairs it, and so
-- does `replay-object-facts-committed.ts --commit`.
ALTER TABLE "integration_objects" ADD COLUMN "state_fact_id" text;--> statement-breakpoint
ALTER TABLE "integration_objects" ADD CONSTRAINT "integration_objects_state_fact_id_observations_id_fk" FOREIGN KEY ("state_fact_id") REFERENCES "public"."observations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "integration_objects_state_fact_idx" ON "integration_objects" USING btree ("state_fact_id");;--> statement-breakpoint
-- The same fact as `migratedFactOfRow`, and the same family key as `rowIdentity` (object-state).
-- An unknown value stays null: no receipt, handler or run is invented. "updated_at" does not move.
WITH "migrated" AS (
  SELECT
    'obs_' || substr(md5("o"."id"), 1, 12) AS "fact_id",
    "o".*,
    'fact:' || encode(sha256(convert_to(
      CASE
        WHEN ("provider" in ('github') and "kind" in ('ci_attempt', 'pull_request')) or ("provider" in ('vercel') and "kind" in ('deployment_attempt')) or ("provider" in ('mcp') and "kind" in ('connection_health'))
          THEN concat_ws(E'\x1f', 'provider', "provider", 'kind', "kind", 'external_id', "external_id")
        ELSE concat_ws(E'\x1f', 'domain', "domain", 'key', "key")
      END, 'UTF8')), 'hex') AS "family_key"
  FROM "integration_objects" AS "o"
),
"facts" AS (
  INSERT INTO "observations" ("id", "user_id", "source", "kind", "occurred_at", "family_key", "evidence_hash", "subject_identity", "payload")
  SELECT
    "fact_id",
    "user_id",
    'object_state',
    'fact',
    coalesce("provider_event_at", "state_delivered_at", "valid_from"),
    "family_key",
    'migrated:0206:' || "id",
    jsonb_build_object('kind', 'integration_object_key', 'value', "provider" || ':' || "kind" || ':' || substr("family_key", 6)),
    jsonb_build_object(
      'via', 'migrated',
      'thing', CASE WHEN "key" IS NOT NULL THEN jsonb_build_object('domain', "domain", 'key', "key") END,
      'object', jsonb_build_object('vocabulary', "provider", 'kind', "kind", 'externalId', "external_id"),
      'nativeState', "native_state",
      'stateCategory', "state_category",
      'title', "title",
      'url', "url",
      'repo', "repo",
      'attributes', CASE WHEN jsonb_typeof("attributes") = 'object' THEN "attributes" ELSE '{}'::jsonb END,
      'eventTime', to_char("provider_event_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'observedAt', to_char("state_delivered_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
      'source', CASE
        WHEN "source" = 'custom_mcp' THEN jsonb_build_object('kind', 'custom_mcp', 'serverId', "mcp_server_id")
        WHEN "source" IS NOT NULL THEN jsonb_build_object('kind', 'integration', 'slug', "source")
      END,
      'account', CASE
        WHEN "account_id" IS NOT NULL THEN jsonb_build_object('kind', 'credential', 'accountId', "account_id")
        WHEN "mcp_connection_id" IS NOT NULL THEN jsonb_build_object('kind', 'mcp_connection', 'connectionId', "mcp_connection_id")
      END,
      'evidence', NULL,
      'handler', NULL,
      'run', NULL
    )
  FROM "migrated"
  RETURNING "id", "user_id", "family_key"
)
INSERT INTO "observation_family_heads" ("id", "user_id", "family_key", "head_observation_id")
SELECT 'ofh_' || substr("id", 5), "user_id", "family_key", "id" FROM "facts";--> statement-breakpoint
UPDATE "integration_objects" SET "state_fact_id" = "observations"."id"
FROM "observations"
WHERE "observations"."evidence_hash" = 'migrated:0206:' || "integration_objects"."id" AND "observations"."source" = 'object_state' AND "observations"."user_id" = "integration_objects"."user_id";
