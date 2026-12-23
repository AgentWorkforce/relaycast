-- Who may message whose agents: the snapshot Control pushes with PUT
-- /internal/workspaces/:id/messaging-policy, plus the reply exception. Additive
-- only: new tables, no backfill. A workspace with no messaging_policies row
-- is mode `off` and behaves exactly as before, so this is safe to apply before
-- the code that reads it deploys.

CREATE TABLE messaging_policies (
  workspace_id TEXT PRIMARY KEY NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL,
  mode TEXT NOT NULL,
  default_scope TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE messaging_policy_people (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  person_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  allow TEXT NOT NULL,
  teams TEXT NOT NULL,
  admin INTEGER NOT NULL,
  guest INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, person_id)
);

CREATE TABLE messaging_policy_guest_grants (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  guest_id TEXT NOT NULL,
  person_id TEXT NOT NULL,
  PRIMARY KEY (workspace_id, guest_id, person_id)
);

CREATE TABLE messaging_policy_agents (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL,
  person_id TEXT NOT NULL,
  PRIMARY KEY (workspace_id, agent_id)
);

-- from_agent_id may answer to_agent_id: a message from to_agent_id to
-- from_agent_id was accepted at granted_at. Written only while the workspace
-- mode is not `off`; ignored after 30 days.
CREATE TABLE messaging_reply_grants (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  from_agent_id TEXT NOT NULL,
  to_agent_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  granted_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, from_agent_id, to_agent_id, conversation_id)
);

CREATE INDEX idx_messaging_reply_grants_granted ON messaging_reply_grants(workspace_id, granted_at);
