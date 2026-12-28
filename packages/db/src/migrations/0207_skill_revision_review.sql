ALTER TABLE "skill_revisions" ADD COLUMN "review" text DEFAULT 'accepted' NOT NULL;--> statement-breakpoint
ALTER TABLE "skill_revisions" ADD COLUMN "base_revision_id" text;--> statement-breakpoint
ALTER TABLE "skill_revisions" ADD COLUMN "proposed_name" text;--> statement-breakpoint
ALTER TABLE "skill_revisions" ADD COLUMN "decided_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "skill_revisions_pending_idx" ON "skill_revisions" USING btree ("skill_id") WHERE "skill_revisions"."review" = 'pending';--> statement-breakpoint
ALTER TABLE "skill_revisions" ADD CONSTRAINT "skill_revisions_review_valid" CHECK ("skill_revisions"."review" IN ('accepted', 'pending', 'rejected', 'superseded'));