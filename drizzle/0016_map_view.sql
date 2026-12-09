CREATE TABLE "map_view" (
	"user_id" text NOT NULL,
	"map_id" text NOT NULL,
	"viewed_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "map_view_user_id_map_id_pk" PRIMARY KEY("user_id","map_id")
);
--> statement-breakpoint
ALTER TABLE "map_view" ADD CONSTRAINT "map_view_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "map_view" ADD CONSTRAINT "map_view_map_id_map_id_fk" FOREIGN KEY ("map_id") REFERENCES "public"."map"("id") ON DELETE cascade ON UPDATE no action;