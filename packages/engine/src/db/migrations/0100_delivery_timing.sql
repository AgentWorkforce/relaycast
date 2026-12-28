-- UTC epoch milliseconds. Leave historical observations unknown.
ALTER TABLE deliveries ADD COLUMN first_fetched_at integer;
ALTER TABLE webhook_deliveries ADD COLUMN callback_started_at integer;
ALTER TABLE webhook_deliveries ADD COLUMN callback_accepted_at integer;
