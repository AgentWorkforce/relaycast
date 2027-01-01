-- Coalescing buffers for message triggers (engine/trigger.ts). A matching
-- message waits here until its buffer is due and then reaches the action as
-- part of one batch, instead of being dropped by the old 5 s rate limit.
-- Additive only: one nullable column and two new tables, no backfill, so it
-- is safe to apply before the code that reads it deploys. Times in the new
-- tables are epoch milliseconds.

ALTER TABLE triggers ADD COLUMN coalesce TEXT;

CREATE TABLE trigger_buffers (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL,
  trigger_id TEXT NOT NULL,
  coalesce_key TEXT NOT NULL,
  first_pending_at INTEGER,
  flush_at INTEGER,
  last_fired_at INTEGER,
  flush_seq INTEGER NOT NULL DEFAULT 0,
  batch_seq INTEGER,
  overflow_count INTEGER NOT NULL DEFAULT 0,
  batch_overflow_count INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
  FOREIGN KEY (trigger_id) REFERENCES triggers(id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX trigger_buffers_trigger_key_unique
  ON trigger_buffers(trigger_id, coalesce_key);
CREATE INDEX idx_trigger_buffers_flush ON trigger_buffers(flush_at);
CREATE INDEX idx_trigger_buffers_workspace ON trigger_buffers(workspace_id);

CREATE TABLE trigger_buffer_events (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL,
  buffer_id TEXT NOT NULL,
  trigger_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  payload TEXT NOT NULL,
  batch_seq INTEGER,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
  FOREIGN KEY (buffer_id) REFERENCES trigger_buffers(id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX trigger_buffer_events_trigger_message_unique
  ON trigger_buffer_events(trigger_id, message_id);
CREATE INDEX idx_trigger_buffer_events_buffer
  ON trigger_buffer_events(buffer_id, created_at, id);
CREATE INDEX idx_trigger_buffer_events_workspace
  ON trigger_buffer_events(workspace_id);
