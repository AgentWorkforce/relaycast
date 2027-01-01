import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { getSqliteDb, runMigrations, type SqliteDbHandle } from '../../adapters/node/database.js';
import { backfillMessageMentionFts } from '../../engine/inbox.js';
import { planMigrations } from '../migrationPlan.js';

const directory = fileURLToPath(new URL('../migrations/', import.meta.url));
const files = readdirSync(directory).filter(name => name.endsWith('.sql')).sort();
const replacement = '0050_compact_maintenance_indexes.sql';
const older = ['0048_bounded_maintenance.sql', '0049_redrive_review_hardening.sql'];
const metadata: unknown = JSON.parse(readFileSync(directory + 'supersessions.json', 'utf8'));
const ddl = (name: string) => readFileSync(directory + name, 'utf8');
const handles: SqliteDbHandle[] = [];
afterEach(() => { for (const handle of handles.splice(0)) handle.sqlite.close(); });

/** Build the deployed pre-0048 shape with live and terminal rows, no remote data. */
function fixture(count = 20) {
  const handle = getSqliteDb(':memory:');
  handles.push(handle);
  const db = handle.sqlite;
  db.exec('CREATE TABLE _engine_migrations(name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)');
  for (const name of files.filter(name => name < older[0]!)) {
    db.exec(ddl(name));
    db.prepare('INSERT INTO _engine_migrations VALUES (?,0)').run(name);
  }
  db.exec(`INSERT INTO workspaces(id,name,api_key_hash) VALUES ('workspace11','fixture','key');
    INSERT INTO nodes(id,workspace_id,name,token_hash) VALUES ('node0000011','workspace11','node','node-key');
    INSERT INTO agents(id,workspace_id,name,token_hash) VALUES ('agent0000000000000','workspace11','agent','agent-key');
    INSERT INTO channels(id,workspace_id,name) VALUES ('channel','workspace11','general');`);
  const message = db.prepare("INSERT INTO messages(id,workspace_id,channel_id,agent_id,body) VALUES (?,'workspace11','channel','agent0000000000000','preserve me')");
  const delivery = db.prepare(`INSERT INTO deliveries(id,workspace_id,message_id,agent_id,status,seq,route_node_id,route_node_kind,expires_at)
    VALUES (?,'workspace11',?,'agent0000000000000',?,?,'node0000011','ws',1788000000)`);
  db.transaction(() => {
    for (let n = 1; n <= count; n++) {
      const id = String(n).padStart(19, '0');
      message.run(id);
      delivery.run('d_' + id + '_' + 'agent0000000000000', id, n % 2 ? 'queued' : 'dead_lettered', n);
    }
  })();
  return handle;
}

