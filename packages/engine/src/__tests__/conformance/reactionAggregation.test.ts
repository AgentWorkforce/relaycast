import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { sanitizeTelemetryProperties } from '@relaycast/types';
import { buildHttpPushHeaders } from '../../engine/httpPushDispatch.js';
import { createWorkspace, makeNodeStack, registerAgent } from './harness.js';
import { reactions } from '../../db/tables.js';
import { getMessage } from '../../engine/message.js';
import { getReactions } from '../../engine/reaction.js';
import { generateId } from '../../engine/snowflake.js';
import { toFleetWireJson } from '../../engine/deliveryWire.js';

const reservedKeys = ['__proto__', 'constructor', 'prototype', 'toString', 'hasOwnProperty'];

async function fixture() {
  const stack = makeNodeStack();
  const ws = await createWorkspace(stack.app, 'reaction-aggregation');
  const alice = await registerAgent(stack.app, ws.workspaceKey, 'alice');
  const bob = await registerAgent(stack.app, ws.workspaceKey, 'bob');
  const headers = { authorization: `Bearer ${alice.token}`, 'content-type': 'application/json' };
  const response = await stack.app.request('/v1/channels/general/messages', {
    method: 'POST', headers, body: JSON.stringify({ text: 'reaction fixture' }),
  });
  expect(response.status).toBe(201);
  const { data } = await response.json() as { data: { id: string } };
  return { stack, ws, alice, bob, headers, messageId: data.id };
}

describe('reaction aggregation', () => {
  it('groups stored reserved object keys and preserves JSON responses', async () => {
    const { stack, ws, alice, bob, headers, messageId } = await fixture();
    const baseline = Object.getOwnPropertyDescriptors(Object.prototype);
    const keys = ['👍', ...reservedKeys, ':shipit:'];
    for (const emoji of keys) {
      for (const agentId of [alice.agentId, bob.agentId]) {
        await stack.runtime.deps.db.insert(reactions).values({ id: generateId(), messageId, agentId, emoji });
      }
    }
    const expected = keys.map(emoji => ({ emoji, count: 2, agents: ['alice', 'bob'] }));
    for (const read of [
      () => getReactions(stack.runtime.deps.db, ws.workspaceId, messageId),
      async () => (await getMessage(stack.runtime.deps.db, ws.workspaceId, messageId))?.reactions,
    ]) {
      const groups = await read();
      expect(groups).toHaveLength(keys.length);
      expect(groups).toEqual(expect.arrayContaining(expected.map(group => ({ ...group, agents: expect.arrayContaining(group.agents) }))));
      expect(Object.getOwnPropertyDescriptors(Object.prototype)).toEqual(baseline);
      const app = new Hono();
      app.get('/', c => c.json({ groups }));
      const response = await app.request('/');
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ groups });
    }
    for (const emoji of reservedKeys) {
      const response = await stack.app.request(`/v1/messages/${messageId}/reactions/${encodeURIComponent(emoji)}`, { method: 'DELETE', headers });
      expect(response.status).toBe(204);
    }
    const remaining = await getReactions(stack.runtime.deps.db, ws.workspaceId, messageId);
    for (const emoji of reservedKeys) expect(remaining?.find(group => group.emoji === emoji)?.agents).toEqual(['bob']);
  });

  it('validates added emoji while accepting unicode and custom shortcodes', async () => {
    const { stack, headers, messageId } = await fixture();
    for (const emoji of [...new Set([...reservedKeys, ...Object.getOwnPropertyNames(Object.prototype)]), '', 'x'.repeat(129)]) {
      const response = await stack.app.request(`/v1/messages/${messageId}/reactions`, {
        method: 'POST', headers, body: JSON.stringify({ emoji }),
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ ok: false });
    }
    for (const emoji of ['👍', '👍🏽', '👨‍👩‍👧‍👦', ':shipit:', 'x'.repeat(128)]) {
      const response = await stack.app.request(`/v1/messages/${messageId}/reactions`, {
        method: 'POST', headers, body: JSON.stringify({ emoji }),
      });
      expect(response.status).toBe(201);
    }
  });

  it('preserves reserved object keys in headers and telemetry properties', async () => {
    const input = Object.fromEntries(reservedKeys.map(key => [key, 'kept']));
    const headers = await buildHttpPushHeaders({ auth: { type: 'static_headers', headers: input } }, 'message.created', 'delivery', '{}', new Date().toISOString());
    const properties = sanitizeTelemetryProperties(input);
    for (const key of reservedKeys) {
      expect(Object.hasOwn(headers, key)).toBe(true);
      expect(headers[key]).toBe('kept');
      expect(Object.hasOwn(properties, key)).toBe(true);
      expect(properties[key]).toBe('kept');
    }
  });

  it('preserves reserved object keys in delivery records', () => {
    const input = Object.fromEntries(reservedKeys.map(key => [key, { value: 'kept' }]));
    expect(JSON.stringify(toFleetWireJson(input))).toBe(JSON.stringify(input));
  });
});
