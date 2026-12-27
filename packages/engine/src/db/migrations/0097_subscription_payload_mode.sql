ALTER TABLE event_subscriptions ADD COLUMN payload_mode TEXT NOT NULL DEFAULT 'full';
--> statement-breakpoint
ALTER TABLE event_subscriptions ADD COLUMN signal_agent_id TEXT;
