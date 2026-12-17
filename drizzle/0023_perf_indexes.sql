CREATE INDEX "comment_map_idx" ON "comment" USING btree ("map_id");--> statement-breakpoint
CREATE INDEX "map_project_idx" ON "map" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "map_version_map_idx" ON "map_version" USING btree ("map_id","created_at");