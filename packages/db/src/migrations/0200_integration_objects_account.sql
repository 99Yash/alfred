-- #1996, ADR-0118 decision 2, ADR-0141 decision 1: each object row names the account that gave the
-- receipt of the last fact that won the recency guard. Also the contract step of 0198.
--
-- The account is `account_id` (`integration_credentials.account_id`) or `mcp_connection_id`. Both
-- stay `NULL` on the rows that exist now: no stored column tells which account wrote them. The old
-- server writes no account during predeploy, so both stay nullable.
--
-- Contract of 0198: the old server wrote rows with no `source` during the predeploy of 0198. These
-- statements give them the 0198 rule, with one change. 0198 left a Vercel row with `NULL`
-- `state_delivered_at` at `NULL`, and this step gives it `github`. No such row exists: the store is
-- the only writer of `integration_objects`, and it writes `state_delivered_at` on each insert and
-- update. The rule gives `github` only so that the CHECK cannot fail. Then `source` is present on
-- each row except an `mcp` row, which keeps `NULL` (ADR-0141 decision 11). A CHECK holds that, not
-- `NOT NULL`, for that reason.
--
-- The backfill runs before the CHECK, so the CHECK checks the backfilled rows.
ALTER TABLE "integration_objects" ADD COLUMN "account_id" text;--> statement-breakpoint
ALTER TABLE "integration_objects" ADD COLUMN "mcp_connection_id" text;--> statement-breakpoint
UPDATE "integration_objects" SET "source" = "provider" WHERE "source" IS NULL AND "provider" IN ('github', 'railway');--> statement-breakpoint
UPDATE "integration_objects" SET "source" = CASE WHEN "state_delivered_at" IS NOT NULL AND extract(microseconds FROM "state_delivered_at")::bigint % 1000 = 0 AND "state_delivered_at" >= '2026-09-23 08:53:19+00' THEN 'vercel' ELSE 'github' END WHERE "source" IS NULL AND "provider" = 'vercel';--> statement-breakpoint
ALTER TABLE "integration_objects" ADD CONSTRAINT "integration_objects_source_present" CHECK ("integration_objects"."provider" = 'mcp' OR "integration_objects"."source" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "integration_objects" ADD CONSTRAINT "integration_objects_account_one" CHECK (num_nonnulls("integration_objects"."account_id", "integration_objects"."mcp_connection_id") <= 1);--> statement-breakpoint
ALTER TABLE "integration_objects" ADD CONSTRAINT "integration_objects_account_custom_mcp" CHECK ("integration_objects"."source" IS DISTINCT FROM 'custom_mcp' OR "integration_objects"."account_id" IS NULL);