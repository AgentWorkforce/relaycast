import { expect, it } from 'vitest';
import { makeNodeStack, createWorkspace, registerAgent } from './conformance/harness.js';

// SQLite trigger injection is intentionally outside vitest.conformance-pg's include.
it('rolls back message, intent, delivery and durable claim together on a SQLite delivery write failure', async () => {
  const stack = makeNodeStack();
  try {
    const ws = await createWorkspace(stack.app, 'intent-sqlite-rollback');
    const alice = await registerAgent(stack.app, ws.workspaceKey, 'alice');
    await registerAgent(stack.app, ws.workspaceKey, 'bob');
    const dm = async (token: string, value: unknown, key: string) => {
      const response = await stack.app.request('/v1/dm', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'Idempotency-Key': key }, body: JSON.stringify(value) });
      return { response, json: await response.json() };
    };

    stack.runtime.handle.sqlite.exec("CREATE TRIGGER fixture_reject_delivery BEFORE INSERT ON deliveries BEGIN SELECT RAISE(ABORT, 'fixture delivery refused'); END;");
    const failed = await dm(alice.token, { to: 'bob', text: 'atomic', reply_required: true }, 'atomic-key');
    expect(failed.response.status).toBe(500);
    for (const table of ['messages', 'deliveries', 'direct_dm_idempotency']) {
      expect(stack.runtime.handle.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
    }
    stack.runtime.handle.sqlite.exec('DROP TRIGGER fixture_reject_delivery');
    const retried = await dm(alice.token, { to: 'bob', text: 'atomic', reply_required: true }, 'atomic-key');
    expect(retried.response.status).toBe(201);
    expect(stack.runtime.handle.sqlite.prepare('SELECT reply_required FROM messages').get()).toEqual({ reply_required: 1 });

  } finally { await stack.close(); }
});
