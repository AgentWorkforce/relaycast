// idx_agents_liveness_restore as test fixture DDL. schema.ts and schema.pg.ts
// declare it and SQLite 0100 / PostgreSQL 0029 create it;
// src/db/__tests__/schema.pg.test.ts checks all of them match this.
export const RESTORE_INDEX = 'idx_agents_liveness_restore';
export const RESTORE_INDEX_COLUMNS = ['workspace_id', 'status', 'status_before_liveness_loss'];
export const RESTORE_INDEX_WHERE = `status = 'offline' AND location_type = 'via_node' AND location_node_id IS NOT NULL`;
export const RESTORE_INDEX_DDL = `CREATE INDEX ${RESTORE_INDEX} ON agents (${RESTORE_INDEX_COLUMNS.join(', ')}) WHERE ${RESTORE_INDEX_WHERE}`;
