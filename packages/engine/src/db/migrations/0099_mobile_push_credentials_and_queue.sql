ALTER TABLE mobile_push_devices ADD COLUMN credential_hash text;
CREATE INDEX idx_owner_inbox_alerts_unplanned ON owner_inbox_alerts(created_at, id) WHERE planned_at IS NULL;
CREATE INDEX idx_owner_inbox_deliveries_due ON owner_inbox_alert_deliveries(lease_until, alert_id) WHERE status = 'pending';
