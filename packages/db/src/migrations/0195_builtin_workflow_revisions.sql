-- workflows.md §4: every run names its definition. A built-in revision names its registered code
-- by `code_version` and has no brief. The seeder writes these rows at boot.
--
-- Expand only. The old server writes user revisions with a brief and no `code_version`, so the
-- check holds for its inserts. It reads a built-in revision only through the sync join, which
-- falls back to `workflows.brief` (null for a built-in) when the revision brief is null.
ALTER TABLE "workflow_revisions" ALTER COLUMN "brief" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "workflow_revisions" ADD COLUMN "code_version" integer;--> statement-breakpoint
ALTER TABLE "workflow_revisions" ADD CONSTRAINT "workflow_revisions_one_artifact" CHECK (("workflow_revisions"."brief" IS NULL) <> ("workflow_revisions"."code_version" IS NULL));
