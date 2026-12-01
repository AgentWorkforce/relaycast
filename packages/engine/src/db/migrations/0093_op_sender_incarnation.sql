-- PROVISIONAL unshipped numbering; reconcile held migration lanes before landing.
ALTER TABLE direct_dm_idempotency ADD COLUMN sender_binding TEXT;
CREATE INDEX idx_direct_dm_sender_message ON direct_dm_idempotency(workspace_id, message_id) WHERE sender_binding IS NOT NULL;
CREATE TABLE sender_incarnations (
 id TEXT PRIMARY KEY NOT NULL,
 workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
 agent_id TEXT NOT NULL, public_key TEXT NOT NULL, enrollment_ref TEXT NOT NULL,
 enrollment_revision TEXT NOT NULL, logical_runtime_id TEXT NOT NULL, allowed_translator_id TEXT,
 previous_id TEXT, issued_at INTEGER NOT NULL, observed_at INTEGER NOT NULL,
 valid_until INTEGER NOT NULL, retired_at INTEGER, fence INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX sender_incarnations_key_unique ON sender_incarnations(workspace_id, agent_id, public_key);
CREATE UNIQUE INDEX sender_incarnations_active_unique ON sender_incarnations(workspace_id, agent_id) WHERE retired_at IS NULL;
CREATE TABLE sender_challenges (
 id TEXT PRIMARY KEY NOT NULL,
 workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
 agent_id TEXT NOT NULL, fingerprint TEXT NOT NULL, challenge TEXT NOT NULL,
 expires_at INTEGER NOT NULL, consumed_at INTEGER
);
CREATE INDEX sender_challenges_expiry ON sender_challenges(expires_at);
CREATE TABLE sender_enrollment_operations (
 id TEXT PRIMARY KEY NOT NULL,
 workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
 agent_id TEXT NOT NULL, fingerprint TEXT NOT NULL, response TEXT NOT NULL
);
CREATE INDEX sender_enrollment_operations_actor ON sender_enrollment_operations(workspace_id, agent_id);
CREATE TRIGGER sender_epoch_immutable BEFORE UPDATE ON sender_incarnations
WHEN OLD.id IS NOT NEW.id OR OLD.workspace_id IS NOT NEW.workspace_id OR OLD.agent_id IS NOT NEW.agent_id
 OR OLD.public_key IS NOT NEW.public_key OR OLD.enrollment_ref IS NOT NEW.enrollment_ref
 OR OLD.logical_runtime_id IS NOT NEW.logical_runtime_id OR OLD.allowed_translator_id IS NOT NEW.allowed_translator_id
 OR OLD.previous_id IS NOT NEW.previous_id OR OLD.issued_at IS NOT NEW.issued_at
 OR (OLD.retired_at IS NOT NULL AND OLD.retired_at IS NOT NEW.retired_at)
BEGIN SELECT RAISE(ABORT, 'sender incarnation identity is immutable'); END;
CREATE TRIGGER sender_binding_immutable BEFORE UPDATE ON direct_dm_idempotency
WHEN OLD.sender_binding IS NOT NULL AND (OLD.id IS NOT NEW.id OR OLD.workspace_id IS NOT NEW.workspace_id
 OR OLD.message_id IS NOT NEW.message_id OR OLD.fingerprint IS NOT NEW.fingerprint OR OLD.sender_binding IS NOT NEW.sender_binding)
BEGIN SELECT RAISE(ABORT, 'accepted sender binding is immutable'); END;
CREATE TRIGGER agents_retire_sender_epoch AFTER UPDATE OF status, location_node_id, provider_name ON agents
WHEN NEW.status = 'released' OR OLD.location_node_id IS NOT NEW.location_node_id OR OLD.provider_name IS NOT NEW.provider_name
BEGIN UPDATE sender_incarnations SET retired_at = MAX(unixepoch(), issued_at), fence = fence + 1
 WHERE workspace_id = NEW.workspace_id AND agent_id = NEW.id AND retired_at IS NULL; END;

CREATE INDEX sender_challenges_workspace ON sender_challenges(workspace_id);
CREATE INDEX sender_challenges_unused_expiry ON sender_challenges(expires_at,id) WHERE consumed_at IS NULL;
CREATE INDEX idx_direct_dm_unbound_retention ON direct_dm_idempotency(created_at,id) WHERE sender_binding IS NULL;
-- Preserve historical epochs when agent retention hard-deletes its actor.
CREATE TRIGGER agents_delete_retire_sender_epoch AFTER DELETE ON agents
BEGIN UPDATE sender_incarnations SET retired_at = MAX(unixepoch(), issued_at), fence = fence + 1
 WHERE workspace_id = OLD.workspace_id AND agent_id = OLD.id AND retired_at IS NULL; END;
-- Message retention must erase copied receipt content while preserving the
-- immutable no-reissue identity and content-free historical binding.
CREATE TRIGGER messages_scrub_sender_receipt AFTER DELETE ON messages
BEGIN UPDATE direct_dm_idempotency SET response = '{}'
 WHERE workspace_id = OLD.workspace_id AND message_id = OLD.id AND sender_binding IS NOT NULL; END;
