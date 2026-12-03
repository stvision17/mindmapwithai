ALTER TABLE "user" ADD COLUMN "feat_ai" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "feat_search" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "feat_meeting" boolean DEFAULT false NOT NULL;--> statement-breakpoint
INSERT INTO "app_setting" ("key", "value") SELECT 'auth.masterUserIds', jsonb_agg("id" ORDER BY "username") FROM "user" WHERE "username" IN ('hoons', 'claude') HAVING count(*) > 0 ON CONFLICT ("key") DO NOTHING;--> statement-breakpoint
UPDATE "user" SET "role" = 'admin' WHERE "username" IN ('hoons', 'claude');
