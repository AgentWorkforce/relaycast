import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { getSqliteDb, runMigrations } from '../../adapters/node/database.js';

it('upgrades existing actions and results additively, preserving rows and every original column and constraint', () => {
  const directory = fileURLToPath(new URL('../migrations/', import.meta.url));
  const handle = getSqliteDb(':memory:');
  const db = handle.sqlite;
  try {
    db.exec('CREATE TABLE _engine_migrations(name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)');
    for (const name of readdirSync(directory).filter(name => name.endsWith('.sql') && name < '0060').sort()) {
      db.exec(readFileSync(directory + name, 'utf8'));
      db.prepare('INSERT INTO _engine_migrations VALUES (?,0)').run(name);
    }
    db.exec(`INSERT INTO workspaces(id,name,api_key_hash) VALUES ('ws','fixture','key');
      INSERT INTO actions(id,workspace_id,name,description) VALUES ('act','ws','echo','existing short action');
      INSERT INTO action_invocations(id,workspace_id,action_id,action_name,status,output,completed_at)
        VALUES ('inv','ws','act','echo','completed','{"answer":42}',1000);`);
    const tables = ['actions', 'action_invocations'];
    const before = tables.map(name => ({ name,
      columns: db.pragma(`table_info(${name})`) as { name: string }[],
      rows: db.prepare(`SELECT * FROM ${name}`).all(),
      fks: db.pragma(`foreign_key_list(${name})`),
    }));
    expect(runMigrations(handle).applied).toEqual([
      '0060_durable_task_invocations.sql',
      '0061_messages_workspace_length_id_index.sql',
      '0062_direct_dm_idempotency.sql',
      '0063_node_rotation_recovery.sql',
      '0064_action_invocations_status_dispatched_index.sql',
      '0065_action_invocations_task_deadline_any_status.sql',
      '0066_action_invocations_status_sweep_ranges.sql',
      '0067_webhook_delivery_reliability.sql',
      '0068_spawn_canceled_index.sql',
      '0069_nodes_online_liveness_index.sql',
      '0070_agent_liveness_status.sql',
      '0071_node_liveness_revision.sql',
      '0073_workspace_key_rotation.sql',
      '0074_delivery_active_location_node_index.sql',
      '0075_message_mention_fts.sql',
      '0076_deliveries_agent_status_created_index.sql',
      '0077_drop_workspace_plan.sql',
      '0078_dm_participant_read_cursor.sql',
      '0079_credential_upgrades.sql',
      '0080_nodes_context_reachable_index.sql',
      '0081_delivery_confirmation.sql',
      '0082_pending_events_settled_retention.sql',
      '0083_strict_spawn_placement_token.sql',
      '0084_strict_spawn_dispatch_generation.sql',
      '0085_action_invocation_requester.sql',
      '0086_workspace_leaders.sql',
      '0087_message_owner_approval.sql',
      '0088_owner_approval_quote_redaction.sql',
      '0089_agent_canonical_name.sql',
      '0090_messages_channel_length_id_index.sql',
      '0091_delivery_settlement.sql',
      '0092_message_reply_intent.sql',
      '0093_op_sender_incarnation.sql',
      '0094_dm_thread_reads.sql',
      '0095_agent_device_tokens.sql',
      '0096_messaging_policy.sql',
      '0097_subscription_payload_mode.sql',
      '0098_mobile_push.sql',
      '0099_mobile_push_credentials_and_queue.sql',
      '0100_agents_liveness_restore_index.sql', '0102_hosted_identity_restores.sql',
    ]);
    for (const table of before) {
      const columns = db.pragma(`table_info(${table.name})`) as { name: string }[];
      expect(columns.slice(0, table.columns.length)).toEqual(table.columns);
      expect(columns).toHaveLength(table.columns.length + (table.name === 'action_invocations' ? 6 : 1));
      // 0085 appends the requester FK (numbered first by SQLite); every
      // original FK must survive unchanged under its original id.
      const fks = (db.pragma(`foreign_key_list(${table.name})`) as { id: number; from: string }[]);
      const added = fks.filter(fk => fk.from === 'requester_agent_id');
      expect(added).toHaveLength(table.name === 'action_invocations' ? 1 : 0);
      expect(fks.filter(fk => fk.from !== 'requester_agent_id').map(fk => ({ ...fk, id: fk.id - added.length })))
        .toEqual(table.fks);
      expect(db.prepare(`SELECT ${table.columns.map(c => c.name).join(',')} FROM ${table.name}`).all()).toEqual(table.rows);
    }
    expect(db.prepare('SELECT execution_mode FROM actions').get()).toEqual({ execution_mode: 'short' });
    expect(db.prepare('SELECT task_state FROM action_invocations').get()).toEqual({ task_state: null });
    expect(db.prepare('SELECT spawn_placement_token FROM action_invocations').get())
      .toEqual({ spawn_placement_token: null });
    expect(db.prepare('SELECT spawn_dispatch_generation FROM action_invocations').get())
      .toEqual({ spawn_dispatch_generation: 0 });
    expect(db.prepare('SELECT requester_agent_id, requester_name FROM action_invocations').get())
      .toEqual({ requester_agent_id: null, requester_name: null });
    expect(db.pragma('foreign_key_check')).toEqual([]);
    expect(runMigrations(handle).applied).toEqual([]);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_action_invocations_task_deadline'").get()).toBeDefined();
    // The sweeps bind statuses as parameters, which a partial index on literal
    // statuses cannot serve; production scanned the whole table (D1 overload).
    const plan = (query: string, ...params: unknown[]) =>
      (db.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...params) as { detail: string }[]).map(row => row.detail).join(' | ');
    // Each sweep must seek a range on its own timestamp, not merely the status prefix.
    expect(plan('SELECT * FROM action_invocations WHERE status IN (?) AND dispatched_at <= ?', 'dispatched', 0))
      .toMatch(/idx_action_invocations_status_dispatched \(status=\? AND dispatched_at<\?\)/);
    expect(plan('SELECT * FROM action_invocations WHERE status = ? AND retry_after_at <= ?', 'pending', 0))
      .toMatch(/idx_action_invocations_status_retry_after \(status=\? AND retry_after_at<\?\)/);
    expect(plan("UPDATE action_invocations SET status = 'failed' WHERE task_state IS NOT NULL AND status IN (?, ?, ?) AND json_extract(task_state, '$.deadline') <= ?", 'pending', 'dispatched', 'running', '2026-01-01'))
      .toMatch(/idx_action_invocations_status_task_deadline \(status=\? AND <expr><\?\)/);
  } finally { db.close(); }
});
