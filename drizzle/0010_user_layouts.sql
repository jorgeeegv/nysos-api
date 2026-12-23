CREATE TABLE "user_layouts" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"layout" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "user_layouts" ADD CONSTRAINT "user_layouts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- Quien ya usaba la app conserva todas las secciones y el inicio en Fitness; el primer uso es solo para usuarios nuevos.
INSERT INTO "user_layouts" ("user_id", "layout")
SELECT "id", '{"version":1,"home":"fitness","sections":[{"id":"objetivos","enabled":true,"blocks":[]},{"id":"finanzas","enabled":true,"blocks":["ingesta","simulador"]},{"id":"fitness","enabled":true,"blocks":["rutina","suplementos","salud"]}]}'::jsonb
FROM "users";
