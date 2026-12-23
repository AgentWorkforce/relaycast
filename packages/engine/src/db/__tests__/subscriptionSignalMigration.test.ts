import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { getSqliteDb, runMigrations } from '../../adapters/node/database.js';
import { listSubscriptions } from '../../engine/eventSubscription.js';

it('pauses existing signals on upgrade and prevents legacy activation without changing full rows', async () => {
  const directory = fileURLToPath(new URL('../migrations/', import.meta.url));
  const handle = getSqliteDb(':memory:');
  const db = handle.sqlite;
  try {
    db.exec('CREATE TABLE _engine_migrations(name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)');
    for (const name of readdirSync(directory).filter(name => name.endsWith('.sql') && name < '0098').sort()) {
      db.exec(readFileSync(directory + name, 'utf8'));
      db.prepare('INSERT INTO _engine_migrations VALUES (?,0)').run(name);
    }
    db.exec(`INSERT INTO workspaces(id,name,api_key_hash) VALUES ('ws','fixture','key');
      INSERT INTO event_subscriptions(id,workspace_id,events,url,payload_mode,signal_agent_id,is_active) VALUES
        ('a','ws','["*"]','https://example.com/a','full',NULL,1),
        ('b','ws','["*"]','https://example.com/b','full',NULL,0),
        ('c','ws','["*"]','https://example.com/c','signal','owner',1),
        ('d','ws','["*"]','https://example.com/d','signal',NULL,0);`);
    const legacy = db.prepare('SELECT id FROM event_subscriptions WHERE is_active = 1 ORDER BY id');
    expect(legacy.all()).toEqual([{ id: 'a' }, { id: 'c' }]);
    runMigrations(handle);
    expect(legacy.all()).toEqual([{ id: 'a' }]);
    expect(() => db.exec("UPDATE event_subscriptions SET is_active = 1 WHERE id = 'c'"))
      .toThrow(/event_subscriptions_activation/);
    const rows = await listSubscriptions(handle.db, 'ws');
    expect(rows.sort((a, b) => a.id.localeCompare(b.id))).toMatchObject([
      { id: 'a', payload_mode: 'full', is_active: true },
      { id: 'b', payload_mode: 'full', is_active: false },
      { id: 'c', payload_mode: 'signal', is_active: false, url: 'https://example.com/c' },
      { id: 'd', payload_mode: 'signal', is_active: false },
    ]);
    expect((await listSubscriptions(handle.db, 'ws', 'owner')).map(row => row.id).sort()).toEqual(['a', 'b', 'c']);
  } finally {
    db.close();
  }
});