/** Compare durable rows, excluding the intentionally different journal. */
function snapshot(handle: SqliteDbHandle) {
  const tables = handle.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('_engine_migrations','maintenance_cursors') ORDER BY name").all() as { name: string }[];
  return tables.map(({ name }) => {
    const rows = handle.sqlite.prepare(`SELECT * FROM "${name}"`).all().map(row => {
      // 0056 adds a conservative reconciliation witness and backfills it from
      // the existing last_seen value. Exclude that additive bookkeeping field
      // so this regression continues to compare all pre-existing user data.
      // 0070 adds a nullable liveness-recovery marker without backfilling it.
      if (name === 'workspaces') {
        // 0073 adds the rotation grace slot and the generation fence as
        // additive columns, 0077 drops `plan`, and 0086 adds the nullable
        // `leaders` setting; exclude them so this comparison stays
        // byte-for-byte over every other value.
        const {
          plan: _plan,
          previous_api_key_hash: _previousApiKeyHash,
          previous_api_key_expires_at: _previousApiKeyExpiresAt,
          api_key_generation: _apiKeyGeneration,
          leaders: _leaders,
          ...existing
        } = row as Record<string, unknown>;
        return JSON.stringify(existing);
      }
      if (name === 'agents') {
        const {
          canonical_name: _canonicalName,
          status_updated_at: _statusUpdatedAt,
          status_before_liveness_loss: _livenessStatus,
          node_liveness_revision: _nodeLivenessRevision,
          ...existing
        } = row as Record<string, unknown>;
        return JSON.stringify(existing);
      }
      // 0063 adds only bounded node-rotation recovery metadata. Exclude those
      // nullable fields so this comparison remains byte-for-byte over every
      // pre-existing value while the explicit schema assertions below cover
      // the new columns.
      // 0081 adds the receiver-acceptance and reply confirmation columns,
      // nullable and never backfilled; 0087 adds the nullable, immutable
      // owner approval.
      if (name === 'messages') {
        const {
          reply_to_message_id: _replyToMessageId,
          owner_approval: _ownerApproval,
          reply_required: _replyRequired,
          ...existing
        } = row as Record<string, unknown>;
        return JSON.stringify(existing);
      }
      if (name === 'deliveries') {
        const {
          accepted_at: _acceptedAt,
          replied_at: _repliedAt,
          reply_message_id: _replyMessageId,
          settlement: _settlement,
          explicit_consume: _explicitConsume,
          ...existing
        } = row as Record<string, unknown>;
        return JSON.stringify(existing);
      }
      if (name === 'nodes') {
        const {
          // 0094 appends the nullable device binding.
          device_token_hash: _deviceTokenHash,
          previous_token_hash: _previousTokenHash,
          previous_token_expires_at: _previousTokenExpiresAt,
          rotation_idempotency_key_hash: _rotationIdempotencyKeyHash,
          rotation_request_digest: _rotationRequestDigest,
          liveness_revision: _livenessRevision,
          ...existing
        } = row as Record<string, unknown>;
        return JSON.stringify(existing);
      }
      return JSON.stringify(row);
    }).sort();
    return [name, rows.length, createHash('sha256').update(JSON.stringify(rows)).digest('hex')];
  });
}

/** Preserve every existing table definition, FK, and unique index, not selected names. */
function constraints(handle: SqliteDbHandle) {
  const db = handle.sqlite;
  const tables = db.prepare("SELECT name,sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name != '_engine_migrations' ORDER BY name").all() as { name: string; sql: string }[];
  return tables.map(({ name, sql }) => ({
    name,
    // 0077 drops `plan`; compare every other workspace column definition.
    sql: name === 'workspaces' ? sql.replace(/\s*`plan` text DEFAULT 'free' NOT NULL,/, '') : sql,
    foreignKeys: db.pragma(`foreign_key_list("${name}")`),
    uniqueIndexes: (db.pragma(`index_list("${name}")`) as { name: string; unique: number; origin: string; partial: number }[])
      .filter(index => index.unique === 1)
      .map(index => ({ name: index.name, origin: index.origin, partial: index.partial,
        sql: db.prepare('SELECT sql FROM sqlite_master WHERE type = ? AND name = ?').get('index', index.name),
        columns: db.pragma(`index_xinfo("${index.name}")`),
      })).sort((a, b) => a.name.localeCompare(b.name)),
  }));
}

