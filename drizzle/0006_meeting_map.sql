ALTER TABLE "meeting_report" ADD COLUMN "interim_through_ms" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
INSERT INTO "user" (id, name, email, email_verified, username, display_username, role, banned, ban_reason, status) VALUES ('meeting-ai', '회의 AI', 'meeting-ai@system.invalid', false, 'meeting-ai', '회의 AI', 'user', true, 'system', 'active') ON CONFLICT DO NOTHING;
