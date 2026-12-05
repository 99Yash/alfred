-- ADR-0137 decision 9, the contract step. Migration 0190 copied the standing instructions to
-- "instructions" and kept the "user_facts" rows for the server of the last release. That server
-- is gone, and no reader of this release reads the "user_facts" rows.
-- The old trigger goes first, so the delete below does not raise the revision.
DROP TRIGGER IF EXISTS user_facts_instruction_set_revision ON "user_facts";--> statement-breakpoint
DROP FUNCTION IF EXISTS user_facts_raise_instruction_set_revision();--> statement-breakpoint
-- The old server wrote "user_facts" until the new one passed its health check. Copy each row that
-- it added or changed after the copy of 0190: a new id, or a row newer than its copy. A row that
-- nobody changed has the same time on both sides, and stays as it is.
INSERT INTO "instructions" ("id", "user_id", "value", "status", "evidence", "producer", "valid_from", "valid_until", "supersedes_id", "row_version", "created_at", "updated_at")
SELECT "id", "user_id", "value",
  CASE "status" WHEN 'confirmed' THEN 'confirmed' WHEN 'rejected' THEN 'rejected' WHEN 'retired' THEN 'rejected' ELSE 'edited' END,
  "evidence", "producer", "valid_from", "valid_until", "supersedes_id", "row_version", "created_at", "updated_at"
FROM "user_facts"
WHERE "key" = 'standing_instruction'
ON CONFLICT ("id") DO UPDATE SET
  "value" = EXCLUDED."value",
  "status" = EXCLUDED."status",
  "evidence" = EXCLUDED."evidence",
  "producer" = EXCLUDED."producer",
  "valid_from" = EXCLUDED."valid_from",
  "valid_until" = EXCLUDED."valid_until",
  "supersedes_id" = EXCLUDED."supersedes_id",
  "row_version" = greatest("instructions"."row_version", EXCLUDED."row_version") + 1,
  "updated_at" = EXCLUDED."updated_at"
WHERE coalesce(EXCLUDED."updated_at", EXCLUDED."created_at")
    > coalesce("instructions"."updated_at", "instructions"."created_at");--> statement-breakpoint
DELETE FROM "user_facts" WHERE "key" = 'standing_instruction';--> statement-breakpoint
ALTER TABLE "user_facts" ADD CONSTRAINT "user_facts_no_standing_instruction" CHECK ("user_facts"."key" <> 'standing_instruction');
