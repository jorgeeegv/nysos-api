ALTER TYPE "public"."access_request_status" ADD VALUE 'blocked';--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "blocked_at" timestamp with time zone;