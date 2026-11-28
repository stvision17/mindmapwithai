ALTER TABLE "meeting" ADD COLUMN "map_linked_at" timestamp;--> statement-breakpoint
ALTER TABLE "meeting_report" ADD COLUMN "final_hash" text;--> statement-breakpoint
ALTER TABLE "meeting_report" ADD COLUMN "final_runs" integer DEFAULT 0 NOT NULL;