CREATE TABLE "meeting_material" (
	"id" text PRIMARY KEY NOT NULL,
	"meeting_id" text NOT NULL,
	"name" text NOT NULL,
	"format" text NOT NULL,
	"markdown" text NOT NULL,
	"terms" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"uploaded_by" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "meeting_material_terms" (
	"meeting_id" text NOT NULL,
	"content_hash" text NOT NULL,
	"terms" jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "meeting_material_terms_meeting_id_content_hash_pk" PRIMARY KEY("meeting_id","content_hash")
);
--> statement-breakpoint
ALTER TABLE "meeting" ADD COLUMN "material_terms_calls" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "meeting_material" ADD CONSTRAINT "meeting_material_meeting_id_meeting_id_fk" FOREIGN KEY ("meeting_id") REFERENCES "public"."meeting"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meeting_material" ADD CONSTRAINT "meeting_material_uploaded_by_user_id_fk" FOREIGN KEY ("uploaded_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meeting_material_terms" ADD CONSTRAINT "meeting_material_terms_meeting_id_meeting_id_fk" FOREIGN KEY ("meeting_id") REFERENCES "public"."meeting"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "meeting_material_meeting_idx" ON "meeting_material" USING btree ("meeting_id");