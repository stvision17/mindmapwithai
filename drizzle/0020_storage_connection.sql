CREATE TABLE "storage_connect_state" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"purpose" jsonb NOT NULL,
	"verifier" text NOT NULL,
	"expires_at" timestamp NOT NULL
);
--> statement-breakpoint
CREATE TABLE "storage_connection" (
	"id" text PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"owner_user_id" text NOT NULL,
	"project_id" text,
	"account_email" text,
	"refresh_token" text NOT NULL,
	"access_token" text,
	"access_expires_at" timestamp,
	"folder_id" text,
	"status" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "stored_file" ADD COLUMN "connection_id" text;--> statement-breakpoint
ALTER TABLE "storage_connect_state" ADD CONSTRAINT "storage_connect_state_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "storage_connection" ADD CONSTRAINT "storage_connection_owner_user_id_user_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "storage_connection" ADD CONSTRAINT "storage_connection_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "storage_connection_personal_uq" ON "storage_connection" USING btree ("owner_user_id","provider") WHERE "storage_connection"."project_id" is null and "storage_connection"."status" <> 'retired';--> statement-breakpoint
CREATE UNIQUE INDEX "storage_connection_project_uq" ON "storage_connection" USING btree ("project_id") WHERE "storage_connection"."project_id" is not null and "storage_connection"."status" <> 'retired';--> statement-breakpoint
ALTER TABLE "stored_file" ADD CONSTRAINT "stored_file_connection_id_storage_connection_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."storage_connection"("id") ON DELETE set null ON UPDATE no action;