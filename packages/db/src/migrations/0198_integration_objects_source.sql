-- #1996, ADR-0118 decision 2: each object row names the source of the last fact that won the
-- recency guard.
--
-- Expand only. The old server still writes during predeploy, and it does not write `source`, so
-- both columns stay nullable. The contract step can NOT set `NOT NULL` while ADR-0141 decision 11
-- keeps the `mcp` rows, because those rows keep `NULL`. It must wait until ADR-0122 slice 4
-- deletes them, or it must add `CHECK ("provider" = 'mcp' OR "source" IS NOT NULL)` in place of
-- `NOT NULL`. The next health fold of an `mcp` row names its server. The contract step also copies
-- the rows of the overlap.
--
-- The source is the connection that wrote the fact, and a relayed event is not the owner
-- (ADR-0141 decision 9). GitHub and Railway rows are their own slug. A Vercel row is `github` when
-- a GitHub `repository_dispatch` (#1167) set its state, and `vercel` when the Vercel read (#1193)
-- set it. `state_delivered_at` tells them apart. The read stamps `deliveryInstantNow()`, which has
-- whole milliseconds. The dispatch stamps the receipt's `delivered_at`, a database clock with
-- microseconds.
--
-- Two limits apply to that test:
-- - From 84fbbf4a5 (2026-09-20) until 1ea9972cc (2026-09-21), the dispatch fold stamped a JS
--   `Date`, which has whole milliseconds. The Vercel read reached `main` in merge 2f3213909 at
--   2026-09-23T08:53:19Z, and no read ran before that instant. Thus a row with whole milliseconds
--   before that instant came from a dispatch, and it gets `github`.
-- - A later dispatch that lands on a whole millisecond (1 in 1000) reads as `vercel`.
--
-- A Vercel row with `NULL` `state_delivered_at` keeps `NULL`, because no stamp tells its writer.
-- The `mcp` rows keep `NULL` too (ADR-0141 decision 11).
--
-- The backfill runs before the CHECK and FK constraints, so each constraint checks the backfilled
-- rows.
ALTER TABLE "integration_objects" ADD COLUMN "source" text;--> statement-breakpoint
ALTER TABLE "integration_objects" ADD COLUMN "mcp_server_id" text;--> statement-breakpoint
UPDATE "integration_objects" SET "source" = "provider" WHERE "provider" IN ('github', 'railway');--> statement-breakpoint
UPDATE "integration_objects" SET "source" = CASE WHEN extract(microseconds FROM "state_delivered_at")::bigint % 1000 = 0 AND "state_delivered_at" >= '2026-09-23 08:53:19+00' THEN 'vercel' ELSE 'github' END WHERE "provider" = 'vercel' AND "state_delivered_at" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "integration_objects" ADD CONSTRAINT "integration_objects_mcp_server_owner_fk" FOREIGN KEY ("mcp_server_id","user_id") REFERENCES "public"."mcp_servers"("id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "integration_objects_mcp_server_idx" ON "integration_objects" USING btree ("mcp_server_id","user_id") WHERE "integration_objects"."mcp_server_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "integration_objects" ADD CONSTRAINT "integration_objects_source_valid" CHECK ("integration_objects"."source" IN ('calendar', 'clickup', 'contacts', 'custom_mcp', 'docs', 'drive', 'github', 'gmail', 'imessage', 'linear', 'notion', 'polylane', 'railway', 'sentry', 'sheets', 'slack', 'slides', 'vercel'));--> statement-breakpoint
ALTER TABLE "integration_objects" ADD CONSTRAINT "integration_objects_source_server" CHECK (("integration_objects"."source" IS NOT DISTINCT FROM 'custom_mcp') = ("integration_objects"."mcp_server_id" IS NOT NULL));