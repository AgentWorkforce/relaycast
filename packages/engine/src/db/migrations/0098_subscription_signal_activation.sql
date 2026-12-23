-- Pause pre-gate signals. A legacy worker treats every is_active target
-- as trusted for full bodies. Only upgraded workers read signal_active.
UPDATE event_subscriptions SET is_active = 0 WHERE payload_mode = 'signal';
--> statement-breakpoint
ALTER TABLE event_subscriptions ADD COLUMN signal_active INTEGER
  CONSTRAINT event_subscriptions_activation CHECK (
    (payload_mode = 'full' AND signal_active IS NULL)
    OR (payload_mode = 'signal' AND NOT is_active)
  );
