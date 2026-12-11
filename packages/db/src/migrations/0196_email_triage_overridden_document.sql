ALTER TABLE "email_triage" ADD COLUMN "overridden_document_id" text;--> statement-breakpoint
-- The correction evidence reads the sender of the corrected message (triage-theory-v1 slice 5).
-- No past row recorded it. The best record is the row's current message: on a row whose
-- `document_id` moved after the correction, this is a newer message of the same thread.
UPDATE "email_triage"
   SET "overridden_document_id" = "document_id"
 WHERE "source" = 'user'
   AND "overridden_document_id" IS NULL;
