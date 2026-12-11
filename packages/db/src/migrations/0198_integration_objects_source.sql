-- #1996, ADR-0118 decision 2: each object row names the source of the fact that set its state.
--
-- Expand only. The old server still writes during predeploy, and it does not write `source`, so
-- both columns stay nullable. The `mcp` rows keep `NULL`: ADR-0141 decision 11 leaves them as they
-- are until ADR-0122 slice 4 deletes them. The next health fold of such a row names its server.
-- The contract copies the rows of the overlap and sets `NOT NULL`.
--
-- The source is the connection that wrote the fact, and a relayed event is not the owner
-- (ADR-0141 decision 9). GitHub and Railway rows are their own slug. A Vercel row is `github` when
-- a GitHub `repository_dispatch` (#1167) set its state, and `vercel` when the Vercel read (#1193)
-- set it. `state_delivered_at` tells them apart: the read stamps `deliveryInstantNow()`, which has
-- whole milliseconds, and the dispatch stamps the receipt's `delivered_at`, a database clock with
-- microseconds. A dispatch that lands on a whole millisecond (1 in 1000) reads as `vercel`.
ALTER TABLE "integration_objects" ADD COLUMN "source" text;--> statement-breakpoint
ALTER TABLE "integration_objects" ADD COLUMN "mcp_server_id" text;--> statement-breakpoint
UPDATE "integration_objects" SET "source" = "provider" WHERE "provider" IN ('github', 'railway');--> statement-breakpoint
UPDATE "integration_objects" SET "source" = CASE WHEN extract(microseconds FROM "state_delivered_at")::bigint % 1000 = 0 THEN 'vercel' ELSE 'github' END WHERE "provider" = 'vercel' AND "state_delivered_at" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "integration_objects" ADD CONSTRAINT "integration_objects_mcp_server_id_mcp_servers_id_fk" FOREIGN KEY ("mcp_server_id") REFERENCES "public"."mcp_servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integration_objects" ADD CONSTRAINT "integration_objects_source_valid" CHECK ("integration_objects"."source" IN ('calendar', 'clickup', 'contacts', 'custom_mcp', 'docs', 'drive', 'github', 'gmail', 'imessage', 'linear', 'mcp', 'notion', 'polylane', 'railway', 'sentry', 'sheets', 'slack', 'slides', 'system', 'vercel'));--> statement-breakpoint
ALTER TABLE "integration_objects" ADD CONSTRAINT "integration_objects_source_server" CHECK (("integration_objects"."source" IS NOT DISTINCT FROM 'custom_mcp') = ("integration_objects"."mcp_server_id" IS NOT NULL));
