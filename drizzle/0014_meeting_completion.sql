ALTER TABLE "meeting_report" ADD COLUMN "completion_ran_at" timestamp;--> statement-breakpoint
ALTER TABLE "meeting_report" ADD COLUMN "completion" jsonb;