CREATE TABLE "briefing_ask_ledgers" (
	"user_id" text PRIMARY KEY NOT NULL,
	"deadlines_read_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT current_timestamp
);
--> statement-breakpoint
CREATE TABLE "briefing_ask_mentions" (
	"id" text PRIMARY KEY NOT NULL,
	"ask_id" text NOT NULL,
	"briefing_id" text NOT NULL,
	"reason" text NOT NULL,
	"mentioned_at" timestamp with time zone NOT NULL,
	CONSTRAINT "briefing_ask_mentions_reason_valid" CHECK ("briefing_ask_mentions"."reason" IN ('carried', 'changed', 'new', 'reminder'))
);
--> statement-breakpoint
CREATE TABLE "briefing_asks" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"summary" text NOT NULL,
	"evidence" jsonb NOT NULL,
	"deadline" jsonb,
	"ended_at" timestamp with time zone,
	"news_as_of" timestamp with time zone NOT NULL,
	"reminder_briefing_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT current_timestamp
);
--> statement-breakpoint
ALTER TABLE "briefing_ask_ledgers" ADD CONSTRAINT "briefing_ask_ledgers_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "briefing_ask_mentions" ADD CONSTRAINT "briefing_ask_mentions_ask_id_briefing_asks_id_fk" FOREIGN KEY ("ask_id") REFERENCES "public"."briefing_asks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "briefing_ask_mentions" ADD CONSTRAINT "briefing_ask_mentions_briefing_id_briefings_id_fk" FOREIGN KEY ("briefing_id") REFERENCES "public"."briefings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "briefing_asks" ADD CONSTRAINT "briefing_asks_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "briefing_asks" ADD CONSTRAINT "briefing_asks_reminder_briefing_id_briefings_id_fk" FOREIGN KEY ("reminder_briefing_id") REFERENCES "public"."briefings"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "briefing_ask_mentions_ask_briefing_idx" ON "briefing_ask_mentions" USING btree ("ask_id","briefing_id");--> statement-breakpoint
CREATE INDEX "briefing_ask_mentions_briefing_idx" ON "briefing_ask_mentions" USING btree ("briefing_id");--> statement-breakpoint
CREATE INDEX "briefing_asks_user_created_idx" ON "briefing_asks" USING btree ("user_id","created_at" DESC NULLS LAST);