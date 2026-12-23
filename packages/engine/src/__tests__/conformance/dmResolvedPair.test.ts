import { eq, sql } from 'drizzle-orm';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dmParticipants } from '../../db/tables.js';
import * as sqlx from '../../db/sqlx.js';
import { sendDm } from '../../engine/dm.js';
import { requireTransactionCapability } from '../../ports/database.js';
import { conformancePgDb } from './pgMode.js';
import { createWorkspace, makeNodeStack, registerAgent, type TestStack } from './harness.js';

describe.skipIf(!conformancePgDb())('PostgreSQL existing DM metadata', () => {
  let stack: TestStack;
  beforeEach(() => { stack = makeNodeStack(); });
  afterEach(async () => { await stack.close(); });

  async function fixture() {
    const ws = await createWorkspace(stack.app, 'dm-pairs');
    const alice = await registerAgent(stack.app, ws.workspaceKey, 'alice');
    const bob = await registerAgent(stack.app, ws.workspaceKey, 'bob');
    const send = (token = alice.token, to = 'bob') => stack.app.request('/v1/dm', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ to, text: 'hello' }),
    });
    expect((await send()).status).toBe(201);
    await stack.settle();
    return { db: stack.runtime.deps.db, send, alice, bob, ws };
  }

  it('probes the reservation only once on an autocommit miss', async () => {
    const query = vi.spyOn(pg.Client.prototype, 'query');
    try {
      await fixture();
      const queryText = (q: string | pg.QueryConfig) => typeof q === 'string' ? q : q.text;
      const probes = query.mock.calls
        .map(([q]) => queryText(q))
        .filter(text => /from\s+"?dm_conversation_reservations"?/i.test(text));
      expect(probes).toHaveLength(1);
    } finally {
      query.mockRestore();
    }
  });

  it('still locks the reservation on a repeat send inside an explicit transaction', async () => {
    const { db, alice, ws } = await fixture();
    await requireTransactionCapability(db).withTransaction(async (tx) => {
      const sent = await sendDm(tx, ws.workspaceId, alice.agentId, { to: 'bob', text: 'again' });
      // A second connection cannot lock the row until this transaction ends.
      const lock = () => sqlx.all(db, sql`
        SELECT conversation_id FROM dm_conversation_reservations
        WHERE conversation_id = ${sent.conversation_id} FOR UPDATE NOWAIT
      `);
      await expect(lock()).rejects.toMatchObject({ cause: { code: '55P03' } });
    });
  });

  it('preserves the exact reservation on repeat and reverse sends and repairs a stale participant', async () => {
    const { db, send, bob, ws } = await fixture();
    const read = () => sqlx.all(db, sql`
      SELECT r.xmin::text AS version, r.conversation_id, p.left_at
      FROM dm_conversation_reservations r
      JOIN dm_participants p ON p.conversation_id = r.conversation_id
      WHERE r.workspace_id = ${ws.workspaceId} AND p.agent_id = ${bob.agentId}
    `);
    const old = await read();
    expect(old).toHaveLength(1);
    expect((await send()).status).toBe(201);
    expect((await send(bob.token, 'alice')).status).toBe(201);
    expect(await read()).toEqual(old);
    await db.update(dmParticipants)
      .set({ leftAt: new Date() }).where(eq(dmParticipants.agentId, bob.agentId));
    expect(await read()).not.toEqual(old);
    expect((await send()).status).toBe(201);
    expect(await read()).toMatchObject([{ left_at: null }]);
  });

  it('refuses an existing conversation when the reservation belongs to another tuple', async () => {
    const { db, send, ws } = await fixture();
    await sqlx.all(db, sql`UPDATE dm_conversation_reservations
      SET participant_two_id = participant_one_id WHERE workspace_id = ${ws.workspaceId} RETURNING conversation_id`);
    const result = await send();
    expect(result.status).toBe(409);
    expect(await result.json()).toMatchObject({ ok: false, error: { code: 'dm_conversation_id_collision' } });
  });

  it('rejects a pair already reserved under a legacy ID', async () => {
    const { db, send, ws } = await fixture();
    await sqlx.all(db, sql`UPDATE dm_conversation_reservations
      SET conversation_id = 'legacy-pair' WHERE workspace_id = ${ws.workspaceId} RETURNING conversation_id`);
    const result = await send();
    expect(result.status).toBe(409);
    expect(await result.json()).toMatchObject({ ok: false, error: { code: 'dm_conversation_id_collision' } });
  });
});
