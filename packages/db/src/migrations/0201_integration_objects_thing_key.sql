-- #1996, ADR-0122 decision 3c, ADR-0141 slice 1: each object row is keyed by its thing,
-- `(user_id, domain, key)`.
--
-- Expand only. The old server still keys rows by `(user_id, provider, kind, external_id)` during
-- the predeploy, and it does not write `domain` or `key`. Thus both columns stay nullable, and the
-- old unique index and `provider` stay. The new server writes the key on each insert, and it fills
-- the key of a row with none on its next fold. `NULL` keys are distinct in the new index, so a row
-- with no key never conflicts.
--
-- The contract step (a later release): fill the rows that the old server inserted during this
-- predeploy, require the key on each row except an `mcp` row, move the conflict target of the store
-- to the new index, and drop the old unique index. `provider` can go when no persisted reference
-- (a todo source, a stored mail key) names a row by `(provider, kind, external_id)`.
--
-- The backfill copies `thingKey` of `@alfred/contracts/thing-key` for each group that production
-- holds (read-only count on 2026-12-12). It gives each row, byte for byte, the key that its reducer
-- now writes, so the next fold finds the row by its key. A scoped key is the scope, then each part
-- of the id, joined by `#` (`SCOPE_SEPARATOR`). A repository scope is in lower case.
-- - A GitHub pull request (`github-reducer.ts` `pullRequestThing`): its canonical URL. 78
--   production rows have a URL with upper case in the repository name, from before the reducer
--   folded the case, so the key is `lower(url)`. Each production URL has the canonical shape.
-- - A GitHub check suite (`repositoryThing`): the repository in lower case, `#`, and the suite id.
-- - A GitHub CI target (`repositoryThing`): the external id, which is already the repository in
--   lower case, `#`, and the branch.
-- - A Vercel target (`vercel-reducer.ts` `deploymentTargetThing`): the project id, `#`, the branch,
--   `#`, and the environment. The external id is the repository in lower case, `#`, the branch,
--   `#`, and the environment, so the key is the project id and the external id after its first `#`.
--   The row does not hold its project. The project comes from the GitHub `repository_dispatch`
--   receipts in `documents.raw` (`client_payload.project.id`): the receipt of the row's deployment,
--   or else the one project of the receipts of the row's repository. In production each repository
--   has one project in its receipts, and this gives a project to each of the 119 target rows.
-- - A Vercel attempt (`deploymentAttemptThing`): its preview URL, on `vercel.app`. Each production
--   attempt has one.
-- - A Railway target (`railway-reducer.ts`): the project id, `#`, the service id, `#`, and the
--   environment id.
-- - A Railway attempt (`railway-reducer.ts`): the project id, `#`, and the deployment id. The row
--   does not hold its project. The project comes from the target that names the deployment, or else
--   from the one project of the user's Railway targets. Each read writes an attempt and its target
--   together, so that project is the project of the attempt.
-- A row that no rule covers keeps no key: an `mcp` row (ADR-0141 decision 11), and a pull request
-- with no URL (local probe rows only).
--
-- The backfill runs before the index and the CHECK, so both check the backfilled rows.
ALTER TABLE "integration_objects" ADD COLUMN "domain" text;--> statement-breakpoint
ALTER TABLE "integration_objects" ADD COLUMN "key" text;--> statement-breakpoint
UPDATE "integration_objects" SET "domain" = 'github.com', "key" = lower("url") WHERE "provider" = 'github' AND "kind" = 'pull_request' AND lower("url") ~ '^https://github\.com/[a-z0-9._-]+/[a-z0-9._-]+/pull/[1-9][0-9]*$';--> statement-breakpoint
UPDATE "integration_objects" SET "domain" = 'github.com', "key" = lower(btrim("repo")) || '#' || btrim("attributes"->>'suite_id') WHERE "provider" = 'github' AND "kind" = 'ci_attempt' AND btrim("repo") ~ '^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$' AND btrim("attributes"->>'suite_id') <> '';--> statement-breakpoint
UPDATE "integration_objects" SET "domain" = 'github.com', "key" = "external_id" WHERE "provider" = 'github' AND "kind" = 'ci_target';--> statement-breakpoint
WITH "dispatch" AS (
  SELECT "user_id", lower(btrim("raw"->'repository'->>'full_name')) AS "repo", "raw"->'client_payload'->>'id' AS "deployment_id", btrim("raw"->'client_payload'->'project'->>'id') AS "project_id"
  FROM "documents"
  WHERE "source" = 'github' AND btrim("raw"->'client_payload'->'project'->>'id') <> '' AND position('#' in "raw"->'client_payload'->'project'->>'id') = 0
),
"target_project" AS (
  SELECT "target"."id", coalesce("linked"."project_id", "single"."project_id") AS "project_id"
  FROM "integration_objects" AS "target"
  LEFT JOIN LATERAL (
    SELECT "dispatch"."project_id"
    FROM "dispatch"
    WHERE "dispatch"."user_id" = "target"."user_id" AND "dispatch"."deployment_id" = "target"."attributes"->>'deployment_id'
    LIMIT 1
  ) AS "linked" ON true
  LEFT JOIN LATERAL (
    SELECT min("dispatch"."project_id") AS "project_id"
    FROM "dispatch"
    WHERE "dispatch"."user_id" = "target"."user_id" AND "dispatch"."repo" = split_part("target"."external_id", '#', 1)
    HAVING count(DISTINCT "dispatch"."project_id") = 1
  ) AS "single" ON true
  WHERE "target"."provider" = 'vercel' AND "target"."kind" = 'deployment_target' AND "target"."external_id" ~ '^[^#]+#[^#]+#[^#]+$'
)
UPDATE "integration_objects" SET "domain" = 'vercel.com', "key" = "target_project"."project_id" || substring("integration_objects"."external_id" from position('#' in "integration_objects"."external_id"))
FROM "target_project"
WHERE "integration_objects"."id" = "target_project"."id" AND "target_project"."project_id" IS NOT NULL;--> statement-breakpoint
UPDATE "integration_objects" SET "domain" = 'vercel.app', "key" = "url" WHERE "provider" = 'vercel' AND "kind" = 'deployment_attempt' AND "url" ~ '^https://[a-z0-9-]+\.vercel\.app$';--> statement-breakpoint
UPDATE "integration_objects" SET "domain" = 'railway.com', "key" = btrim("attributes"->>'project_id') || '#' || btrim("attributes"->>'service_id') || '#' || btrim("attributes"->>'environment_id') WHERE "provider" = 'railway' AND "kind" = 'deployment_target' AND btrim("attributes"->>'project_id') <> '' AND btrim("attributes"->>'service_id') <> '' AND btrim("attributes"->>'environment_id') <> '';--> statement-breakpoint
WITH "attempt_project" AS (
  SELECT "attempt"."id", btrim(coalesce("linked"."project_id", "single"."project_id")) AS "project_id"
  FROM "integration_objects" AS "attempt"
  LEFT JOIN LATERAL (
    SELECT "target"."attributes"->>'project_id' AS "project_id"
    FROM "integration_objects" AS "target"
    WHERE "target"."user_id" = "attempt"."user_id" AND "target"."provider" = 'railway' AND "target"."kind" = 'deployment_target' AND "target"."attributes"->>'deployment_id' = "attempt"."attributes"->>'deployment_id'
    LIMIT 1
  ) AS "linked" ON true
  LEFT JOIN LATERAL (
    SELECT min("target"."attributes"->>'project_id') AS "project_id"
    FROM "integration_objects" AS "target"
    WHERE "target"."user_id" = "attempt"."user_id" AND "target"."provider" = 'railway' AND "target"."kind" = 'deployment_target'
    HAVING count(DISTINCT "target"."attributes"->>'project_id') = 1
  ) AS "single" ON true
  WHERE "attempt"."provider" = 'railway' AND "attempt"."kind" = 'deployment_attempt' AND btrim("attempt"."attributes"->>'deployment_id') <> ''
)
UPDATE "integration_objects" SET "domain" = 'railway.com', "key" = "attempt_project"."project_id" || '#' || btrim("integration_objects"."attributes"->>'deployment_id')
FROM "attempt_project"
WHERE "integration_objects"."id" = "attempt_project"."id" AND "attempt_project"."project_id" <> '';--> statement-breakpoint
CREATE UNIQUE INDEX "integration_objects_thing_idx" ON "integration_objects" USING btree ("user_id","domain","key");--> statement-breakpoint
ALTER TABLE "integration_objects" ADD CONSTRAINT "integration_objects_thing_key_pair" CHECK (("integration_objects"."domain" IS NULL) = ("integration_objects"."key" IS NULL));
