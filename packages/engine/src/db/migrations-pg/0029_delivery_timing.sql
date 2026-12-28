ALTER TABLE "deliveries" ADD COLUMN "first_fetched_at" bigint;--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD COLUMN "callback_started_at" bigint;--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD COLUMN "callback_accepted_at" bigint;