function expectConstraintsPreserved(before: ReturnType<typeof constraints>, after: ReturnType<typeof constraints>) {
  // 0050 may add these redundant named lookup indexes, but must not alter any
  // original constraint (including a lookup that already existed via 0049).
  expect(after.filter(table => (
    ![
      'maintenance_cursors',
      'a2a_egress',
      'a2a_egress_context',
      'a2a_inbound',
      'agent_device_tokens',
      'messaging_policies',
      'messaging_policy_people',
      'messaging_policy_guest_grants',
      'messaging_policy_agents',
      'messaging_reply_grants',
      'credential_upgrades',
      'direct_dm_idempotency',
      'webhook_deliveries',
      'sender_challenges',
      'sender_enrollment_operations',
      'sender_incarnations',
      'dm_thread_reads',
      'mobile_push_devices',
      'trigger_buffers',
      'trigger_buffer_events',
      'owner_inbox_alert_scopes',
      'owner_inbox_alert_credentials',
      'owner_inbox_alerts',
      'owner_inbox_alert_deliveries',
    ].includes(table.name) && !table.name.startsWith('messages_mention_fts')
  ) || before.some(original => original.name === table.name))
    .map(table => {
      const original = before.find(candidate => candidate.name === table.name);
      // 0055 adds optional event identity columns and their index after the
      // compact-maintenance path. Keep this regression guard focused on the
      // pre-existing constraints while still checking that none was dropped.
      if (table.name === 'session_events' && original) {
        return {
          ...table,
          sql: original.sql,
          uniqueIndexes: table.uniqueIndexes.filter(index =>
            original.uniqueIndexes.some(previous => previous.name === index.name)),
        };
      }
      // 0060 adds only these two columns. Remove their exact additive DDL
      // before comparison; changes to any original definition still fail.
      if (table.name === 'actions') {
        table = { ...table, sql: table.sql.replace(", execution_mode TEXT NOT NULL DEFAULT 'short'", '') };
      }
      if (table.name === 'action_invocations') {
        table = {
          ...table,
          sql: table.sql
            .replace(', task_state TEXT', '')
            .replace(', node_liveness_revision INTEGER NOT NULL DEFAULT 0', '')
            .replace(', spawn_placement_token TEXT', '')
            .replace(', spawn_dispatch_generation INTEGER NOT NULL DEFAULT 0', '')
            .replace(', requester_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL', '')
            .replace(', requester_name TEXT', ''),
          // 0085 appends the requester FK; SQLite numbers FKs newest-first,
          // so drop it and restore the original ids of every older FK.
          foreignKeys: (table.foreignKeys as { id: number; from: string }[])
            .filter(fk => fk.from !== 'requester_agent_id')
            .map(fk => (table.foreignKeys as { from: string }[]).some(other => other.from === 'requester_agent_id')
              ? { ...fk, id: fk.id - 1 }
              : fk),
        };
      }
      if (table.name === 'event_subscriptions') {
        table = {
          ...table,
          sql: table.sql
            .replace(", signature_scheme TEXT NOT NULL DEFAULT 'legacy'", '')
            .replace(", payload_mode TEXT NOT NULL DEFAULT 'full'", '')
            .replace(', signal_agent_id TEXT', ''),
        };
      }
      if (table.name === 'pending_events') {
        table = { ...table, sql: table.sql.replace(', webhook_initialized INTEGER NOT NULL DEFAULT 0', '') };
      }
      if (table.name === 'agents' && original) {
        return {
          ...table,
          sql: original.sql,
          uniqueIndexes: table.uniqueIndexes.filter(index =>
            index.name !== 'agents_workspace_canonical_name_unique'
            || original.uniqueIndexes.some(previous => previous.name === index.name)),
        };
      }
      // 0073 appends the rotation grace slot and the generation fence; 0086
      // appends the nullable leaders setting.
      // Remove only their exact additive DDL so every pre-existing workspace
      // constraint stays under comparison.
      if (table.name === 'workspaces') {
        table = {
          ...table,
          sql: table.sql
            .replace(', previous_api_key_hash TEXT', '')
            .replace(', previous_api_key_expires_at INTEGER', '')
            .replace(', api_key_generation INTEGER NOT NULL DEFAULT 0', '')
            .replace(', leaders text', ''),
        };
      }
      // 0063 appends four nullable recovery fields. Remove only their exact
      // additive DDL so changes to every pre-existing node constraint remain
      // visible to this preservation assertion.
      // 0078 appends the DM unread cursor. Remove only that additive column.
      if (table.name === 'dm_participants') {
        table = { ...table, sql: table.sql.replace(', last_read_id TEXT', '') };
      }
      // 0081 appends nullable confirmation columns and 0087 the owner
      // approval. Remove only that additive DDL.
      if (table.name === 'messages') {
        table = {
          ...table,
          sql: table.sql.replace(', reply_to_message_id TEXT', '').replace(', owner_approval TEXT', '').replace(', reply_required INTEGER CHECK (reply_required IS NULL OR reply_required IN (0, 1))', ''),
        };
      }
      if (table.name === 'deliveries') {
        table = {
          ...table,
          sql: table.sql
            .replace(', accepted_at INTEGER', '')
            .replace(', replied_at INTEGER', '')
            .replace(', reply_message_id TEXT', '')
            .replace(', settlement text', '')
            .replace(', explicit_consume text', ''),
        };
      }
      if (table.name === 'nodes') {
        table = {
          ...table,
          sql: table.sql
            .replace(', previous_token_hash TEXT DEFAULT NULL', '')
            .replace(', previous_token_expires_at INTEGER DEFAULT NULL', '')
            .replace(', rotation_idempotency_key_hash TEXT DEFAULT NULL', '')
            .replace(', rotation_request_digest TEXT DEFAULT NULL', '')
            .replace(', liveness_revision INTEGER NOT NULL DEFAULT 0', '')
            .replace(', device_token_hash TEXT', ''),
        };
      }
      // 0101 appends the nullable coalesce setting.
      if (table.name === 'triggers') {
        table = { ...table, sql: table.sql.replace(', coalesce TEXT', '') };
      }
      if (table.name === 'node_providers') {
        table = {
          ...table,
          sql: table.sql.replace(', liveness_revision INTEGER NOT NULL DEFAULT 0', ''),
        };
      }
      return {
        ...table,
        uniqueIndexes: table.uniqueIndexes.filter(index =>
          !['idx_deliveries_id_lookup', 'idx_read_receipts_retention'].includes(index.name)
            || original?.uniqueIndexes.some(previous => previous.name === index.name),
        ),
      };
    })).toEqual(before);
}

