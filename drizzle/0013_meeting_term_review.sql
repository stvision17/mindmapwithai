ALTER TABLE "meeting_report" ADD COLUMN "term_review" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "meeting_report" ADD COLUMN "materials_hash" text;