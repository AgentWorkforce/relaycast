-- Mobile push for the Node self-host server (docs/mobile-push.md): APNs device
-- registrations and the scoped owner-inbox alert receiver. Additive only: new
-- empty tables, so it is safe to apply before the code that reads them deploys.
-- Relaycast Cloud keeps its own tables of these names (its D1 migrations 0064,
-- 0097 and 0098); do not copy this file there.

CREATE TABLE mobile_push_devices (
  device_token TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  apns_topic TEXT NOT NULL,
  registration_generation TEXT NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, agent_id) REFERENCES agents(workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX idx_mobile_push_devices_recipient ON mobile_push_devices(workspace_id, agent_id);

-- Scopes and credentials are provisioned only by an authorized operator.
CREATE TABLE owner_inbox_alert_scopes (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL,
  recipient_id TEXT NOT NULL,
  authority_ref TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, recipient_id) REFERENCES agents(workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX idx_owner_inbox_alert_scopes_recipient ON owner_inbox_alert_scopes(workspace_id, recipient_id);

CREATE TABLE owner_inbox_alert_credentials (
  token_hash TEXT PRIMARY KEY NOT NULL,
  scope_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  FOREIGN KEY (scope_id) REFERENCES owner_inbox_alert_scopes(id) ON DELETE CASCADE
);
CREATE INDEX idx_owner_inbox_alert_credentials_scope ON owner_inbox_alert_credentials(scope_id);

CREATE TABLE owner_inbox_alerts (
  id TEXT PRIMARY KEY NOT NULL,
  scope_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  planned_at INTEGER,
  FOREIGN KEY (scope_id) REFERENCES owner_inbox_alert_scopes(id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX owner_inbox_alerts_scope_key_unique ON owner_inbox_alerts(scope_id, idempotency_key);
CREATE INDEX idx_owner_inbox_alerts_scope_created ON owner_inbox_alerts(scope_id, created_at);
CREATE INDEX idx_owner_inbox_alerts_expiry ON owner_inbox_alerts(expires_at);

CREATE TABLE owner_inbox_alert_deliveries (
  alert_id TEXT NOT NULL,
  device_token TEXT NOT NULL,
  environment TEXT NOT NULL,
  apns_topic TEXT NOT NULL,
  device_generation TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  lease_id TEXT,
  lease_until INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  settled_at INTEGER,
  PRIMARY KEY (alert_id, device_token),
  FOREIGN KEY (alert_id) REFERENCES owner_inbox_alerts(id) ON DELETE CASCADE
);

-- Rebinding a scope could redirect hints already accepted under it.
CREATE TRIGGER owner_inbox_alert_scope_immutable
BEFORE UPDATE OF workspace_id, recipient_id, authority_ref ON owner_inbox_alert_scopes
BEGIN
  SELECT RAISE(ABORT, 'owner inbox scope binding is immutable');
END;
