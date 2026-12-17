-- #1996, ADR-0141 slice 1. Keep the old unique index during the compatibility release.
-- Pause object reads and writes on the previous build before rollout. See ADR-0141.
-- On 2026-12-17 all 2,373 production rows had keys. Repeat the 0201 rules only for rows
-- inserted by an older server during that rollout. Never recompute an existing key.
-- An unresolved row or a key collision must stop the migration. Keep the evidence intact.
UPDATE "integration_objects" SET "domain" = 'github.com', "key" = lower("url") WHERE "key" IS NULL AND "provider" = 'github' AND "kind" = 'pull_request' AND lower("url") ~ '^https://github\.com/[a-z0-9._-]+/[a-z0-9._-]+/pull/[1-9][0-9]*$';--> statement-breakpoint
UPDATE "integration_objects" SET "domain" = 'github.com', "key" = lower(btrim("repo")) || '#' || btrim("attributes"->>'suite_id') WHERE "key" IS NULL AND "provider" = 'github' AND "kind" = 'ci_attempt' AND btrim("repo") ~ '^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$' AND btrim("attributes"->>'suite_id') <> '';--> statement-breakpoint
UPDATE "integration_objects" SET "domain" = 'github.com', "key" = "external_id" WHERE "key" IS NULL AND "provider" = 'github' AND "kind" = 'ci_target';--> statement-breakpoint
WITH "dispatch" AS (
  SELECT "user_id", lower(btrim("raw"->'repository'->>'full_name')) AS "repo", "raw"->'client_payload'->>'id' AS "deployment_id", btrim("raw"->'client_payload'->'project'->>'id') AS "project_id"
  FROM "documents"
  WHERE "source" = 'github' AND btrim("raw"->'client_payload'->'project'->>'id') <> '' AND position('#' in "raw"->'client_payload'->'project'->>'id') = 0
),
"target_project" AS (
  SELECT "target"."id", coalesce("linked"."project_id", "single"."project_id") AS "project_id"
  FROM "integration_objects" AS "target"
  LEFT JOIN LATERAL (
    SELECT min("dispatch"."project_id") AS "project_id"
    FROM "dispatch"
    WHERE "dispatch"."user_id" = "target"."user_id" AND "dispatch"."deployment_id" = "target"."attributes"->>'deployment_id'
    HAVING count(DISTINCT "dispatch"."project_id") = 1
  ) AS "linked" ON true
  LEFT JOIN LATERAL (
    SELECT min("dispatch"."project_id") AS "project_id"
    FROM "dispatch"
    WHERE "dispatch"."user_id" = "target"."user_id" AND "dispatch"."repo" = split_part("target"."external_id", '#', 1)
    HAVING count(DISTINCT "dispatch"."project_id") = 1
  ) AS "single" ON true
  WHERE "target"."key" IS NULL AND "target"."provider" = 'vercel' AND "target"."kind" = 'deployment_target' AND "target"."external_id" ~ '^[^#]+#[^#]+#[^#]+$'
)
UPDATE "integration_objects" SET "domain" = 'vercel.com', "key" = "target_project"."project_id" || substring("integration_objects"."external_id" from position('#' in "integration_objects"."external_id"))
FROM "target_project"
WHERE "integration_objects"."id" = "target_project"."id" AND "target_project"."project_id" IS NOT NULL;--> statement-breakpoint
UPDATE "integration_objects" SET "domain" = 'vercel.app', "key" = "url" WHERE "key" IS NULL AND "provider" = 'vercel' AND "kind" = 'deployment_attempt' AND "url" ~ '^https://[a-z0-9-]+\.vercel\.app$';--> statement-breakpoint
UPDATE "integration_objects" SET "domain" = 'railway.com', "key" = btrim("attributes"->>'project_id') || '#' || btrim("attributes"->>'service_id') || '#' || btrim("attributes"->>'environment_id') WHERE "key" IS NULL AND "provider" = 'railway' AND "kind" = 'deployment_target' AND btrim("attributes"->>'project_id') <> '' AND btrim("attributes"->>'service_id') <> '' AND btrim("attributes"->>'environment_id') <> '';--> statement-breakpoint
WITH "attempt_project" AS (
  SELECT "attempt"."id", btrim(coalesce("linked"."project_id", "single"."project_id")) AS "project_id"
  FROM "integration_objects" AS "attempt"
  LEFT JOIN LATERAL (
    SELECT min("target"."attributes"->>'project_id') AS "project_id"
    FROM "integration_objects" AS "target"
    WHERE "target"."user_id" = "attempt"."user_id" AND "target"."provider" = 'railway' AND "target"."kind" = 'deployment_target' AND "target"."attributes"->>'deployment_id' = "attempt"."attributes"->>'deployment_id'
    HAVING count(DISTINCT "target"."attributes"->>'project_id') = 1
  ) AS "linked" ON true
  LEFT JOIN LATERAL (
    SELECT min("target"."attributes"->>'project_id') AS "project_id"
    FROM "integration_objects" AS "target"
    WHERE "target"."user_id" = "attempt"."user_id" AND "target"."provider" = 'railway' AND "target"."kind" = 'deployment_target'
    HAVING count(DISTINCT "target"."attributes"->>'project_id') = 1
  ) AS "single" ON true
  WHERE "attempt"."key" IS NULL AND "attempt"."provider" = 'railway' AND "attempt"."kind" = 'deployment_attempt' AND btrim("attempt"."attributes"->>'deployment_id') <> ''
)
UPDATE "integration_objects" SET "domain" = 'railway.com', "key" = "attempt_project"."project_id" || '#' || btrim("integration_objects"."attributes"->>'deployment_id')
FROM "attempt_project"
WHERE "integration_objects"."id" = "attempt_project"."id" AND "attempt_project"."project_id" <> '';--> statement-breakpoint
CREATE UNIQUE INDEX "integration_objects_stable_id_idx" ON "integration_objects" USING btree ("user_id","provider","kind","external_id") WHERE ("provider" in ('github') and "kind" in ('ci_attempt', 'pull_request')) or ("provider" in ('vercel') and "kind" in ('deployment_attempt')) or ("provider" in ('mcp') and "kind" in ('connection_health'));--> statement-breakpoint
ALTER TABLE "integration_objects" ADD CONSTRAINT "integration_objects_thing_key_required" CHECK (("integration_objects"."provider" = 'mcp' AND "integration_objects"."kind" = 'connection_health' AND "integration_objects"."key" IS NULL) OR ("integration_objects"."provider" <> 'mcp' AND "integration_objects"."key" IS NOT NULL));