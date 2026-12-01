ALTER TABLE "ingestion_state" ADD COLUMN "coverage_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "ingestion_state" ADD COLUMN "coverage_broken_at" timestamp with time zone;--> statement-breakpoint
-- No past listing is proven complete, so an existing Gmail cursor proves sight only from now on:
-- the history chain from its cursor stores every later message. A row with an open gap proves
-- nothing, and records the break so that a listing that started before it cannot prove sight.
UPDATE "ingestion_state"
   SET "coverage_since" = now()
 WHERE "provider" = 'google'
   AND "stream" = 'messages'
   AND "state" ->> 'historyId' IS NOT NULL
   AND coalesce("state" ->> 'coverageGap', 'false') <> 'true';--> statement-breakpoint
UPDATE "ingestion_state"
   SET "coverage_broken_at" = now()
 WHERE "provider" = 'google'
   AND "stream" = 'messages'
   AND "state" ->> 'coverageGap' = 'true';
