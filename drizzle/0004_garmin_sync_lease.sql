ALTER TABLE "integrations" ADD COLUMN "sync_locked_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "integrations" ADD COLUMN "rate_limited_until" timestamp with time zone;