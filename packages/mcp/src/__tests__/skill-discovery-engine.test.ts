import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { expect, it, vi } from 'vitest';
import { createWorkspace, makeNodeStack, registerAgent } from '../../../engine/src/__tests__/conformance/harness.js';
import { bindSchema } from '../../../engine/src/db/tables.js';
import { createRelayMcpServer } from '../server.js';

it('an agent can find a teammate by a published skill and DM the returned name', async () => {
  bindSchema('sqlite');
  const stack = makeNodeStack();
  const { workspaceKey } = await createWorkspace(stack.app, 'skill-discovery');
  const worker = await registerAgent(stack.app, workspaceKey, 'worker');
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(
    (input, init) => stack.app.request(new Request(input, init)),
  );
  const baseUrl = 'https://relay.example';
  const publisher = createRelayMcpServer({ baseUrl, apiKey: workspaceKey });
  const caller = createRelayMcpServer({ baseUrl, agentToken: worker.token });
  const admin = new Client({ name: 'admin', version: '1.0.0' });
  const client = new Client({ name: 'worker', version: '1.0.0' });
  const [adminTransport, publisherTransport] = InMemoryTransport.createLinkedPair();
  const [clientTransport, callerTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([
      admin.connect(adminTransport), publisher.connect(publisherTransport),
      client.connect(clientTransport), caller.connect(callerTransport),
    ]);
    const registered = await admin.callTool({
      name: 'agent.register',
      arguments: { name: 'ops', skills: [{ name: 'Deploy Review' }] },
    });
    expect(registered.isError, JSON.stringify(registered.content)).toBeFalsy();

    const result = await client.callTool({ name: 'agent.list', arguments: { skill: 'deploy-review' } });
    expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
    const { agents } = result.structuredContent as { agents: { name: string }[] };
    expect(agents).toMatchObject([{ name: 'ops', matchedSkill: { id: 'deploy-review', name: 'Deploy Review' } }]);

    const text = 'Can you review the staging rollout?';
    const sent = await client.callTool({ name: 'message.dm.send', arguments: { to: agents[0].name, text } });
    expect(sent.isError, JSON.stringify(sent.content)).toBeFalsy();
    const history = await admin.callTool({
      name: 'message.dm.history',
      arguments: { conversation_id: sent.structuredContent?.conversationId },
    });
    expect(history.isError, JSON.stringify(history.content)).toBeFalsy();
    expect(history.structuredContent?.messages).toContainEqual(expect.objectContaining({ text }));
  } finally {
    await Promise.all([client.close(), admin.close(), publisher.close(), caller.close()]);
    fetch.mockRestore();
    await stack.close();
  }
});
