import { afterEach, describe, expect, it } from 'vitest';
import { getSqliteDb, runMigrations, type SqliteDbHandle } from '../../adapters/node/database.js';
import { agents, channels, deliveries, messages, readReceipts, workspaces } from '../../db/tables.js';
import { getMessageDeliveries, messageDeliveriesQuery } from '../delivery.js';

const WS = 'ws_status';
const OTHER_WS = 'ws_other';
const CHANNEL = 'ch_status';
/** Other messages retained in the workspace, one delivery each. */
const HISTORY = 300;

const handles: SqliteDbHandle[] = [];
afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close();
});

async function seed() {
  const handle = getSqliteDb(':memory:');
  runMigrations(handle);
  handles.push(handle);
  const { db } = handle;
  await db.insert(workspaces).values([
    { id: WS, name: 'status', apiKeyHash: 'hash_ws' },
    { id: OTHER_WS, name: 'other', apiKeyHash: 'hash_other' },
  ]);
  const agent = (id: string, workspaceId = WS) => ({ id, workspaceId, name: id, tokenHash: `hash_${id}` });
  await db.insert(agents).values([agent('ag_sender'), agent('ag_one'), agent('ag_two'), agent('ag_foreign', OTHER_WS)]);
  await db.insert(channels).values([
    { id: CHANNEL, workspaceId: WS, name: 'general' },
    { id: 'ch_other', workspaceId: OTHER_WS, name: 'general' },
  ]);
  const message = (id: string) => ({ id, workspaceId: WS, channelId: CHANNEL, agentId: 'ag_sender', body: id });
  await db.insert(messages).values([message('100'), message('101')]);
  await db.insert(deliveries).values([
    { id: 'del_one', workspaceId: WS, messageId: '100', agentId: 'ag_one', seq: 1, createdAt: new Date(1_000) },
    { id: 'del_two', workspaceId: WS, messageId: '100', agentId: 'ag_two', seq: 1, createdAt: new Date(2_000) },
    { id: 'del_next', workspaceId: WS, messageId: '101', agentId: 'ag_one', seq: 2, createdAt: new Date(3_000) },
  ]);
  await db.insert(readReceipts).values({ messageId: '100', agentId: 'ag_two', readAt: new Date(5_000) });
  for (let start = 0; start < HISTORY; start += 50) {
    const ids = Array.from({ length: 50 }, (_, index) => String(1_000 + start + index));
    await db.insert(messages).values(ids.map(message));
    await db.insert(deliveries).values(ids.map((id, index) => ({
      id: `del_history_${id}`, workspaceId: WS, messageId: id, agentId: 'ag_two', seq: 10 + start + index,
    })));
  }
  return handle;
}

describe('message delivery status read', () => {
  it('returns one message\'s rows in creation order with read receipts', async () => {
    const { db } = await seed();
    const view = await getMessageDeliveries(db, WS, '100');
    expect(view).toMatchObject({ message_id: '100', sender_agent_id: 'ag_sender' });
    expect(view!.deliveries.map(row => [row.id, row.agent_name, row.read_at === null])).toEqual([
      ['del_one', 'ag_one', true],
      ['del_two', 'ag_two', false],
    ]);
  });

  it('never crosses the workspace boundary', async () => {
    const { db } = await seed();
    expect(await getMessageDeliveries(db, OTHER_WS, '100')).toBeNull();
    // The tenancy term still filters when it is not used to pick the index.
    expect(await messageDeliveriesQuery(db, OTHER_WS, '100')).toEqual([]);
  });

  it('finds the rows by message, not by walking the workspace\'s deliveries', async () => {
    const handle = await seed();
    const { sql, params } = messageDeliveriesQuery(handle.db, WS, '100').toSQL();
    const plan = handle.sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>;
    const details = plan.map(step => step.detail).join(' | ');
    expect(details).toMatch(/SEARCH deliveries USING INDEX \S+ \(message_id=\?\)/);
    expect(details).not.toMatch(/deliveries USING [^|]*\(workspace_id=\?/);
    expect(details).not.toMatch(/\bSCAN\b/);
  });
});