describe('compact maintenance migration path', () => {
  it('boots an empty database without applying superseded SQL', () => {
    const handle = getSqliteDb(':memory:');
    handles.push(handle);
    expect(runMigrations(handle).applied).toEqual(files.filter(name => !older.includes(name)));
    expect(runMigrations(handle).applied).toEqual([]);
    expect(handle.sqlite.pragma('foreign_key_check')).toEqual([]);
  });

  it.each([[], [older[0]!], [older[1]!], older].map(already => ({ already })))('preserves every row and converges from $already', async ({ already }) => {
    const handle = fixture();
    for (const name of already) {
      handle.sqlite.exec(ddl(name));
      handle.sqlite.prepare('INSERT INTO _engine_migrations VALUES (?,0)').run(name);
    }
    const cursorRows = already.includes(older[0]!) ? [{ id: 'fixture', cursor: 'preserve-existing-progress' }] : [];
    if (cursorRows.length) handle.sqlite.prepare('INSERT INTO maintenance_cursors VALUES (?,?)').run(cursorRows[0]!.id, cursorRows[0]!.cursor);
    const before = snapshot(handle);
    const beforeConstraints = constraints(handle);
    expect(runMigrations(handle).applied).toEqual(files.filter(name => name >= replacement));
    expect(handle.sqlite.pragma('table_info(deliveries)')).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'settlement', type: 'TEXT', notnull: 0, dflt_value: null }),
      expect.objectContaining({ name: 'explicit_consume', type: 'TEXT', notnull: 0, dflt_value: null }),
    ]));
    expect(handle.sqlite.prepare('SELECT COUNT(*) AS count FROM deliveries WHERE settlement IS NOT NULL OR explicit_consume IS NOT NULL')
      .get()).toEqual({ count: 0 });
    const after = snapshot(handle);
    expect(handle.sqlite.prepare('SELECT COUNT(*) AS n FROM messages WHERE reply_required IS NOT NULL').get()).toEqual({ n: 0 });
    expect(handle.sqlite.prepare("SELECT type, \"notnull\" AS required, dflt_value FROM pragma_table_info('messages') WHERE name = 'reply_required'").get()).toEqual({ type: 'INTEGER', required: 0, dflt_value: null });
    expect(handle.sqlite.prepare('SELECT status_before_liveness_loss FROM agents').all())
      .toEqual([{ status_before_liveness_loss: null }]);
    // Remote-DM, direct-idempotency, credential-upgrade and agent-device-token migrations add empty tables; every
    // pre-existing row and table must remain. messages_mention_fts is a new
    // index over those same message bodies, so its shadow tables are not
    // pre-existing rows.
    expect(after.filter(([name]) => ![
      'a2a_egress',
      'a2a_egress_context',
      'a2a_inbound',
      'agent_device_tokens',
      'messaging_policies',
      'messaging_policy_people',
      'messaging_policy_guest_grants',
      'messaging_policy_agents',
      'messaging_reply_grants',
      'credential_upgrades',
      'direct_dm_idempotency',
      'webhook_deliveries',
      'sender_challenges',
      'sender_enrollment_operations',
      'sender_incarnations',
      'dm_thread_reads',
      'mobile_push_devices',
      'trigger_buffers',
      'trigger_buffer_events',
      'owner_inbox_alert_scopes',
      'owner_inbox_alert_credentials',
      'owner_inbox_alerts',
      'owner_inbox_alert_deliveries',
    ].includes(String(name)) && !String(name).startsWith('messages_mention_fts'))).toEqual(before);
    // An edit of a not-yet-indexed historical row must not corrupt the FTS
    // index, and replaying the same cursor page must not throw or duplicate.
    handle.sqlite.prepare('UPDATE messages SET body = body WHERE rowid = (SELECT MIN(rowid) FROM messages)').run();
    expect(handle.sqlite.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
    expect(await backfillMessageMentionFts(handle.db)).toBeGreaterThan(0);
    const maxRowid = handle.sqlite.prepare('SELECT MAX(rowid) AS rowid FROM messages').get() as { rowid: number };
    handle.sqlite.prepare("UPDATE maintenance_cursors SET cursor = ? WHERE id = 'mention-fts-backfill'").run(`0/${maxRowid.rowid}`);
    expect(await backfillMessageMentionFts(handle.db)).toBeGreaterThan(0);
    expect(handle.sqlite.prepare('SELECT count(*) AS n FROM messages_mention_fts_docsize').get()).toEqual({ n: 20 });
    expect(handle.sqlite.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
    const mentionRows = handle.sqlite.prepare(
      'SELECT workspace_id, body FROM messages_mention_fts ORDER BY rowid',
    ).all() as Array<{ workspace_id: string; body: string }>;
    expect(mentionRows).toHaveLength(20);
    expect(mentionRows.every((row) => row.workspace_id === 'workspace11' && row.body === 'preserve me')).toBe(true);
    expect(after.find(([name]) => name === 'a2a_egress')).toEqual([
      'a2a_egress', 0, createHash('sha256').update('[]').digest('hex'),
    ]);
    expect(after.find(([name]) => name === 'a2a_egress_context')).toEqual([
      'a2a_egress_context', 0, createHash('sha256').update('[]').digest('hex'),
    ]);
    expect(after.find(([name]) => name === 'a2a_inbound')).toEqual([
      'a2a_inbound', 0, createHash('sha256').update('[]').digest('hex'),
    ]);
    expect(after.find(([name]) => name === 'direct_dm_idempotency')).toEqual([
      'direct_dm_idempotency', 0, createHash('sha256').update('[]').digest('hex'),
    ]);
    expect(after.find(([name]) => name === 'webhook_deliveries')).toEqual([
      'webhook_deliveries', 0, createHash('sha256').update('[]').digest('hex'),
    ]);
    for (const name of ['sender_challenges', 'sender_enrollment_operations', 'sender_incarnations']) {
      expect(after.find(([table]) => table === name)).toEqual([
        name, 0, createHash('sha256').update('[]').digest('hex'),
      ]);
      expect(handle.sqlite.pragma(`foreign_key_list(${name})`)).toContainEqual(
        expect.objectContaining({ table: 'workspaces', from: 'workspace_id', to: 'id', on_delete: 'CASCADE' }),
      );
    }
    expect(handle.sqlite.pragma('foreign_key_list(webhook_deliveries)')).toEqual(expect.arrayContaining([
      expect.objectContaining({ table: 'pending_events', from: 'event_id', on_delete: 'CASCADE' }),
      expect.objectContaining({ table: 'event_subscriptions', from: 'subscription_id', on_delete: 'CASCADE' }),
    ]));
    expect(handle.sqlite.pragma('table_info(webhook_deliveries)')).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'id', notnull: 1, pk: 1 }),
      expect.objectContaining({ name: 'event_id', notnull: 1 }),
      expect.objectContaining({ name: 'subscription_id', notnull: 1 }),
    ]));
    expect(handle.sqlite.pragma('index_list(webhook_deliveries)')).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'webhook_deliveries_event_subscription_unique', unique: 1 }),
      expect.objectContaining({ name: 'idx_webhook_deliveries_due', unique: 0 }),
      expect.objectContaining({ name: 'idx_webhook_deliveries_subscription', unique: 0 }),
    ]));
    expect(handle.sqlite.pragma('foreign_key_list(a2a_inbound)')).toEqual(expect.arrayContaining([
      expect.objectContaining({ table: 'workspaces', from: 'workspace_id', to: 'id', on_delete: 'CASCADE' }),
      expect.objectContaining({ table: 'messages', from: 'message_id', on_delete: 'SET NULL' }),
    ]));
    expect(handle.sqlite.pragma('foreign_key_list(a2a_egress_context)')).toContainEqual(
      expect.objectContaining({ table: 'a2a_egress', from: 'id', on_delete: 'CASCADE' }),
    );
    expect(handle.sqlite.pragma('foreign_key_list(a2a_egress)')).toContainEqual(
      expect.objectContaining({ table: 'workspaces', from: 'workspace_id', to: 'id', on_delete: 'CASCADE' }),
    );
    expect(handle.sqlite.pragma('foreign_key_list(direct_dm_idempotency)')).toContainEqual(
      expect.objectContaining({ table: 'workspaces', from: 'workspace_id', to: 'id', on_delete: 'CASCADE' }),
    );
    expect(handle.sqlite.pragma('table_info(direct_dm_idempotency)')).toContainEqual(
      expect.objectContaining({ name: 'id', notnull: 1, pk: 1 }),
    );
    expect(handle.sqlite.pragma('index_list(direct_dm_idempotency)')).toEqual(expect.arrayContaining([
      expect.objectContaining({ unique: 1, origin: 'pk' }),
      expect.objectContaining({ name: 'idx_direct_dm_idempotency_workspace_created' }),
      expect.objectContaining({ name: 'idx_direct_dm_idempotency_retention' }),
    ]));
    expect(handle.sqlite.pragma('table_info(nodes)')).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'previous_token_hash', notnull: 0 }),
      expect.objectContaining({ name: 'previous_token_expires_at', notnull: 0 }),
      expect.objectContaining({ name: 'rotation_idempotency_key_hash', notnull: 0 }),
      expect.objectContaining({ name: 'rotation_request_digest', notnull: 0 }),
    ]));
    expect(handle.sqlite.pragma('index_list(nodes)')).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'idx_nodes_workspace_previous_token', unique: 0 }),
    ]));
    const recoveryLookup = JSON.stringify(handle.sqlite.prepare(
      'EXPLAIN QUERY PLAN SELECT id FROM nodes WHERE workspace_id = ? AND previous_token_hash = ?',
    ).all('workspace11', 'node-key'));
    expect(recoveryLookup).toContain('idx_nodes_workspace_previous_token');
    expect(recoveryLookup).not.toContain('SCAN nodes');
    expectConstraintsPreserved(beforeConstraints, constraints(handle));
    expect(handle.sqlite.prepare("SELECT * FROM maintenance_cursors WHERE id != 'mention-fts-backfill' ORDER BY id").all()).toEqual(cursorRows);
    expect(handle.sqlite.prepare("SELECT cursor FROM maintenance_cursors WHERE id = 'mention-fts-backfill'").get()).toEqual({ cursor: 'complete' });
    expect(handle.sqlite.pragma('foreign_key_check')).toEqual([]);
    const retained = handle.sqlite.prepare("SELECT name FROM _engine_migrations WHERE name IN (?,?) ORDER BY name").all(...older);
    expect(retained).toEqual([...already].sort().map(name => ({ name })));
    expect(runMigrations(handle).applied).toEqual([]);
    const indexes = handle.sqlite.pragma('index_list(deliveries)') as { name: string; unique: number }[];
    expect(indexes.find(index => index.name === 'deliveries_message_agent_unique')?.unique).toBe(1);
    expect(indexes.find(index => index.name === 'deliveries_agent_seq_unique')?.unique).toBe(1);
    expect(indexes.find(index => index.name === 'idx_deliveries_id_lookup')?.unique).toBe(1);
    expect(indexes.some(index => index.name === 'idx_deliveries_initial_due')).toBe(false);
    const lookup = JSON.stringify(handle.sqlite.prepare('EXPLAIN QUERY PLAN SELECT id FROM deliveries WHERE message_id = ?').all('0000000000000000001'));
    expect(lookup).toContain('deliveries_message_agent_unique');
    expect(lookup).not.toContain('SCAN deliveries');
  });

  it('constraint regression guard rejects a dropped unique index and changed foreign key', () => {
    const handle = fixture();
    const before = constraints(handle);
    handle.sqlite.exec('DROP INDEX deliveries_message_agent_unique');
    expect(() => expectConstraintsPreserved(before, constraints(handle))).toThrow();
    const changedForeignKey = structuredClone(before);
    changedForeignKey.find(table => table.name === 'deliveries')!.foreignKeys = [];
    expect(() => expectConstraintsPreserved(before, changedForeignKey)).toThrow();
  });

  it.each([0, 0.5, 1])('capacity model populates retry indexes for fraction %s and reports odd row counts accurately', retryFraction => {
    const script = fileURLToPath(new URL('../../../../../scripts/measure-compact-migrations.mjs', import.meta.url));
    const result = JSON.parse(execFileSync(process.execPath, [script, '1001', '1', String(retryFraction)], { encoding: 'utf8' }));
    const expectedRetries = Math.floor(1001 * retryFraction);
    expect(result.scenario.eventRows).toBe(500);
    expect(result.scenario.retryRows).toBe(expectedRetries);
    expect(result.scenario.initialRows).toBe(1001 - expectedRetries);
    expect(Object.values(result.retryIndexRows)).toEqual([expectedRetries, expectedRetries]);
  });

  it('gives the identical schema through legacy and compact paths', () => {
    const legacy = fixture();
    const compact = fixture();
    for (const name of [...older, replacement]) legacy.sqlite.exec(ddl(name));
    compact.sqlite.exec(ddl(replacement));
    const schema = (handle: SqliteDbHandle) => handle.sqlite.prepare("SELECT name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all();
    expect(schema(compact)).toEqual(schema(legacy));
  });

  it('reduces peak allocation without deleting data or relying on VACUUM', () => {
    const legacy = fixture(10_000);
    const compact = fixture(10_000);
    const before = snapshot(compact);
    const size = (handle: SqliteDbHandle) => Number(handle.sqlite.pragma('page_count', { simple: true })) * Number(handle.sqlite.pragma('page_size', { simple: true }));
    const baseline = size(compact);
    for (const name of older) legacy.sqlite.exec(ddl(name));
    const legacyGrowth = size(legacy) - baseline;
    let peak = baseline;
    compact.sqlite.exec('BEGIN');
    for (const statement of ddl(replacement).replace(/^--.*$/gm, '').split(';').filter(part => part.trim())) {
      compact.sqlite.exec(statement);
      peak = Math.max(peak, size(compact));
    }
    compact.sqlite.exec('COMMIT');
    expect(legacyGrowth).toBeGreaterThan(0);
    expect(peak - baseline).toBeLessThan(legacyGrowth * 0.6);
    expect(snapshot(compact)).toEqual(before);
  }, 30_000);

  it('fails closed when the replacement is missing or metadata points backwards', () => {
    expect(() => planMigrations(files.filter(name => name !== replacement), new Set(), metadata)).toThrow('Invalid migration supersession');
    expect(() => planMigrations(files, new Set(), { [replacement]: older[0] })).toThrow();
    expect(() => planMigrations(files, new Set(), {})).toThrow();
    expect(() => planMigrations(files, new Set(), { '../unsafe.sql': replacement })).toThrow();
  });
});
