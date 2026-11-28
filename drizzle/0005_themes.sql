ALTER TABLE "user" ALTER COLUMN "theme" SET DEFAULT 'white';--> statement-breakpoint
UPDATE "user" SET "theme" = 'white' WHERE "theme" IN ('default', 'kids');
