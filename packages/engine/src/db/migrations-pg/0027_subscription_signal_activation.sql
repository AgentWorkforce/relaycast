ALTER TABLE "event_subscriptions" ADD COLUMN "signal_active" boolean;--> statement-breakpoint
ALTER TABLE "event_subscriptions" ADD CONSTRAINT "event_subscriptions_activation" CHECK (
      ("event_subscriptions"."payload_mode" = 'full' AND "event_subscriptions"."signal_active" IS NULL)
      OR ("event_subscriptions"."payload_mode" = 'signal' AND NOT "event_subscriptions"."is_active")
    );