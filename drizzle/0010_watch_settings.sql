CREATE TABLE "watch_settings" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"brand" text DEFAULT 'garmin' NOT NULL,
	"token_hash" text,
	"token_created_at" timestamp with time zone,
	"last_received_at" timestamp with time zone,
	CONSTRAINT "watch_settings_tokenHash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
ALTER TABLE "watch_settings" ADD CONSTRAINT "watch_settings_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;