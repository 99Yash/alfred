ALTER TABLE "mcp_catalog_revisions" ADD COLUMN "refused_tools" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "mcp_connections" ADD COLUMN "last_error_code" text;