ALTER TABLE "event_subscriptions" ADD COLUMN "payload_mode" text DEFAULT 'full' NOT NULL;--> statement-breakpoint
ALTER TABLE "event_subscriptions" ADD COLUMN "signal_agent_id" text;