import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { triggers, webhooks } from '../../db/tables.js';
import { createTrigger } from '../../engine/trigger.js';
import {
  createWorkspace,
  FakeSocket,
  makeNodeStack,
  type TestStack,
} from './harness.js';

describe('inbound webhook message triggers', () => {
  let stack: TestStack;

  beforeEach(() => { stack = makeNodeStack({ ttlMs: 60_000 }); });
  afterEach(() => stack.close());

  async function enrollNode(workspaceKey: string, nodeId: string, name: string) {
    const response = await stack.app.request('/v1/nodes', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${workspaceKey}`,
      },
      body: JSON.stringify({
        node_id: nodeId,
        name,
        role: 'broker',
        capabilities: [],
        max_agents: 4,
        tags: ['test'],
        version: 'v0',
      }),
    });
    expect(response.status).toBe(201);
  }

  async function setup(actionName: string) {
    const workspace = await createWorkspace(stack.app, `inbound-trigger-${actionName}`);
    const nodeId = `node_${actionName}`;
    await enrollNode(workspace.workspaceKey, nodeId, 'local-surface');

    const socket = new FakeSocket();
    const handle = stack.runtime.realtime.attachNodeSocket(workspace.workspaceId, nodeId, socket);
    await handle.handleMessage(JSON.stringify({
      v: 1,
      id: `register-${actionName}`,
      type: 'node.register',
      name: 'local-surface',
      node_id: nodeId,
      provider: { name: 'local', instance_id: `local-${actionName}` },
      capabilities: [{ name: actionName, kind: 'action' }],
      max_agents: 4,
      tags: ['test'],
      version: 'v1',
      resume_cursor: null,
    }));

    const trigger = await createTrigger(stack.runtime.handle.db, workspace.workspaceId, {
      channel: 'general',
      action_name: actionName,
    });
    const createResponse = await stack.app.request('/v1/webhooks', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${workspace.workspaceKey}`,
      },
      body: JSON.stringify({ channel: 'general', name: 'provider-events' }),
    });
    expect(createResponse.status).toBe(201);
    const created = await createResponse.json() as {
      data: { webhook_id: string; token: string };
    };

    const [webhook] = await stack.runtime.handle.db
      .select({ createdBy: webhooks.createdBy, channelId: webhooks.channelId })
      .from(webhooks)
      .where(eq(webhooks.id, created.data.webhook_id));
    expect(webhook?.createdBy).toBeTruthy();

    return { socket, trigger, created: created.data, webhook: webhook! };
  }

  async function waitForAction(socket: FakeSocket, actionName: string) {
    await stack.settle();
    return socket.ofType('action.invoke').find((event) => event.action === actionName);
  }

  it('fires a fleet trigger with the message created by the webhook route', async () => {
    const actionName = 'run-event';
    const { socket, trigger, created, webhook } = await setup(actionName);
    const metadata = { provider: 'github', delivery_id: 'delivery-1' };

    const response = await stack.app.request(`/v1/hooks/${created.webhook_id}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${created.token}`,
      },
      body: JSON.stringify({
        text: 'pull request opened',
        source: 'github',
        author: 'GitHub',
        payload: metadata,
      }),
    });
    expect(response.status).toBe(201);
    const body = await response.json() as {
      data: {
        message_id: string;
        channel: string;
        text: string;
        author: string;
        created_at: string;
        metadata: Record<string, unknown>;
      };
    };
    expect(body.data).not.toHaveProperty('agent_id');

    const action = await waitForAction(socket, actionName);
    expect(action).toBeDefined();
    expect(socket.ofType('action.invoke').filter((event) => event.action === actionName)).toHaveLength(1);
    expect(action?.action).toBe(actionName);
    const message = {
      id: body.data.message_id,
      channel_id: webhook.channelId,
      channel_name: body.data.channel,
      agent_id: webhook.createdBy,
      agent_name: body.data.author,
      text: body.data.text,
      mentions: [],
      metadata,
      created_at: body.data.created_at,
    };
    // An idle trigger fires at once with a batch of one; `message` keeps its shape.
    expect(action?.input).toEqual({
      trigger_id: trigger.id,
      message,
      messages: [message],
      batch: {
        key: `${webhook.channelId}:|agent:${webhook.createdBy}`,
        count: 1,
        first_message_id: message.id,
        last_message_id: message.id,
        first_at: message.created_at,
        last_at: message.created_at,
        overflow_count: 0,
      },
    });
  });

  it('delivers a burst of webhook posts in full: the first at once, the rest as one batch', async () => {
    const actionName = 'run-burst';
    const { socket, trigger, created } = await setup(actionName);
    await stack.runtime.handle.db
      .update(triggers)
      .set({ coalesce: { min_interval_ms: 1_000 } })
      .where(eq(triggers.id, trigger.id));

    const posted: string[] = [];
    for (const text of ['one', 'two', 'three', 'four', 'five']) {
      const response = await stack.app.request(`/v1/hooks/${created.webhook_id}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${created.token}` },
        body: JSON.stringify({ text, source: 'github' }),
      });
      expect(response.status).toBe(201);
      posted.push(((await response.json()) as { data: { message_id: string } }).data.message_id);
      await stack.settle();
    }

    const batches = () => socket
      .ofType('action.invoke')
      .filter((event) => event.action === actionName)
      .map((event) => (event.input as { messages: { id: string }[] }).messages.map((message) => message.id));
    // The idle trigger fired on the first post. The runtime's own timer
    // delivers the rest when the interval ends: every message exactly once and
    // in order. On a slow machine the interval can end before the last post,
    // which splits the rest over two batches, so only the total is asserted.
    expect(batches()[0]).toEqual([posted[0]]);
    await vi.waitFor(() => expect(batches().flat()).toEqual(posted), { timeout: 6_000, interval: 50 });
    expect(batches().length).toBeLessThan(posted.length);
  });

  it('does not re-fire a trigger for an action-generated webhook message', async () => {
    const actionName = 'run-guarded-event';
    const { socket, trigger, created } = await setup(actionName);

    const response = await stack.app.request(`/v1/hooks/${created.webhook_id}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${created.token}`,
      },
      body: JSON.stringify({
        text: 'generated by an action',
        payload: { action_generated: true },
      }),
    });
    expect(response.status).toBe(201);
    await stack.settle();

    expect(socket.ofType('action.invoke')).toHaveLength(0);
    const [storedTrigger] = await stack.runtime.handle.db
      .select({ lastTriggeredAt: triggers.lastTriggeredAt })
      .from(triggers)
      .where(eq(triggers.id, trigger.id));
    expect(storedTrigger?.lastTriggeredAt).toBeNull();
  });
});
