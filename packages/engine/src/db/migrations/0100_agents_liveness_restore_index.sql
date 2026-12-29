-- Under node liveness authority, listAgents for a non-offline status reads
-- offline rows only when they saved that status and are hosted via a node
-- (only a live hosting node restores it). Without this index that branch
-- walked every offline row in the workspace through idx_agents_roster. The
-- partial index holds just those rows; `status` leads after the workspace so
-- SQLite prefers it over idx_agents_roster without stats, and the read names
-- the same literal predicate so SQLite can prove it. No data changes.
CREATE INDEX IF NOT EXISTS idx_agents_liveness_restore
  ON agents(workspace_id, status, status_before_liveness_loss)
  WHERE status = 'offline' AND location_type = 'via_node' AND location_node_id IS NOT NULL;
