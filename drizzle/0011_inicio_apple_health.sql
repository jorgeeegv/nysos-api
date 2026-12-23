CREATE TABLE "apple_health_daily" (
	"user_id" uuid NOT NULL,
	"day" date NOT NULL,
	"steps" integer,
	"sleep_seconds" integer,
	"weight_kg" real,
	"resting_hr" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "apple_health_daily_user_id_day_pk" PRIMARY KEY("user_id","day")
);
--> statement-breakpoint
CREATE TABLE "apple_health_tokens" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"token_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone,
	CONSTRAINT "apple_health_tokens_tokenHash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
ALTER TABLE "apple_health_daily" ADD CONSTRAINT "apple_health_daily_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "apple_health_tokens" ADD CONSTRAINT "apple_health_tokens_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- Quien ya tenía secciones estrena Inicio como primera pestaña y pantalla de apertura; se cambia en Cuenta › Secciones.
UPDATE "user_layouts"
SET "layout" = jsonb_set(jsonb_set("layout", '{home}', '"inicio"'), '{sections}', '[{"id":"inicio","enabled":true,"blocks":[]}]'::jsonb || ("layout" -> 'sections')), "updated_at" = now()
WHERE NOT ("layout" -> 'sections') @> '[{"id":"inicio"}]'::jsonb;
