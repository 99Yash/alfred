ALTER TABLE "mcp_oauth_credentials" ADD COLUMN "consented_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "mcp_oauth_credentials" ADD COLUMN "ended_at_limit_days" integer;