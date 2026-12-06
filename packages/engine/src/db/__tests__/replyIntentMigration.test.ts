import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { getSqliteDb, runMigrations } from '../../adapters/node/database.js';
import { planMigrations } from '../migrationPlan.js';

const directory = fileURLToPath(new URL('../migrations/', import.meta.url));
const intentMigration = '0092_message_reply_intent.sql';
const settlementMigration = '0091_delivery_settlement.sql';
const currentPlan = planMigrations(readdirSync(directory).filter(name => name.endsWith('.sql')), new Set(), JSON.parse(readFileSync(directory + 'supersessions.json', 'utf8')));
const afterSettlement = currentPlan.slice(currentPlan.indexOf(settlementMigration) + 1);
const evidence = JSON.stringify({ message_id: 'legacy', evidence_id: 'native-fixture', kind: 'native_accepted', adapter: 'codex', session_id: 'session', turn_id: 'turn', source_at: null, source_authority: null, observed_at: '2026-11-30T06:15:00Z', recorded_at: '2026-11-30T06:15:01Z' });
const consumed = JSON.stringify({ message_id: 'legacy', evidence_id: 'consume-fixture', kind: 'explicit_consume', adapter: 'codex', session_id: 'session', turn_id: 'turn', consume_turn_id: 'later-turn', source_at: null, source_authority: null, observed_at: '2026-11-30T06:16:00Z', recorded_at: '2026-11-30T06:16:01Z' });

it.each(['fresh', 'settlement-only upgrade'])('preserves settlement storage and reply intent on %s and physical reopen', (mode) => {
  expect(afterSettlement[0]).toBe(intentMigration);
  expect(afterSettlement).toContain('0093_op_sender_incarnation.sql');
  const dir = mkdtempSync(join(tmpdir(), 'reply-intent-migration-'));
  const path = join(dir, 'engine.sqlite');
  let handle = getSqliteDb(path);
  try {
    const seed = () => {
      handle.sqlite.exec(`
        INSERT INTO workspaces(id,name,api_key_hash) VALUES ('workspace','fixture','fixture-workspace-hash');
        INSERT INTO agents(id,workspace_id,name,canonical_name,token_hash) VALUES ('sender','workspace','sender','sender','fixture-sender-hash'),('recipient','workspace','recipient','recipient','fixture-recipient-hash');
        INSERT INTO channels(id,workspace_id,name) VALUES ('channel','workspace','general');
        INSERT INTO messages(id,workspace_id,channel_id,agent_id,body) VALUES ('legacy','workspace','channel','sender','');
      `);
      handle.sqlite.prepare("INSERT INTO deliveries(id,workspace_id,message_id,agent_id,status,seq,settlement,explicit_consume) VALUES ('delivery','workspace','legacy','recipient','acked',1,?,?)").run(evidence, consumed);
    };
    if (mode === 'settlement-only upgrade') {
      const files = readdirSync(directory).filter(name => name.endsWith('.sql') && name <= settlementMigration);
      const planned = planMigrations(files, new Set(), JSON.parse(readFileSync(directory + 'supersessions.json', 'utf8')));
      handle.sqlite.exec('CREATE TABLE _engine_migrations(name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)');
      for (const name of planned) {
        handle.sqlite.transaction(() => {
          handle.sqlite.exec(readFileSync(directory + name, 'utf8'));
          handle.sqlite.prepare('INSERT INTO _engine_migrations VALUES (?,0)').run(name);
        })();
      }
      expect(planned.at(-1)).toBe(settlementMigration);
      expect(handle.sqlite.pragma('table_info(messages)')).not.toEqual(expect.arrayContaining([expect.objectContaining({ name: 'reply_required' })]));
      seed();
      expect(runMigrations(handle).applied).toEqual(afterSettlement);
    } else {
      expect(runMigrations(handle).applied).toEqual(currentPlan);
      seed();
    }
    expect(handle.sqlite.prepare('SELECT reply_required FROM messages WHERE id=?').get('legacy')).toEqual({ reply_required: null });
    handle.sqlite.prepare("INSERT INTO messages(id,workspace_id,channel_id,agent_id,body,reply_required) VALUES (?,'workspace','channel','sender','',?)").run('required', 1);
    handle.sqlite.prepare("INSERT INTO messages(id,workspace_id,channel_id,agent_id,body,reply_required) VALUES (?,'workspace','channel','sender','',?)").run('not-required', 0);
    expect(() => handle.sqlite.prepare('UPDATE messages SET reply_required=0 WHERE id=?').run('required')).toThrow(/reply_required is immutable/);
    expect(() => handle.sqlite.prepare('UPDATE messages SET reply_required=1 WHERE id=?').run('legacy')).toThrow(/reply_required is immutable/);
    handle.sqlite.prepare("UPDATE messages SET body=' ' WHERE id='legacy'").run();
    expect(handle.sqlite.prepare('SELECT status,acked_at,settlement,explicit_consume FROM deliveries').get()).toEqual({ status: 'acked', acked_at: null, settlement: evidence, explicit_consume: consumed });
    handle.sqlite.close();
    handle = getSqliteDb(path);
    expect(runMigrations(handle).applied).toEqual([]);
    expect(handle.sqlite.prepare('SELECT id,reply_required FROM messages ORDER BY id').all()).toEqual([
      { id: 'legacy', reply_required: null }, { id: 'not-required', reply_required: 0 }, { id: 'required', reply_required: 1 },
    ]);
    expect(handle.sqlite.prepare('SELECT settlement,explicit_consume FROM deliveries').get()).toEqual({ settlement: evidence, explicit_consume: consumed });
    expect(handle.sqlite.pragma('foreign_key_check')).toEqual([]);
  } finally {
    handle.sqlite.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
