CREATE TYPE "public"."tx_source" AS ENUM('manual', 'shortcut');--> statement-breakpoint
CREATE TYPE "public"."tx_status" AS ENUM('confirmed', 'pending');--> statement-breakpoint
CREATE TABLE "finance_ingest_tokens" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"token_hash" text NOT NULL,
	"default_account_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone,
	CONSTRAINT "finance_ingest_tokens_tokenHash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "finance_notify_settings" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"new_transactions" boolean DEFAULT true NOT NULL,
	"budget" boolean DEFAULT true NOT NULL,
	"budget_alert_month" text,
	"budget_alert_level" smallint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "transactions" ADD COLUMN "status" "tx_status" DEFAULT 'confirmed' NOT NULL;--> statement-breakpoint
ALTER TABLE "transactions" ADD COLUMN "source" "tx_source" DEFAULT 'manual' NOT NULL;--> statement-breakpoint
ALTER TABLE "transactions" ADD COLUMN "merchant" text;--> statement-breakpoint
ALTER TABLE "finance_ingest_tokens" ADD CONSTRAINT "finance_ingest_tokens_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance_ingest_tokens" ADD CONSTRAINT "finance_ingest_tokens_default_account_id_accounts_id_fk" FOREIGN KEY ("default_account_id") REFERENCES "public"."accounts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance_notify_settings" ADD CONSTRAINT "finance_notify_settings_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;