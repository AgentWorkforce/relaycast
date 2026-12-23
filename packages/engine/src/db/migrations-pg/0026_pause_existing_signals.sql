-- Pause pre-gate signals before reserving is_active for full subscriptions.
-- Upgrade all API and worker processes before explicitly reactivating them.
UPDATE "event_subscriptions" SET "is_active" = false WHERE "payload_mode" = 'signal';
