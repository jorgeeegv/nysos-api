ALTER TABLE "activities" ADD COLUMN "name" text;--> statement-breakpoint
ALTER TABLE "daily_health" ADD COLUMN "sleep_score" integer;--> statement-breakpoint
ALTER TABLE "daily_health" ADD COLUMN "hrv_last_night_avg" integer;--> statement-breakpoint
ALTER TABLE "daily_health" ADD COLUMN "calories_total" integer;--> statement-breakpoint
ALTER TABLE "daily_health" ADD COLUMN "intensity_minutes" integer;