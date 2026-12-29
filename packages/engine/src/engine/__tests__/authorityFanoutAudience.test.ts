import { afterEach, describe, expect, it } from 'vitest';
import { getSqliteDb, runMigrations, type SqliteDbHandle } from '../../adapters/node/database.js';
import {
  agents,
  channelMembers,
  channels,
  dmConversations,
  dmParticipants,
  nodes,
  workspaces,
} from '../../db/tables.js';
import { configureNodeLiveness, type NodeLivenessSnapshot } from '../../ports/nodeLiveness.js';
import { authorityFanoutAudienceQuery, prepareAuthorityFanout } from '../deliveryWrites.js';

const WS = 'ws_fanout';
const OTHER_WS = 'ws_other';
const NODE = 'node_fanout';
const CHANNEL = 'ch_fanout';
const DM_CHANNEL = 'ch_dm';
const CONVERSATION = 'dmc_fanout';
/** Agents in the workspace that are in neither audience. */
const BYSTANDERS = 400;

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
    { id: WS, name: 'fanout', apiKeyHash: 'hash_ws' },
    { id: OTHER_WS, name: 'other', apiKeyHash: 'hash_other' },
  ]);
  await db.insert(nodes).values([
    { id: NODE, workspaceId: WS, name: 'n', tokenHash: 'hash_node', kind: 'ws', role: 'broker', deliveryAdapter: 'ws.node.v1', status: 'online' },
    { id: 'node_other', workspaceId: OTHER_WS, name: 'n', tokenHash: 'hash_node_other', kind: 'ws', role: 'broker', deliveryAdapter: 'ws.node.v1', status: 'online' },
  ]);
  const hosted = (id: string, workspaceId = WS, nodeId = NODE) => ({
    id, workspaceId, name: id, tokenHash: `hash_${id}`, locationType: 'via_node' as const, locationNodeId: nodeId, providerName: 'default',
  });
  await db.insert(agents).values([
    hosted('ag_member_1'),
    hosted('ag_member_2'),
    { ...hosted('ag_released'), status: 'released' },
    { id: 'ag_direct', workspaceId: WS, name: 'ag_direct', tokenHash: 'hash_ag_direct' },
    hosted('ag_dm_1'),
    hosted('ag_dm_2'),
    hosted('ag_foreign', OTHER_WS, 'node_other'),
  ]);
  for (let start = 0; start < BYSTANDERS; start += 50) {
    await db.insert(agents).values(Array.from({ length: 50 }, (_, index) => hosted(`ag_bystander_${start + index}`)));
  }
  await db.insert(channels).values([
    { id: CHANNEL, workspaceId: WS, name: 'general' },
    { id: DM_CHANNEL, workspaceId: WS, name: 'dm-backing' },
  ]);
  await db.insert(channelMembers).values(
    ['ag_member_1', 'ag_member_2', 'ag_released', 'ag_direct', 'ag_foreign'].map(agentId => ({ channelId: CHANNEL, agentId })),
  );
  await db.insert(dmConversations).values({ id: CONVERSATION, workspaceId: WS, channelId: DM_CHANNEL, dmType: 'group' });
  await db.insert(dmParticipants).values(
    ['ag_dm_1', 'ag_dm_2', 'ag_direct'].map(agentId => ({ conversationId: CONVERSATION, agentId })),
  );
  return handle;
}

const online = (): NodeLivenessSnapshot => ({
  status: 'online',
  providers: [{ name: 'default', last_received_at: Date.now() - 1_000, expires_at: Date.now() + 60_000, live: true, handlers_live: true }],
});

describe('authority fanout audience', () => {
  it('leases only the node-hosted, unreleased members of the workspace', async () => {
    const { db } = await seed();
    configureNodeLiveness(db, { inspect: async () => online() });

    const channel = await prepareAuthorityFanout(db, WS, { channelId: CHANNEL });
    expect(channel.map(lease => lease.agentId).sort()).toEqual(['ag_member_1', 'ag_member_2']);
    expect(channel.every(lease => lease.nodeId === NODE && lease.providerName === 'default' && lease.evidence === 'live')).toBe(true);

    const conversation = await prepareAuthorityFanout(db, WS, { conversationId: CONVERSATION });
    expect(conversation.map(lease => lease.agentId).sort()).toEqual(['ag_dm_1', 'ag_dm_2']);

    expect(await prepareAuthorityFanout(db, WS, { channelId: 'ch_missing' })).toEqual([]);
    // Membership alone never crosses the workspace boundary.
    expect(await prepareAuthorityFanout(db, OTHER_WS, { channelId: CHANNEL })).toMatchObject([{ agentId: 'ag_foreign' }]);
  });

  it('returns no leases without a liveness authority', async () => {
    const { db } = await seed();
    expect(await prepareAuthorityFanout(db, WS, { channelId: CHANNEL })).toEqual([]);
  });

  it('reads the audience by membership, not by walking the workspace', async () => {
    const handle = await seed();
    const audiences = [
      { audience: { channelId: CHANNEL }, membership: /SEARCH channel_members USING .*\(channel_id=\?\)/ },
      { audience: { conversationId: CONVERSATION }, membership: /SEARCH dm_participants USING .*\(conversation_id=\?\)/ },
    ];
    for (const { audience, membership } of audiences) {
      const { sql, params } = authorityFanoutAudienceQuery(handle.db, WS, audience).toSQL();
      const plan = handle.sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>;
      const details = plan.map(step => step.detail).join(' | ');
      expect(details).not.toMatch(/\bSCAN\b/);
      // Each member is one keyed read; the membership list is not correlated.
      expect(details).toMatch(/SEARCH agents USING INDEX \S+ \(workspace_id=\? AND id=\?\)/);
      expect(details).toMatch(membership);
      expect(details).not.toMatch(/CORRELATED/);
      expect(details).not.toMatch(/\bEXISTS\b/);
    }
  });
});
