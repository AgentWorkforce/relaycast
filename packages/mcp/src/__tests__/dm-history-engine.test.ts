import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { eq } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { createWorkspace, makeNodeStack, registerAgent } from '../../../engine/src/__tests__/conformance/harness.js';
import { bindSchema, dmConversations, messages } from '../../../engine/src/db/tables.js';
import { createRelayMcpServer } from '../server.js';

it('message.dm.history pages mixed-width snowflakes with before and after through the Engine', async () => {
  bindSchema('sqlite');
  const stack = makeNodeStack();
  const workspace = await createWorkspace(stack.app, 'dm-history');
  const alice = await registerAgent(stack.app, workspace.workspaceKey, 'alice');
  const bob = await registerAgent(stack.app, workspace.workspaceKey, 'bob');
  const sent = await stack.app.request('/v1/dm', {
    method: 'POST',
    headers: { authorization: `Bearer ${alice.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ to: 'bob', text: 'Opener' }),
  });
  expect(sent.status).toBe(201);
  const opener = (await sent.json()).data as { id: string; conversation_id: string };
  const [conversation] = await stack.runtime.deps.db
    .select({ channelId: dmConversations.channelId })
    .from(dmConversations)
    .where(eq(dmConversations.id, opener.conversation_id));

  const narrow = ['980000000000000001', '980000000000000002', '980000000000000003'];
  const wide = ['1000000000000000001', '1000000000000000002', '1000000000000000003'];
  await stack.runtime.deps.db.delete(messages).where(eq(messages.id, opener.id));
  await stack.runtime.deps.db.insert(messages).values(
    narrow.flatMap((id, i) => [wide[i], id]).map((id, i) => ({
      id,
      workspaceId: workspace.workspaceId,
      channelId: conversation.channelId,
      agentId: i % 2 === 0 ? alice.agentId : bob.agentId,
      body: `Message ${id}`,
      createdAt: new Date(Date.UTC(2025, 9, 1, 0, 0, i)),
    })),
  );

  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(
    (input, init) => stack.app.request(new Request(input, init)),
  );
  const server = createRelayMcpServer({
    baseUrl: 'https://relay.example',
    agentToken: alice.token,
  });
  const client = new Client({ name: 'dm-history-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

    async function readPage(cursors: { before?: string; after?: string }) {
      const result = await client.callTool({
        name: 'message.dm.history',
        arguments: { conversation_id: opener.conversation_id, limit: 2, ...cursors },
      });
      expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
      const page = result.structuredContent as { messages: { id: string }[]; next_before: string | null };
      return { ids: page.messages.map(({ id }) => id), before: page.next_before };
    }

    const first = await readPage({});
    expect(first).toEqual({ ids: [wide[2], wide[1]], before: wide[1] });
    const second = await readPage({ before: first.before! });
    expect(second).toEqual({ ids: [wide[0], narrow[2]], before: narrow[2] });
    expect(await readPage({ before: second.before! }))
      .toEqual({ ids: [narrow[1], narrow[0]], before: null });

    const after = narrow[0];
    const newerFirst = await readPage({ after });
    expect(newerFirst).toEqual(first);
    const newerSecond = await readPage({ after, before: newerFirst.before! });
    expect(newerSecond).toEqual(second);
    expect(await readPage({ after, before: newerSecond.before! }))
      .toEqual({ ids: [narrow[1]], before: null });
    expect(await readPage({ after: wide[2] })).toEqual({ ids: [], before: null });
  } finally {
    await client.close();
    await server.close();
    fetch.mockRestore();
  }
});
