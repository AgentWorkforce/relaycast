-- How far each agent has read each DM thread (POST
-- /v1/dm/:conversation_id/threads/:thread_id/read). Additive: existing rows and
-- cursors are untouched, and a thread without a row has never been marked read.
CREATE TABLE dm_thread_reads (
  thread_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  last_read_id TEXT NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (thread_id, agent_id)
);

CREATE INDEX idx_dm_thread_reads_agent ON dm_thread_reads(agent_id);
