import { drizzle } from 'drizzle-orm/better-sqlite3';
import { describe, expect, it } from 'vitest';
import { getSqliteDb, runMigrations } from '../../adapters/node/database.js';
import { brandSqliteEngineDb } from '../../adapters/sqlite-handle.js';
import { fetchAttachmentsBatch } from '../attachments.js';
import { prepareAuthorityFanout } from '../deliveryWrites.js';
import { configureNodeLiveness } from '../nodeLiveness.js';

// Check the SQL the engine actually emits on a migrated database without ANALYZE.
function fixture() {
  const handle = getSqliteDb(':memory:');
  runMigrations(handle);
  const { sqlite } = handle;
  const plans: string[][] = [];
  const db = brandSqliteEngineDb(drizzle(sqlite, {
    logger: {
      logQuery(sql, params) {
        const rows = sqlite.prepare('EXPLAIN QUERY PLAN ' + sql).all(...params) as { detail: string }[];
        plans.push(rows.map(row => row.detail));
      },
    },
  }));
  return { db, plans, sqlite };
}

describe('SQLite lookups without planner statistics', () => {
  it('looks up channel and group DM members before probing agents and nodes by id', async ({ onTestFinished }) => {
    const { db, plans, sqlite } = fixture();
    onTestFinished(() => { sqlite.close(); });
    configureNodeLiveness(db, { inspect: async () => ({ status: 'unknown', providers: [] }) });
    await prepareAuthorityFanout(db, 'ws', { channelId: 'channel' });
    await prepareAuthorityFanout(db, 'ws', { conversationId: 'dm' });

    expect(plans).toHaveLength(2);
    expect(plans[0][0]).toMatch(/^SEARCH channel_members USING .*\(channel_id=\?\)/);
    expect(plans[1][0]).toMatch(/^SEARCH dm_participants USING .*\(conversation_id=\?\)/);
    for (const plan of plans) {
      expect(plan[1]).toMatch(/^SEARCH agents USING .*\bid=\?/);
      expect(plan[2]).toMatch(/^SEARCH nodes USING .*\bid=\?/);
    }
  });

  it('seeks attachments by message id even for page-sized lists', async ({ onTestFinished }) => {
    const { db, plans, sqlite } = fixture();
    onTestFinished(() => { sqlite.close(); });
    await fetchAttachmentsBatch(db, 'ws', Array.from({ length: 46 }, (_, i) => 'm' + i));

    expect(plans[0][0]).toMatch(/^SEARCH message_attachments USING .*\(message_id=\?\)/);
    expect(plans[0][1]).toMatch(/^SEARCH files USING .*\bid=\?/);
  });
});
