-- Additive, dormant until an explicit workspace-admin restore request.
CREATE TABLE hosted_identity_restores (
 operation_id TEXT NOT NULL,
 workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
 manifest_digest TEXT NOT NULL,
 manifest TEXT NOT NULL,
 before_images TEXT NOT NULL,
 handoff_hash TEXT NOT NULL,
 sealed_credentials TEXT NOT NULL,
 phase TEXT NOT NULL,
 activation_nonce TEXT,
 actor TEXT NOT NULL,
 created_at INTEGER NOT NULL DEFAULT (unixepoch()),
 PRIMARY KEY(workspace_id, operation_id),
 CONSTRAINT hosted_identity_restores_phase_check CHECK (phase IN ('prepared', 'active', 'cancelled'))
);
