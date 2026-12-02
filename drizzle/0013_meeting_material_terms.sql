CREATE TABLE "meeting_material_terms" (
	"meeting_id" text NOT NULL,
	"content_hash" text NOT NULL,
	"terms" jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "meeting_material_terms_meeting_id_content_hash_pk" PRIMARY KEY("meeting_id","content_hash")
);
--> statement-breakpoint
ALTER TABLE "meeting_material_terms" ADD CONSTRAINT "meeting_material_terms_meeting_id_meeting_id_fk" FOREIGN KEY ("meeting_id") REFERENCES "public"."meeting"("id") ON DELETE cascade ON UPDATE no action;