ALTER TABLE "meeting" ADD COLUMN "map_adopted" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "meeting" ADD COLUMN "adopt_snapshot_at" timestamp;--> statement-breakpoint
CREATE UNIQUE INDEX "meeting_map_live_uq" ON "meeting" USING btree ("map_id") WHERE "meeting"."deleted_at" is null;