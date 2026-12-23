import { afterEach, describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { createEngine } from '../../engine.js';
import { createNodeRuntime, type NodeRuntime } from '../../adapters/node/index.js';
import { createWorkspace, registerAgent } from '../../__tests__/conformance/harness.js';
import { deliveries, dmConversations, messages as messageRows, pendingEvents } from '../../db/tables.js';
import type { KeyValueStore } from '../../ports/kv.js';
import {
  boundRelayfileRecord,
  DEFAULT_RELAYFILE_RECORD_METADATA_MAX_BYTES,
  deriveRelayfileInboundSecret,
  formatRelayfileEventMessage,
  verifyRelayfileSignature,
} from '../relayfileInbound.js';

interface Stack {
  app: ReturnType<typeof createEngine>;
  runtime: NodeRuntime;
}

const stacks: Stack[] = [];
const INTERNAL_SECRET = 'relayfile-inbound-internal-secret-0123456789';

/** Create an isolated SQLite engine and register its cleanup for the current test. */
function makeStack(opts: { kv?: KeyValueStore; depthCap?: number; recordMaxBytes?: unknown } = {}): Stack {
  const runtime = createNodeRuntime({
    dbPath: ':memory:',
    baseUrl: 'http://localhost:0',
    migrate: true,
    config: {
      environment: 'test',
      ...(opts.depthCap ? { mailbox: { depthCap: opts.depthCap } } : {}),
      relayfileInboundSecret: 'relaycast-master',
      internalSecret: INTERNAL_SECRET,
      ...('recordMaxBytes' in opts ? { relayfileRecordMetadataMaxBytes: opts.recordMaxBytes as number } : {}),
    },
    presence: { sweepIntervalMs: 0 },
    eventQueue: { pollIntervalMs: 0 },
  });
  if (opts.kv) runtime.deps.kv = opts.kv;
  runtime.webhookQueue.stop();
  const stack = { app: createEngine(runtime.deps), runtime };
  stacks.push(stack);
  return stack;
}

afterEach(() => {
  for (const stack of stacks.splice(0)) stack.runtime.close();
});

/** Sign the exact serialized event bytes with the target secret and supplied timestamp. */
function signedHeaders(secret: string, body: string, timestamp = String(Math.floor(Date.now() / 1000))) {
  return {
    'content-type': 'application/json',
    'X-Relay-Timestamp': timestamp,
    'X-Relay-Signature': createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex'),
    'X-Relay-Event-Id': 'evt_1',
  };
}

/** UTF-8 bytes of a record's JSON, the measure the metadata cap uses. */
function recordBytes(record: unknown): number {
  return Buffer.byteLength(JSON.stringify(record), 'utf8');
}

/** Provision a Linear target on #general and return a poster for signed record events. */
async function recordTarget(stack: Stack, name: string) {
  const ws = await createWorkspace(stack.app, name);
  const targetRes = await stack.app.request('/v1/integrations/relayfile/inbound-target', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${ws.workspaceKey}` },
    body: JSON.stringify({ channel: 'general', provider: 'linear', path_glob: '/linear/issues/**' }),
  });
  expect(targetRes.status).toBe(201);
  const target = (await targetRes.json() as { data: { url: string; secret: string } }).data;
  const post = (eventId: string, record: unknown) => {
    const body = JSON.stringify({
      eventId, type: 'file.updated', provider: 'linear', origin: 'provider_sync',
      path: `/linear/issues/${eventId}.json`, revision: `rev_${eventId}`, contentHash: `hash_${eventId}`,
      snapshot: { contentType: 'application/json', content: JSON.stringify(record) },
    });
    return stack.app.request(target.url, {
      method: 'POST', body, headers: { ...signedHeaders(target.secret, body), 'X-Relay-Event-Id': eventId },
    });
  };
  /** Post an event and return the metadata stored on its message row. */
  const storedMetadata = async (eventId: string, record: unknown) => {
    const response = await post(eventId, record);
    expect(response.status).toBe(201);
    const { data } = await response.json() as { data: { message_id: string } };
    const [row] = await stack.runtime.deps.db.select({ metadata: messageRows.metadata }).from(messageRows).where(eq(messageRows.id, data.message_id));
    return row.metadata as Record<string, unknown>;
  };
  return { ws, post, storedMetadata };
}

class FailingKeyValueStore implements KeyValueStore {
  async get(): Promise<string | null> {
    throw new Error('kv unavailable');
  }

  async put(): Promise<void> {
    throw new Error('kv unavailable');
  }

  async delete(): Promise<void> {
    throw new Error('kv unavailable');
  }
}

describe('relayfile inbound bridge', () => {
  it('preserves existing signed target labels while canonicalizing only for matching', async () => {
    const glob = '/linear//issues/./*__uuid.json/';
    expect(await deriveRelayfileInboundSecret('master', {
      workspaceId: 'ws', channelId: 'channel', provider: 'linear', pathGlob: glob,
    })).toBe(createHmac('sha256', 'master')
      .update(`relayfile-inbound:v1:ws:channel:linear:${glob}`).digest('hex'));
  });

  it('uses unambiguous field boundaries for semantic target secrets', async () => {
    const common = { provider: 'github', pathGlob: '/github/repos/o/r/pulls/1/**', githubPrIdentityAuthorized: true };
    const first = await deriveRelayfileInboundSecret('master', { ...common, workspaceId: 'ws:channel', channelId: 'id' });
    const second = await deriveRelayfileInboundSecret('master', { ...common, workspaceId: 'ws', channelId: 'channel:id' });
    expect(first).not.toBe(second);
    const quoted = await deriveRelayfileInboundSecret('master', { ...common, workspaceId: 'ws","channel', channelId: 'id' });
    expect(quoted).not.toBe(first);
  });

  it('delivers titled PR and related events to the subscribed channel without crossing identities', async () => {
    const stack = makeStack();
    const ws = await createWorkspace(stack.app, 'github-pr-matching');
    const agent = await registerAgent(stack.app, ws.workspaceKey, 'github-reader');
    await stack.app.request('/v1/channels/general/join', { method: 'POST', headers: { authorization: `Bearer ${agent.token}` } });
    const targetResponse = await stack.app.request('/v1/integrations/relayfile/inbound-target', {
      method: 'POST', headers: { authorization: `Bearer ${ws.workspaceKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ channel: 'general', provider: 'github', path_glob: '/github/repos/AgentWorkforce/relay/pulls/1815/**' }),
    });
    expect(targetResponse.status).toBe(201);
    const { data: target } = await targetResponse.json();
    const targetUrl = new URL(target.url);
    expect(targetUrl.searchParams.get('github_pr_identity')).toBe('1');
    const legacyUrl = new URL(target.url);
    legacyUrl.searchParams.delete('github_pr_identity');
    const legacySecret = await deriveRelayfileInboundSecret('relaycast-master', {
      workspaceId: target.workspace_id, channelId: target.channel_id, provider: 'github',
      pathGlob: '/github/repos/AgentWorkforce/relay/pulls/1815/**',
    });
    const protectedBody = JSON.stringify({ eventId: 'evt_protected', type: 'file.updated', provider: 'github', origin: 'provider_sync',
      path: '/github/repos/AgentWorkforce/relay/issues/1815__title/comments/1/meta.json',
      resourceRef: '/github/repos/AgentWorkforce__relay/pulls/by-id/1815.json', githubPrIdentityAuthorized: true });
    // Legacy targets remain literal even if the signed body claims authorization.
    const legacyResponse = await stack.app.request(legacyUrl.toString(), { method: 'POST', body: protectedBody, headers: signedHeaders(legacySecret, protectedBody) });
    expect(await legacyResponse.json()).toMatchObject({ data: { skipped: 'path_mismatch' } });
    // Adding the opt-in to a legacy callback or omitting it from a new callback
    // cannot reuse either target's signature.
    expect((await stack.app.request(target.url, { method: 'POST', body: protectedBody, headers: signedHeaders(legacySecret, protectedBody) })).status).toBe(401);
    expect((await stack.app.request(legacyUrl.toString(), { method: 'POST', body: protectedBody, headers: signedHeaders(target.secret, protectedBody) })).status).toBe(401);
    const collisionSecret = await deriveRelayfileInboundSecret('relaycast-master', {
      workspaceId: target.workspace_id, channelId: target.channel_id, provider: 'github',
      pathGlob: '/github/repos/AgentWorkforce/relay/pulls/1815/**:github-pr-identity-v1',
    });
    expect(collisionSecret).not.toBe(target.secret);
    expect((await stack.app.request(target.url, { method: 'POST', body: protectedBody, headers: signedHeaders(collisionSecret, protectedBody) })).status).toBe(401);
    for (const [index, provider] of ['GitHub', undefined].entries()) {
      const eventId = `evt_provider_${index}`;
      const body = JSON.stringify({ ...JSON.parse(protectedBody), provider, eventId });
      expect((await stack.app.request(target.url, { method: 'POST', body, headers: { ...signedHeaders(target.secret, body), 'X-Relay-Event-Id': eventId } })).status).toBe(201);
    }
    const prefix = '/github/repos/AgentWorkforce/relay';
    const ref = '/github/repos/AgentWorkforce__relay/pulls/by-id/1815.json';
    const matrix = [
      [`${prefix}/pulls/1815__original/meta.json`, undefined, 'pull_request.opened', true],
      [`${prefix}/pulls/1815__renamed/meta.json`, undefined, 'pull_request.edited', true],
      [`${prefix}/issues/1815__title/comments/5747223870/meta.json`, ref, 'issue_comment.created', true],
      [`${prefix}/reviews/5259274136.json`, ref, 'pull_request_review.submitted', true],
      [`${prefix}/comments/4055945245.json`, ref, 'pull_request_review_comment.created', true],
      [`${prefix}/pulls/1815/meta.json`, undefined, 'pull_request.edited', true],
      [`${prefix}-other/reviews/1.json`, ref, 'pull_request_review.submitted', false],
      ['/github/repos/Other/relay/reviews/1.json', ref, 'pull_request_review.submitted', false],
      [`${prefix}/pulls/18150__title/meta.json`, undefined, 'pull_request.edited', false],
      [`${prefix}/reviews/1.json`, ref.replace('1815', '1816'), 'pull_request_review.submitted', false],
      [`${prefix}/reviews/1.json`, ref.replace('AgentWorkforce__relay', 'Other__relay'), 'pull_request_review.submitted', false],
      [`${prefix}/issues/1815__title/comments/1/meta.json`, undefined, 'issue_comment.created', false],
      [`${prefix}/issues/1815__title/comments/1/meta.json`, ref.replace('/pulls/', '/issues/'), 'issue_comment.created', false],
    ] as const;
    const deliveredIds: string[] = [];
    for (const [index, [path, resourceRef, providerEventType, expected]] of matrix.entries()) {
      const eventId = `evt_github_${index}`;
      const body = JSON.stringify({ eventId, type: 'file.updated', provider: 'github', origin: 'provider_sync', path, resourceRef, providerEventType, revision: eventId });
      /** Send the same signed event again to verify delivery and replay deduplication. */
      const emit = () => stack.app.request(target.url, { method: 'POST', body, headers: { ...signedHeaders(target.secret, body), 'X-Relay-Event-Id': eventId } });
      const response = await emit();
      if (expected) {
        expect(response.status).toBe(201);
        const { data } = await response.json();
        deliveredIds.push(data.message_id);
        expect(await (await emit()).json()).toMatchObject({ data: { replayed: true, message_id: data.message_id } });
      } else {
        expect(await response.json()).toMatchObject({ data: { skipped: 'path_mismatch' } });
      }
    }
    const inbox = await stack.app.request('/v1/deliveries', { headers: { authorization: `Bearer ${agent.token}` } });
    const { data: queued } = await inbox.json();
    expect(queued.filter((delivery: { message_id: string }) => deliveredIds.includes(delivery.message_id))).toHaveLength(6);
  });

  it.each([
    {
      label: 'Linear UUID', provider: 'linear', glob: '/linear/issues/*__11111111-2222-4333-8444-555555555555.json',
      path: '/linear/issues/AR-705__11111111-2222-4333-8444-555555555555.json',
      wrongPath: '/linear/issues/AR-705__11111111-2222-4333-8444-555555555556.json',
      eventType: 'issue.create',
    },
    {
      label: 'Jira comments', provider: 'jira', glob: '/jira/issues/*/comments/*.json',
      path: '/jira/issues/KAN-1/comments/9.json',
      wrongPath: '/jira/issues/KAN-1/comments/nested/9.json',
      eventType: 'comment.created',
    },
    {
      label: 'root-level', provider: 'linear', glob: '/*', path: '/issue.json',
      wrongPath: '/nested/issue.json', eventType: 'issue.create',
    },
    {
      label: 'Jira literal-star path', provider: 'jira', glob: '/jira/issues/*/comments/*.json',
      path: '/jira/issues/KAN-1/comments/*note.json',
      wrongPath: '/jira/issues/KAN-1/comments/nested/*note.json', eventType: 'comment.created',
    },
  ])('delivers $label segment-glob events once while retaining authenticated target controls', async ({ provider, glob, path, wrongPath, eventType }) => {
    const stack = makeStack();
    const ws = await createWorkspace(stack.app, `segment-glob-${provider}`);
    const agent = await registerAgent(stack.app, ws.workspaceKey, 'glob-reader');
    await stack.app.request('/v1/channels/general/join', {
      method: 'POST', headers: { authorization: `Bearer ${agent.token}` },
    });
    const targetRes = await stack.app.request('/v1/integrations/relayfile/inbound-target', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ws.workspaceKey}` },
      body: JSON.stringify({ channel: 'general', provider, path_glob: glob }),
    });
    expect(targetRes.status).toBe(201);
    const { data: target } = await targetRes.json();
    expect(target.secret).toBe(await deriveRelayfileInboundSecret('relaycast-master', {
      workspaceId: ws.workspaceId, channelId: target.channel_id, provider, pathGlob: glob,
    }));
    const event = { eventId: `evt_glob_${provider}`, type: 'file.updated', provider,
      providerEventType: eventType, origin: 'provider_sync', path, revision: 'rev_1' };
    const emit = (patch: Record<string, unknown> = {}, secret = target.secret, url = target.url) => {
      const payload = JSON.stringify({ ...event, ...patch });
      return stack.app.request(url, { method: 'POST', body: payload,
        headers: { ...signedHeaders(secret, payload), 'X-Relay-Event-Id': event.eventId } });
    };
    expect((await emit({}, 'wrong-secret')).status).toBe(401);
    const broadened = new URL(target.url);
    broadened.searchParams.set('path_glob', '/**');
    expect((await emit({}, target.secret, broadened.toString())).status).toBe(401);
    for (const [patch, skipped] of [
      [{ provider: 'github' }, 'provider_mismatch'],
      [{ path: wrongPath }, 'path_mismatch'],
      [{ path: `/${provider}/projects/unrelated.json` }, 'path_mismatch'],
    ] as const) {
      expect(await (await emit(patch)).json()).toMatchObject({ data: { skipped } });
    }
    const response = await emit();
    expect(response.status).toBe(201);
    const { data: accepted } = await response.json();
    expect(accepted.replayed).toBe(false);
    expect(await (await emit({ origin: 'agent_write' })).json()).toMatchObject({ data: { skipped: 'agent_write' } });
    expect(await (await emit()).json()).toMatchObject({
      data: { replayed: true, message_id: accepted.message_id },
    });
    expect(await (await emit({ revision: 'different-event' })).json()).toMatchObject({
      data: { skipped: 'event_id_reused' },
    });
    const list = await stack.app.request('/v1/channels/general/messages', {
      headers: { authorization: `Bearer ${ws.workspaceKey}` },
    });
    const { data: messages } = await list.json();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ id: accepted.message_id,
      metadata: { provider_event_type: eventType, path, relayfile: { path, eventId: event.eventId } } });
    const inbox = await stack.app.request('/v1/deliveries', {
      headers: { authorization: `Bearer ${agent.token}` },
    });
    expect((await inbox.json()).data).toMatchObject([{ message_id: accepted.message_id }]);
  });

  it('returns retryable overflow and accepts the same unique event after capacity recovers', async () => {
    const stack = makeStack({ depthCap: 1 });
    const ws = await createWorkspace(stack.app, 'inbound-backpressure');
    const busy = await registerAgent(stack.app, ws.workspaceKey, 'busy');
    const post = (path: string, token: string, body?: unknown) => stack.app.request(path, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    await post('/v1/channels/general/join', busy.token);
    const targetRes = await post('/v1/integrations/relayfile/inbound-target', ws.workspaceKey,
      { channel: 'general', provider: 'github', path_glob: '/github/repos/o/r/issues/**' });
    expect(targetRes.status).toBe(201);
    const { data: target } = await targetRes.json();
    const emit = (id: string) => {
      const path = '/github/repos/o/r/issues/12.json';
      const body = JSON.stringify({ eventId: id, type: 'file.updated', path, provider: 'github', revision: id,
        snapshot: { path, contentType: 'application/json', encoding: 'utf-8', content: JSON.stringify({ title: id, body: id, number: 12 }) } });
      return stack.app.request(target.url, { method: 'POST', body,
        headers: { ...signedHeaders(target.secret, body), 'X-Relay-Event-Id': id } });
    };
    expect((await emit('first')).status).toBe(201);
    const rejected = await emit('second');
    expect(rejected.status).toBe(503);
    expect(rejected.headers.get('Retry-After')).toBe('30');
    expect(await rejected.json()).toMatchObject({ error: { code: 'mailbox_full' } });
    const inbox = await stack.app.request('/v1/deliveries', { headers: { authorization: `Bearer ${busy.token}` } });
    const { data: queued } = await inbox.json();
    expect(queued).toHaveLength(1);
    await post(`/v1/deliveries/${queued[0].id}/ack`, busy.token);
    const retried = await emit('second');
    expect(retried.status).toBe(201);
    const { data: accepted } = await retried.json();
    const duplicate = await emit('second');
    expect(duplicate.status).toBe(201);
    expect(await duplicate.json()).toMatchObject({ data: { replayed: true, message_id: accepted.message_id } });
    const stored = await stack.app.request('/v1/channels/general/messages', { headers: { authorization: `Bearer ${ws.workspaceKey}` } });
    expect((await stored.json()).data).toHaveLength(2);
  });

  it('provisions a signed relayfile target for a workspace channel', async () => {
    const stack = makeStack();
    const ws = await createWorkspace(stack.app, 'relayfile-target');

    const res = await stack.app.request('/v1/integrations/relayfile/inbound-target', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ws.workspaceKey}` },
      body: JSON.stringify({ channel: 'general', provider: 'slack', path_glob: '/slack/channels/C123/messages/**' }),
    });

    expect(res.status).toBe(201);
    const body = await res.json() as { ok: boolean; data: { url: string; secret: string; channel_id: string } };
    expect(body.ok).toBe(true);
    expect(body.data.url).toContain('/v1/integrations/relayfile/inbound/');
    expect(body.data.url).toContain('provider=slack');
    expect(body.data.url).toContain('path_glob=%2Fslack%2Fchannels%2FC123%2Fmessages%2F**');
    expect(body.data.secret).toBe(await deriveRelayfileInboundSecret('relaycast-master', {
      workspaceId: ws.workspaceId,
      channelId: body.data.channel_id,
      provider: 'slack',
      pathGlob: '/slack/channels/C123/messages/**',
    }));
  });

  it('rejects whitespace-only relayfile target path globs', async () => {
    const stack = makeStack();
    const ws = await createWorkspace(stack.app, 'relayfile-target-blank-glob');

    const res = await stack.app.request('/v1/integrations/relayfile/inbound-target', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ws.workspaceKey}` },
      body: JSON.stringify({ channel: 'general', provider: 'slack', path_glob: '   ' }),
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      ok: false,
      error: { code: 'invalid_request' },
    });
  });

  it('rejects inbound delivery URLs without an explicit path glob', async () => {
    const stack = makeStack();
    const ws = await createWorkspace(stack.app, 'relayfile-missing-glob');
    const targetRes = await stack.app.request('/v1/integrations/relayfile/inbound-target', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ws.workspaceKey}` },
      body: JSON.stringify({ channel: 'general', provider: 'slack', path_glob: '/slack/channels/C123/messages/**' }),
    });
    const target = (await targetRes.json() as { data: { url: string } }).data;
    const url = new URL(target.url);
    url.searchParams.delete('path_glob');

    const res = await stack.app.request(url.toString(), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      ok: false,
      error: { code: 'bad_request' },
    });
  });

  it('rejects inbound delivery URLs with blank path globs', async () => {
    const stack = makeStack();
    const ws = await createWorkspace(stack.app, 'relayfile-blank-query-glob');
    const targetRes = await stack.app.request('/v1/integrations/relayfile/inbound-target', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ws.workspaceKey}` },
      body: JSON.stringify({ channel: 'general', provider: 'slack', path_glob: '/slack/channels/C123/messages/**' }),
    });
    const target = (await targetRes.json() as { data: { url: string } }).data;
    const url = new URL(target.url);
    url.searchParams.set('path_glob', '   ');

    const res = await stack.app.request(url.toString(), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      ok: false,
      error: { code: 'bad_request' },
    });
  });

  it('accepts a signed relayfile event, injects one message, and dedupes replay', async () => {
    const stack = makeStack();
    const ws = await createWorkspace(stack.app, 'relayfile-delivery');
    const targetRes = await stack.app.request('/v1/integrations/relayfile/inbound-target', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ws.workspaceKey}` },
      body: JSON.stringify({ channel: 'general', provider: 'slack', path_glob: '/slack/channels/C123/messages/**' }),
    });
    const targetBody = await targetRes.json() as { data: { url: string; secret: string } };
    const target = targetBody.data;
    const event = {
      eventId: 'evt_slack_1',
      providerEventType: 'message.created',
      resourceRef: '/slack/channels/C123',
      type: 'file.created',
      path: '/slack/channels/C123/messages/1780607825_485189/meta.json',
      revision: 'rev_1',
      origin: 'provider_sync',
      provider: 'slack',
      timestamp: new Date().toISOString(),
      snapshot: {
        path: '/slack/channels/C123/messages/1780607825_485189/meta.json',
        contentType: 'application/json',
        encoding: 'utf-8',
        content: JSON.stringify({ user_name: 'Ada', text: 'hello from slack' }),
      },
    };
    const payload = JSON.stringify(event);
    const timestamp = String(Math.floor(Date.now() / 1000));

    const first = await stack.app.request(target.url, {
      method: 'POST',
      headers: signedHeaders(target.secret, payload, timestamp),
      body: payload,
    });
    expect(first.status).toBe(201);
    expect(await first.json()).toMatchObject({ ok: true, data: { replayed: false } });
    const replay = await stack.app.request(target.url, {
      method: 'POST',
      headers: signedHeaders(target.secret, payload, timestamp),
      body: payload,
    });
    expect(replay.status).toBe(201);
    expect(await replay.json()).toMatchObject({ ok: true, data: { replayed: true } });

    const list = await stack.app.request('/v1/channels/general/messages', {
      headers: { authorization: `Bearer ${ws.workspaceKey}` },
    });
    expect(list.status).toBe(200);
    const messages = await list.json() as { data: Array<{ text: string }> };
    expect(messages.data.filter((message) => message.text.includes('hello from slack'))).toHaveLength(1);
    expect(messages.data[0]).toMatchObject({ metadata: { provider_event_type: 'message.created', resource_ref: '/slack/channels/C123' } });
  });

  it('delivers a signed typed deletion without a snapshot once and retains ingress controls', async () => {
    const stack = makeStack();
    const ws = await createWorkspace(stack.app, 'relayfile-deletion');
    const agent = await registerAgent(stack.app, ws.workspaceKey, 'deletion-reader');
    await stack.app.request('/v1/channels/general/join', {
      method: 'POST', headers: { authorization: `Bearer ${agent.token}` },
    });
    const targetRes = await stack.app.request('/v1/integrations/relayfile/inbound-target', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ws.workspaceKey}` },
      body: JSON.stringify({ channel: 'general', provider: 'slack', path_glob: '/slack/channels/C123/messages/**' }),
    });
    expect(targetRes.status).toBe(201);
    const { data: target } = await targetRes.json();
    const event = {
      eventId: 'evt_reaction_removed', type: 'file.deleted', provider: 'slack',
      origin: 'provider_sync', providerEventType: 'reaction.removed',
      resourceRef: '/slack/channels/C123', revision: 'rev_deleted',
      path: '/slack/channels/C123/messages/123_456/reactions/eyes--U123.json',
    };
    const emit = (patch: Record<string, unknown> = {}, secret = target.secret) => {
      const payload = JSON.stringify({ ...event, ...patch });
      return stack.app.request(target.url, {
        method: 'POST', body: payload,
        headers: { ...signedHeaders(secret, payload), 'X-Relay-Event-Id': event.eventId },
      });
    };
    expect((await emit({}, 'wrong-secret')).status).toBe(401);
    for (const [patch, skipped] of [
      [{ provider: 'github' }, 'provider_mismatch'],
      [{ path: '/slack/channels/OTHER/messages/123/reactions/eyes.json' }, 'path_mismatch'],
      [{ origin: 'agent_write' }, 'agent_write'],
      [{ type: 'file.renamed' }, 'ignored_event_type'],
    ] as const) {
      expect(await (await emit(patch)).json()).toMatchObject({ data: { skipped } });
    }
    const payloadWithoutId = JSON.stringify({ ...event, eventId: undefined });
    const headersWithoutId = new Headers(signedHeaders(target.secret, payloadWithoutId));
    headersWithoutId.delete('X-Relay-Event-Id');
    expect(await (await stack.app.request(target.url, {
      method: 'POST', body: payloadWithoutId, headers: headersWithoutId,
    })).json()).toMatchObject({ data: { skipped: 'missing_event_id' } });

    const response = await emit();
    expect(response.status).toBe(201);
    const { data: accepted } = await response.json();
    expect(accepted.replayed).toBe(false);
    expect(await (await emit()).json()).toMatchObject({
      data: { replayed: true, message_id: accepted.message_id },
    });
    expect(await (await emit({ revision: 'different-event' })).json()).toMatchObject({
      data: { skipped: 'event_id_reused' },
    });
    const list = await stack.app.request('/v1/channels/general/messages', {
      headers: { authorization: `Bearer ${ws.workspaceKey}` },
    });
    const { data: messages } = await list.json();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      id: accepted.message_id,
      text: `Slack reaction.removed\nDeleted file content is unavailable.\nRelayfile path: ${event.path}`,
      metadata: {
        event: 'file.deleted', provider_event_type: 'reaction.removed', resource_ref: event.resourceRef,
        record: null, relayfile: { path: event.path, revision: event.revision },
      },
    });
    const inbox = await stack.app.request('/v1/deliveries', {
      headers: { authorization: `Bearer ${agent.token}` },
    });
    expect((await inbox.json()).data).toMatchObject([{ message_id: accepted.message_id }]);
  });

  it('labels an untyped deletion without inventing deleted record content', () => {
    expect(formatRelayfileEventMessage({ type: 'file.deleted', path: '/slack/messages/deleted.json' }, 'slack'))
      .toEqual({ author: 'slack', record: null,
        text: 'Slack file.deleted\nDeleted file content is unavailable.\nRelayfile path: /slack/messages/deleted.json' });
  });

  it('creates channel deliveries so node/broker agents receive the message', async () => {
    // Regression guard for the node-delivery bug: triggerIntegrationMessage used
    // to insert the message with a bare write (no delivery rows), so fanoutToChannel
    // (which skips node context for message.created) meant node-connected agents
    // never received inbound integration messages. A queued delivery row for a
    // channel member is the proof that routeDeliveryOutcomes has something to dispatch.
    const stack = makeStack();
    const ws = await createWorkspace(stack.app, 'relayfile-node-delivery');
    const bob = await registerAgent(stack.app, ws.workspaceKey, 'bob'); // auto-joins #general

    const targetRes = await stack.app.request('/v1/integrations/relayfile/inbound-target', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ws.workspaceKey}` },
      body: JSON.stringify({ channel: 'general', provider: 'slack', path_glob: '/slack/channels/C123/messages/**' }),
    });
    const target = (await targetRes.json() as { data: { url: string; secret: string } }).data;

    const event = {
      eventId: 'evt_node_1',
      type: 'file.created',
      path: '/slack/channels/C123/messages/1780607825_999/meta.json',
      revision: 'rev_1',
      origin: 'provider_sync',
      provider: 'slack',
      timestamp: new Date().toISOString(),
      snapshot: {
        path: '/slack/channels/C123/messages/1780607825_999/meta.json',
        contentType: 'application/json',
        encoding: 'utf-8',
        content: JSON.stringify({ user_name: 'Ada', text: 'ping the agents' }),
      },
    };
    const payload = JSON.stringify(event);
    const res = await stack.app.request(target.url, {
      method: 'POST',
      headers: signedHeaders(target.secret, payload),
      body: payload,
    });
    expect(res.status).toBe(201);
    const messageId = (await res.json() as { data: { message_id: string } }).data.message_id;

    const rows = await stack.runtime.deps.db
      .select()
      .from(deliveries)
      .where(and(eq(deliveries.agentId, bob.agentId), eq(deliveries.messageId, messageId)));
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('queued');
  });

  it('rejects bad signatures', async () => {
    const stack = makeStack();
    const ws = await createWorkspace(stack.app, 'relayfile-bad-signature');
    const targetRes = await stack.app.request('/v1/integrations/relayfile/inbound-target', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ws.workspaceKey}` },
      body: JSON.stringify({ channel: 'general', provider: 'linear', path_glob: '/linear/issues/**' }),
    });
    const targetBody = await targetRes.json() as { data: { url: string } };
    const target = targetBody.data;
    const payload = JSON.stringify({ eventId: 'evt_bad', type: 'file.created', path: '/linear/issues/ENG-1.json', provider: 'linear' });
    const res = await stack.app.request(target.url, {
      method: 'POST',
      headers: signedHeaders('wrong-secret', payload),
      body: payload,
    });
    expect(res.status).toBe(401);
    const body = await res.json() as { ok: boolean; error: { code: string; message: string } };
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe('unauthorized');
    expect(body.error.message).toBeTruthy();
  });

  it('rejects oversized relayfile event bodies before signature verification', async () => {
    const stack = makeStack();
    const ws = await createWorkspace(stack.app, 'relayfile-large-body');
    const targetRes = await stack.app.request('/v1/integrations/relayfile/inbound-target', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ws.workspaceKey}` },
      body: JSON.stringify({ channel: 'general', provider: 'linear', path_glob: '/linear/issues/**' }),
    });
    const target = (await targetRes.json() as { data: { url: string } }).data;
    const payload = 'x'.repeat(1024 * 1024 + 1);

    const res = await stack.app.request(target.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': String(payload.length) },
      body: payload,
    });

    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({
      ok: false,
      error: { code: 'payload_too_large' },
    });
  });

  it('rejects malformed signed event fields as bad requests', async () => {
    const stack = makeStack();
    const ws = await createWorkspace(stack.app, 'relayfile-malformed-event');
    const targetRes = await stack.app.request('/v1/integrations/relayfile/inbound-target', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ws.workspaceKey}` },
      body: JSON.stringify({ channel: 'general', provider: 'linear', path_glob: '/linear/issues/**' }),
    });
    const target = (await targetRes.json() as { data: { url: string; secret: string } }).data;
    const payload = JSON.stringify({
      eventId: 'evt_bad_type',
      type: 'file.created',
      path: { not: 'a string' },
      provider: 'linear',
      snapshot: { content: 42 },
    });

    const res = await stack.app.request(target.url, {
      method: 'POST',
      headers: signedHeaders(target.secret, payload),
      body: payload,
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      ok: false,
      error: { code: 'bad_request' },
    });
  });

  it('fails closed when idempotency storage is unavailable', async () => {
    const stack = makeStack({ kv: new FailingKeyValueStore() });
    const ws = await createWorkspace(stack.app, 'relayfile-kv-failure');
    const targetRes = await stack.app.request('/v1/integrations/relayfile/inbound-target', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ws.workspaceKey}` },
      body: JSON.stringify({ channel: 'general', provider: 'linear', path_glob: '/linear/issues/**' }),
    });
    const target = (await targetRes.json() as { data: { url: string; secret: string } }).data;
    const payload = JSON.stringify({
      eventId: 'evt_kv_failure',
      type: 'file.created',
      path: '/linear/issues/ENG-1.json',
      provider: 'linear',
      snapshot: { content: JSON.stringify({ title: 'Do not duplicate' }) },
    });

    const res = await stack.app.request(target.url, {
      method: 'POST',
      headers: signedHeaders(target.secret, payload),
      body: payload,
    });

    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({
      ok: false,
      error: { code: 'idempotency_unavailable' },
    });
  });

  it('verifies signatures against the exact request bytes', async () => {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const secret = 'binary-secret';
    const body = new Uint8Array([0xff, 0x00, 0x61]).buffer;
    const signature = createHmac('sha256', secret)
      .update(Buffer.concat([Buffer.from(`${timestamp}.`), Buffer.from(body)]))
      .digest('hex');

    await expect(verifyRelayfileSignature(
      new Headers({ 'X-Relay-Timestamp': timestamp, 'X-Relay-Signature': signature }),
      body,
      secret,
      Number.parseInt(timestamp, 10) * 1000,
    )).resolves.toEqual({ ok: true });
  });

  it('formats provider records with a path fallback', () => {
    expect(formatRelayfileEventMessage({
      type: 'file.created',
      path: '/github/repos/o/r/issues/1.json',
      snapshot: { content: JSON.stringify({ title: 'Bug', body: 'Needs fixing', user: { login: 'octo' } }) },
    }, 'github')).toMatchObject({
      author: 'octo',
      text: expect.stringContaining('Bug'),
    });
  });

  it('keeps long provider body fields under the body cap', () => {
    const longBody = 'x'.repeat(1400);

    const message = formatRelayfileEventMessage({
      type: 'file.created',
      path: '/github/repos/o/r/issues/1.json',
      snapshot: { content: JSON.stringify({ body: longBody }) },
    }, 'github');

    expect(message?.text).toContain(`${'x'.repeat(1200)}...`);
    expect(message?.text).not.toContain(longBody);
  });
  it('exposes terminal provider state from a Cloud sync envelope without treating metadata as authority', () => {
    const payload = { number: 42, state: 'closed', merged: true, title: 'Fix', user: { login: 'author' } };
    const snapshot = { content: JSON.stringify({ provider: 'github', objectType: 'pull_request', objectId: '42', deleted: false, connectionId: 'connection', payload }) };
    const message = formatRelayfileEventMessage({ type: 'file.updated', providerEventType: 'pull_request.closed', path: '/github/repos/a/b/pulls/42__fix/meta.json', snapshot }, 'github');
    expect(message).toMatchObject({ author: 'author', record: payload, text: expect.stringContaining('Fix') });
    expect(formatRelayfileEventMessage({ type: 'file.updated', path: '/github/42.json', snapshot }, 'github')?.text).toContain('Github update');
    expect(formatRelayfileEventMessage({ type: 'file.updated', path: '/github/42.json', snapshot: { content: JSON.stringify({ title: 'Ordinary record', payload }) } }, 'github')?.record).toMatchObject({ title: 'Ordinary record', payload });
  });

  describe('provider record metadata cap', () => {
    /** A `{"pad":"…"}` record whose JSON is exactly `bytes` UTF-8 bytes. */
    const paddedRecord = (bytes: number) => ({ pad: 'a'.repeat(bytes - recordBytes({ pad: '' })) });

    it('measures UTF-8 bytes of the JSON and never omits null', () => {
      expect(DEFAULT_RELAYFILE_RECORD_METADATA_MAX_BYTES).toBe(8192);
      const multiByte = { body: 'é'.repeat(100) };
      const bytes = recordBytes(multiByte);
      expect(JSON.stringify(multiByte).length).toBeLessThan(bytes);
      expect(boundRelayfileRecord(multiByte, bytes)).toEqual({ record: multiByte });
      expect(boundRelayfileRecord(multiByte, JSON.stringify(multiByte).length))
        .toEqual({ record: null, record_omitted: { reason: 'too_large', bytes, limit: JSON.stringify(multiByte).length } });
      expect(boundRelayfileRecord('abc', 5)).toEqual({ record: 'abc' });
      expect(boundRelayfileRecord('abcd', 5)).toEqual({ record: null, record_omitted: { reason: 'too_large', bytes: 6, limit: 5 } });
      expect(boundRelayfileRecord(null, 0)).toEqual({ record: null });
      expect(boundRelayfileRecord({}, 0)).toEqual({ record: null, record_omitted: { reason: 'too_large', bytes: 2, limit: 0 } });
    });

    it('stores records under and at the default limit unchanged and omits one byte over', async () => {
      const stack = makeStack();
      const { storedMetadata } = await recordTarget(stack, 'relayfile-record-boundary');
      const limit = DEFAULT_RELAYFILE_RECORD_METADATA_MAX_BYTES;
      for (const [eventId, bytes] of [['under', limit - 1], ['at', limit]] as const) {
        const record = paddedRecord(bytes);
        expect(recordBytes(record)).toBe(bytes);
        const metadata = await storedMetadata(eventId, record);
        expect(metadata.record).toEqual(record);
        expect(metadata).not.toHaveProperty('record_omitted');
      }
      const over = paddedRecord(limit + 1);
      expect(await storedMetadata('over', over)).toMatchObject({
        record: null, record_omitted: { reason: 'too_large', bytes: limit + 1, limit },
      });
    });

    it('counts multi-byte characters as bytes at the configured limit', async () => {
      const record = { title: 'Unicode', body: 'é'.repeat(200) };
      const bytes = recordBytes(record);
      const chars = JSON.stringify(record).length;
      expect(chars).toBeLessThan(bytes);
      const atLimit = await recordTarget(makeStack({ recordMaxBytes: bytes }), 'relayfile-record-multibyte-at');
      expect((await atLimit.storedMetadata('mb_at', record)).record).toEqual(record);
      // A limit at the character count would admit the record if characters were measured.
      const charLimit = await recordTarget(makeStack({ recordMaxBytes: chars }), 'relayfile-record-multibyte-chars');
      expect(await charLimit.storedMetadata('mb_chars', record)).toMatchObject({
        record: null, record_omitted: { reason: 'too_large', bytes, limit: chars },
      });
    });

    it('stores the bounded form on the message, outbox event and listed message while text uses the full record', async () => {
      const stack = makeStack();
      const { ws, post } = await recordTarget(stack, 'relayfile-record-over');
      const subscription = await stack.app.request('/v1/subscriptions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${ws.workspaceKey}` },
        body: JSON.stringify({ events: ['message.created'], url: 'http://127.0.0.1:1/hook' }),
      });
      expect(subscription.status).toBe(201);
      const record = { title: 'T'.repeat(400), description: 'd'.repeat(20_000), user: { name: 'Grace' } };
      const bytes = recordBytes(record);
      const bounded = { record: null, record_omitted: { reason: 'too_large', bytes, limit: DEFAULT_RELAYFILE_RECORD_METADATA_MAX_BYTES } };
      const expectedMetadata = {
        ...bounded,
        provider: 'linear', path: '/linear/issues/big.json', event: 'file.updated',
        relayfile: { path: '/linear/issues/big.json', revision: 'rev_big', contentHash: 'hash_big', eventId: 'big', provider: 'linear' },
      };

      const response = await post('big', record);
      expect(response.status).toBe(201);
      const { data: accepted } = await response.json() as { data: { replayed: boolean; message_id: string } };
      expect(accepted.replayed).toBe(false);

      const [row] = await stack.runtime.deps.db.select().from(messageRows).where(eq(messageRows.id, accepted.message_id));
      expect(row.metadata).toMatchObject(expectedMetadata);
      expect(row.body).toBe(`Linear update\n${'T'.repeat(300)}...\n${'d'.repeat(1200)}...\nRelayfile path: /linear/issues/big.json`);
      expect(JSON.stringify(row.metadata)).not.toContain('d'.repeat(100));

      const outbox = (await stack.runtime.deps.db.select().from(pendingEvents))
        .map((event) => event.payload as { id?: string; from_name?: string; metadata?: Record<string, unknown> })
        .filter((payload) => payload.id === accepted.message_id);
      expect(outbox).toHaveLength(1);
      expect(outbox[0]).toMatchObject({ from_name: 'Grace', metadata: expectedMetadata });

      const list = await stack.app.request('/v1/channels/general/messages', { headers: { authorization: `Bearer ${ws.workspaceKey}` } });
      const { data: listed } = await list.json() as { data: Array<{ id: string; metadata: unknown }> };
      expect(listed.find((message) => message.id === accepted.message_id)?.metadata).toMatchObject(bounded);
    });

    it('replays an over-limit event with the same id', async () => {
      const stack = makeStack();
      const { post } = await recordTarget(stack, 'relayfile-record-replay');
      const record = paddedRecord(DEFAULT_RELAYFILE_RECORD_METADATA_MAX_BYTES * 4);
      const first = await post('replayed', record);
      expect(first.status).toBe(201);
      const { data: accepted } = await first.json() as { data: { message_id: string } };
      const replay = await post('replayed', record);
      expect(replay.status).toBe(201);
      expect(await replay.json()).toMatchObject({ data: { replayed: true, message_id: accepted.message_id } });
      expect(await stack.runtime.deps.db.select().from(messageRows).where(eq(messageRows.id, accepted.message_id))).toHaveLength(1);
    });

    it('honours a smaller configured limit', async () => {
      const { storedMetadata } = await recordTarget(makeStack({ recordMaxBytes: 100 }), 'relayfile-record-small-limit');
      const small = paddedRecord(100);
      expect((await storedMetadata('small_at', small)).record).toEqual(small);
      expect(await storedMetadata('small_over', paddedRecord(101))).toMatchObject({
        record: null, record_omitted: { reason: 'too_large', bytes: 101, limit: 100 },
      });
    });

    it('never stores a non-null record with a zero limit', async () => {
      const { storedMetadata } = await recordTarget(makeStack({ recordMaxBytes: 0 }), 'relayfile-record-zero-limit');
      const record = { title: 'tiny' };
      expect(await storedMetadata('zero', record)).toMatchObject({
        record: null, record_omitted: { reason: 'too_large', bytes: recordBytes(record), limit: 0 },
      });
      const nullRecord = await storedMetadata('zero_null', null);
      expect(nullRecord.record).toBeNull();
      expect(nullRecord).not.toHaveProperty('record_omitted');
    });

    it.each([-1, Number.NaN, Number.POSITIVE_INFINITY, '4096'])('falls back to the default limit for invalid config %s', async (recordMaxBytes) => {
      const { storedMetadata } = await recordTarget(makeStack({ recordMaxBytes }), `relayfile-record-invalid-${String(recordMaxBytes)}`);
      const limit = DEFAULT_RELAYFILE_RECORD_METADATA_MAX_BYTES;
      const atDefault = paddedRecord(limit);
      expect((await storedMetadata('invalid_at', atDefault)).record).toEqual(atDefault);
      expect(await storedMetadata('invalid_over', paddedRecord(limit + 1))).toMatchObject({
        record: null, record_omitted: { reason: 'too_large', bytes: limit + 1, limit },
      });
    });
  });

  describe('messaging policy', () => {
    /** A DM between two agents, and a signed poster for an inbound target bound to its backing channel. */
    async function dmTarget(stack: Stack) {
      const ws = await createWorkspace(stack.app, 'relayfile-policy');
      const alice = await registerAgent(stack.app, ws.workspaceKey, 'alice-agent');
      const bob = await registerAgent(stack.app, ws.workspaceKey, 'bob-agent');
      const sent = await stack.app.request('/v1/dm', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${alice.token}` },
        body: JSON.stringify({ to: 'bob-agent', text: 'hi' }),
      });
      expect(sent.status).toBe(201);
      const conversationId = (await sent.json() as { data: { conversation_id: string } }).data.conversation_id;
      const [{ channelId }] = await stack.runtime.deps.db.select({ channelId: dmConversations.channelId }).from(dmConversations)
        .where(eq(dmConversations.id, conversationId));
      const pathGlob = '/linear/issues/**';
      const secret = await deriveRelayfileInboundSecret('relaycast-master', { workspaceId: ws.workspaceId, channelId, provider: 'linear', pathGlob });
      const url = `/v1/integrations/relayfile/inbound/${ws.workspaceId}/${channelId}?provider=linear&path_glob=${encodeURIComponent(pathGlob)}`;
      const post = (eventId: string) => {
        const body = JSON.stringify({
          eventId, type: 'file.updated', provider: 'linear', origin: 'provider_sync',
          path: `/linear/issues/${eventId}.json`, revision: `rev_${eventId}`, contentHash: `hash_${eventId}`,
        });
        return stack.app.request(url, { method: 'POST', body, headers: { ...signedHeaders(secret, body), 'X-Relay-Event-Id': eventId } });
      };
      const setPolicy = async (mode: 'off' | 'enforce', generation: number) => {
        const person = (personId: string, scope: 'everyone' | 'only') => ({ personId, scope, allow: [], teams: [], admin: false, guest: false });
        const res = await stack.app.request(`/internal/workspaces/${ws.workspaceId}/messaging-policy`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${INTERNAL_SECRET}` },
          body: JSON.stringify({
            generation, mode, defaultScope: 'everyone',
            people: [person('alice', 'everyone'), person('bob', 'only')],
            guestGrants: [],
            agents: [{ agentId: alice.agentId, personId: 'alice' }, { agentId: bob.agentId, personId: 'bob' }],
          }),
        });
        expect(res.status).toBe(200);
      };
      return { post, setPolicy, channelId };
    }

    it('skips an event into a DM channel the policy refuses, as a missing channel', async () => {
      const stack = makeStack();
      const target = await dmTarget(stack);
      await target.setPolicy('enforce', 1);
      const denied = await target.post('evt_denied');
      expect(denied.status).toBe(200);
      expect(await denied.json()).toMatchObject({ data: { skipped: 'channel_not_found' } });
      const stored = await stack.runtime.deps.db.select({ id: messageRows.id }).from(messageRows).where(eq(messageRows.channelId, target.channelId));
      expect(stored).toHaveLength(1);
      await target.setPolicy('off', 2);
      expect((await target.post('evt_admitted')).status).toBe(201);
    });
  });
});
