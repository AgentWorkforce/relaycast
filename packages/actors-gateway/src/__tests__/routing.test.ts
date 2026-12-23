import { request } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEngine } from '@relaycast/engine';
import { createNodeRuntime } from '@relaycast/engine/adapters/node';
import { createWorkloadIntrospector, deriveKeyedWorkspaceId, type ActorHttpRequest, type ActorHttpResponse } from '@relaycast/engine/gateway';
import { jsonResponse, type FakeWorkspace } from './fakeControlPlane.js';
import { INTERNAL_SECRET, OTHER_WORKSPACE_ID, WORKSPACE_ID, foreignCredential, readJson, startHarness, type Harness } from './harness.js';

const echoWorkspace = (id: string): FakeWorkspace => ({
  create: (request, tag) => jsonResponse(201, { ok: true, data: { workspace_id: id, tag, body: request.body, url: request.url } }),
  handle: (request: ActorHttpRequest) => jsonResponse(200, {
    ok: true,
    data: { workspace_id: id, method: request.method, url: request.url, body: request.body, headers: Object.fromEntries(request.headers) },
  }, [['x-custom', 'yes'], ['transfer-encoding', 'chunked']]),
});

let harness: Harness | undefined;
afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

describe('routing', () => {
  it('serves health and readiness, with readiness following the control plane', async () => {
    harness = await startHarness();
    for (const path of ['/health', '/healthz']) {
      const response = await fetch(`${harness.baseUrl}${path}`);
      expect(response.status).toBe(200);
      expect(await readJson(response)).toEqual({ ok: true, service: 'relaycast-actors-gateway' });
      expect(response.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
    }
    expect((await fetch(`${harness.baseUrl}/readyz`)).status).toBe(200);
    harness.controlPlane.healthy = false;
    // Cached for a few seconds: the first answer sticks.
    expect((await fetch(`${harness.baseUrl}/readyz`)).status).toBe(200);
  });

  it('reports a control plane that is down as not ready', async () => {
    harness = await startHarness();
    harness.controlPlane.healthy = false;
    const response = await fetch(`${harness.baseUrl}/readyz`);
    expect(response.status).toBe(503);
    expect((await readJson(response)).error).toMatchObject({ code: 'not_ready' });
  });

  it('refuses requests without a credential this keyring tagged, before any actor call', async () => {
    harness = await startHarness({ workspace: echoWorkspace });
    const cases: [string, Record<string, string>][] = [
      ['missing', {}],
      ['legacy', { authorization: `Bearer rk_live_${'0'.repeat(32)}` }],
      ['foreign tag', { authorization: `Bearer ${await foreignCredential()}` }],
      ['typo', { authorization: `Bearer ${(await harness.credential()).slice(0, -1)}x` }],
    ];
    for (const [, headers] of cases) {
      const response = await fetch(`${harness.baseUrl}/v1/agents`, { headers });
      expect(response.status).toBe(401);
      expect((await readJson(response)).error).toMatchObject({ code: 'unauthorized' });
      expect(response.headers.get('access-control-allow-origin')).toBe('*');
    }
    expect(harness.controlPlane.invocations).toHaveLength(0);
  });

  it('routes Cloudflare hook POSTs by their tagged webhook token and forwards the original headers', async () => {
    harness = await startHarness({ workspace: echoWorkspace });
    const token = await harness.credential(WORKSPACE_ID, 'webhook');
    const url = `${harness.baseUrl}/v1/hooks/123`;
    const response = await fetch(url, { method: 'POST', headers: { 'cf-webhook-auth': token } });
    expect(response.status).toBe(200);
    const data = (await readJson(response)).data as { workspace_id: string; headers: Record<string, string> };
    expect(data.workspace_id).toBe(WORKSPACE_ID);
    expect(data.headers['cf-webhook-auth']).toBe(token);
    expect(data.headers.authorization).toBeUndefined();

    // With both headers, route by the bearer and leave the mismatch check to the engine.
    const bearer = await harness.credential(OTHER_WORKSPACE_ID, 'webhook');
    const headers = { authorization: `Bearer ${bearer}`, 'cf-webhook-auth': token };
    const both = await fetch(url, { method: 'POST', headers });
    expect((await readJson(both)).data).toMatchObject({ workspace_id: OTHER_WORKSPACE_ID, headers });
  });

  it('only routes cf-webhook-auth for webhook POSTs without Authorization and with a local webhook tag', async () => {
    harness = await startHarness({ workspace: echoWorkspace });
    const token = await harness.credential(WORKSPACE_ID, 'webhook');
    const cases: [string, string, Record<string, string>][] = [
      ['GET', '/v1/hooks/123', { 'cf-webhook-auth': token }],
      ['POST', '/v1/hooks/123/extra', { 'cf-webhook-auth': token }],
      ['POST', '/v1/webhooks', { 'cf-webhook-auth': token }],
      ['POST', '/v1/hooks/123', { 'cf-webhook-auth': token, authorization: 'Basic invalid' }],
      ['POST', '/v1/hooks/123', { 'cf-webhook-auth': await harness.credential() }],
      ['POST', '/v1/hooks/123', { 'cf-webhook-auth': await foreignCredential(WORKSPACE_ID, 'webhook') }],
    ];
    for (const [method, path, headers] of cases) {
      const response = await fetch(`${harness.baseUrl}${path}`, { method, headers });
      expect(response.status).toBe(401);
    }
    expect(harness.controlPlane.invocations).toHaveLength(0);
  });

  it('forwards an authenticated request to the credential\'s workspace actor and relays its response', async () => {
    harness = await startHarness({ workspace: echoWorkspace });
    const token = await harness.credential();
    const response = await fetch(`${harness.baseUrl}/v1/channels/general/messages?limit=5`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-request-id': 'req-123', connection: 'keep-alive' },
      body: JSON.stringify({ text: 'hi' }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('x-custom')).toBe('yes');
    expect(response.headers.get('x-request-id')).toBe('req-123');
    const body = await readJson(response);
    const data = body.data as { workspace_id: string; method: string; url: string; body: string; headers: Record<string, string> };
    expect(data.workspace_id).toBe(WORKSPACE_ID);
    expect(data.method).toBe('POST');
    expect(data.url).toBe(`${harness.baseUrl}/v1/channels/general/messages?limit=5`);
    expect(data.body).toBe('{"text":"hi"}');
    expect(data.headers.authorization).toBe(`Bearer ${token}`);
    expect(data.headers['x-request-id']).toBe('req-123');
    expect(data.headers.connection).toBeUndefined();

    const [invocation] = harness.controlPlane.invocations;
    expect(invocation.method).toBe('handle');
    expect(invocation.actorId).toBe(WORKSPACE_ID);
    expect(invocation.headers['x-request-id']).toBe(invocation.requestId);
    const log = harness.logs.find((entry) => entry.event === 'http.request');
    expect(log).toMatchObject({ method: 'POST', path: '/v1/channels/general/messages', status: 200, request_id: 'req-123', workspace_id: WORKSPACE_ID });
    expect(typeof log?.ms).toBe('number');
  });

  it('routes only scoped workload sends to the workspace resolved by Control', async () => {
    const token = 'relay_wat_' + 'a'.repeat(43);
    let scopes = ['relay:message:send'];
    let available = true;
    harness = await startHarness({
      workspace: echoWorkspace,
      gateway: {
        workloadIntrospector: async presented => {
          if (!available) throw new Error('Control is unreachable');
          return presented === token ? {
            workspaceId: WORKSPACE_ID, agentId: 'verified-sender',
            sender: {
              issuer: 'https://control.example', subject: 'fixture',
              ownerId: 'owner', controlWorkspaceId: 'workspace', spawnId: 'spawn',
            },
            expiresAt: Math.floor(Date.now() / 1000) + 60, scopes,
          } : null;
        },
      },
    });
    const post = (path: string) => fetch(`${harness!.baseUrl}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'x-workspace-id': OTHER_WORKSPACE_ID },
      body: JSON.stringify({ to: 'recipient', text: 'test' }),
    });
    expect((await post('/v1/workspaces')).status).toBe(401);
    expect((await post('/v1/dm/group')).status).toBe(401);
    expect((await post('/v1/dm/guarded')).status).toBe(401);
    scopes = ['relay:agent:read'];
    expect((await post('/v1/dm')).status).toBe(403);
    available = false;
    expect((await post('/v1/dm')).status).toBe(503);
    expect(harness.controlPlane.invocations).toHaveLength(0);

    scopes = ['relay:message:send'];
    available = true;
    const routed = await post('/v1/dm');
    expect(routed.status).toBe(200);
    expect(harness.controlPlane.invocations[0]).toMatchObject({ actorId: WORKSPACE_ID, method: 'handle' });
    expect((await readJson(routed)).data).toMatchObject({ headers: { authorization: `Bearer ${token}` } });
  });

  it('rechecks workload revocation at the Engine after gateway routing', async () => {
    const token = 'relay_wat_' + 'a'.repeat(43);
    const resource = 'https://gateway.example/v1';
    const issuer = 'https://control.example/workload-issuers/fixture';
    let senderId = '';
    let active = true;
    let revokeAtActor = false;
    const introspect = vi.fn(async () => Response.json(active ? {
      active: true, principal_type: 'relay_workload', iss: issuer, sub: 'workload',
      owner_id: 'owner', workspace: 'control-workspace', spawn_id: 'spawn',
      relaycast_workspace: WORKSPACE_ID, relaycast_agent: senderId,
      scopes: ['relay:message:send'], aud: resource, exp: Math.floor(Date.now() / 1000) + 60,
    } : { active: false }));
    const workloadIntrospector = createWorkloadIntrospector({
      controlOrigin: 'https://control.example', resource, introspectSecret: INTERNAL_SECRET, fetch: introspect,
    });
    let engine: ReturnType<typeof createEngine>;
    harness = await startHarness({
      gateway: { workloadIntrospector },
      workspace: (id) => id === WORKSPACE_ID ? {
        async handle(request) {
          if (revokeAtActor) active = false;
          const pending: Promise<unknown>[] = [];
          const response = await engine.fetch(new Request(request.url, {
            method: request.method, headers: request.headers, body: request.body,
          }), undefined, { waitUntil: (promise) => { pending.push(promise); }, passThroughOnException() {}, props: {} });
          const body = await response.text();
          await Promise.all(pending);
          return { status: response.status, headers: [...response.headers], body };
        },
      } : undefined,
    });
    const runtime = createNodeRuntime({
      dbPath: ':memory:', baseUrl: harness.baseUrl, fileDir: harness.fileDir,
      config: { workspaceId: WORKSPACE_ID, workloadIntrospector },
    });
    engine = createEngine(runtime.deps);
    try {
      const post = (path: string, body: unknown, bearer?: string) => engine.request(path, {
        method: 'POST', body: JSON.stringify(body),
        headers: { 'content-type': 'application/json', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
      });
      const workspace = await readJson(await post('/v1/workspaces', { name: 'workload-gateway-test' }));
      const { api_key: workspaceKey } = workspace.data as { api_key: string };
      const sender = await readJson(await post('/v1/agents', { name: 'sender' }, workspaceKey));
      senderId = (sender.data as { id: string }).id;
      const recipient = await readJson(await post('/v1/agents', { name: 'recipient' }, workspaceKey));
      const recipientToken = (recipient.data as { token: string }).token;
      const send = (key: string) => fetch(`${harness!.baseUrl}/v1/dm`, {
        method: 'POST', body: JSON.stringify({ to: 'recipient', text: key }),
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'idempotency-key': key },
      });
      const sent = await send('admitted');
      expect(sent.status).toBe(201);
      expect(introspect).toHaveBeenCalledTimes(2);
      revokeAtActor = true;
      expect((await send('revoked-at-actor')).status).toBe(401);
      expect(introspect).toHaveBeenCalledTimes(4);
      expect(harness.controlPlane.invocations.map(({ actorId }) => actorId)).toEqual([WORKSPACE_ID, WORKSPACE_ID]);
      const inbox = await engine.request('/v1/deliveries?include_workload_sender=true', {
        headers: { authorization: `Bearer ${recipientToken}` },
      });
      const queued = await readJson(inbox);
      expect(queued.data).toMatchObject([{ message: { text: 'admitted', workload_sender: { issuer, subject: 'workload' } } }]);
      expect(queued.data).toHaveLength(1);
    } finally {
      runtime.close();
      await runtime.closeTelemetry();
    }
  });

  it('creates a workspace with a fresh id and a tag the keyring verifies', async () => {
    harness = await startHarness({ workspace: echoWorkspace });
    const response = await fetch(`${harness.baseUrl}/v1/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'demo' }),
    });
    expect(response.status).toBe(201);
    const data = (await readJson(response)).data as { workspace_id: string; tag: string; body: string };
    expect(data.workspace_id).toMatch(/^[0-9]+$/);
    expect(data.tag).toBe(await harness.signer.tag(data.workspace_id));
    expect(data.body).toBe('{"name":"demo"}');
    const [invocation] = harness.controlPlane.invocations;
    expect(invocation).toMatchObject({ method: 'create', actorId: data.workspace_id });
    expect(invocation.args[1]).toBe(data.tag);
  });

  it('hides the public create behind a generic 404 when RELAYCAST_PUBLIC_WORKSPACE_CREATE=false', async () => {
    harness = await startHarness({ workspace: echoWorkspace, env: { RELAYCAST_PUBLIC_WORKSPACE_CREATE: 'false' } });
    const response = await fetch(`${harness.baseUrl}/v1/workspaces`, { method: 'POST', body: '{}' });
    expect(response.status).toBe(404);
    expect((await readJson(response)).error).toMatchObject({ code: 'not_found' });
    expect(harness.controlPlane.invocations).toHaveLength(0);
  });

  it('answers CORS preflights itself', async () => {
    harness = await startHarness();
    const response = await fetch(`${harness.baseUrl}/v1/agents`, {
      method: 'OPTIONS',
      headers: { origin: 'https://app.example', 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization,content-type' },
    });
    expect(response.status).toBe(204);
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
    expect(response.headers.get('access-control-allow-headers')).toBe('authorization,content-type');
    expect(response.headers.get('access-control-allow-methods')).toContain('DELETE');
  });

  it('caps request bodies at RELAYCAST_MAX_UPLOAD_BYTES', async () => {
    harness = await startHarness({ workspace: echoWorkspace, env: { RELAYCAST_MAX_UPLOAD_BYTES: '16' } });
    const token = await harness.credential();
    // Declared up front: refused before a byte is read.
    const declared = await fetch(`${harness.baseUrl}/v1/channels`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: 'x'.repeat(17) });
    expect(declared.status).toBe(413);
    expect(declared.headers.get('connection')).toBe('close');
    expect((await readJson(declared)).error).toMatchObject({ code: 'payload_too_large' });
    // Streamed without a length: refused at the first chunk past the cap, and the answer still arrives.
    const streamed = await fetch(`${harness.baseUrl}/v1/channels`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'text/plain' },
      body: new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('x'.repeat(40))); controller.close(); } }),
      duplex: 'half',
    } as RequestInit);
    expect(streamed.status).toBe(413);
    expect((await readJson(streamed)).error).toMatchObject({ code: 'payload_too_large' });
    expect(harness.controlPlane.invocations).toHaveLength(0);
  });

  it('routes a keyed create (Idempotency-Key) to one actor derived from the key, so a retry gets the same workspace', async () => {
    // Each actor keeps its own idempotency record, as the engine does.
    const created = new Map<string, ActorHttpResponse>();
    let busyOwner = false;
    const keyedWorkspace = (id: string): FakeWorkspace => ({
      create: (request) => {
        const key = Object.fromEntries(request.headers)['idempotency-key'];
        const existing = created.get(id);
        if (existing && key) return existing;
        const response = jsonResponse(201, { ok: true, data: { workspace_id: id, api_key: `ar_ws_${id}_key`, key, bearer: Object.fromEntries(request.headers).authorization ?? null } });
        created.set(id, response);
        return response;
      },
      // The owner's actor answers the owner probe (an authenticated read): OTHER_WORKSPACE_ID accepts its key, WORKSPACE_ID refuses, and a busy owner answers 429.
      handle: (request) => {
        const bearer = Object.fromEntries(request.headers).authorization;
        if (new URL(request.url).pathname !== '/v1/agents' || !bearer?.startsWith('Bearer ar_ws_')) return jsonResponse(401, { ok: false, error: { code: 'invalid_token', message: 'no' } });
        if (id === OTHER_WORKSPACE_ID) return busyOwner ? jsonResponse(429, { ok: false, error: { code: 'rate_limited', message: 'later' } }, [['retry-after', '7']]) : jsonResponse(200, { ok: true, data: [] });
        return jsonResponse(401, { ok: false, error: { code: 'invalid_token', message: 'no' } });
      },
    });
    harness = await startHarness({ workspace: keyedWorkspace, env: { RELAYCAST_WORKSPACE_BOOTSTRAP_SECRET: 'bootstrap-secret-0123456789abcdef' } });
    const create = (key?: string) => fetch(`${harness!.baseUrl}/v1/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(key ? { 'idempotency-key': key } : {}) },
      body: JSON.stringify({ name: 'team' }),
    });
    const key = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const first = await readJson(await create(key));
    const retry = await readJson(await create(key));
    expect(first.data).toEqual(retry.data);
    expect((first.data as { workspace_id: string }).workspace_id).toMatch(/^[1-9][0-9]{0,18}$/);
    const actors = harness.controlPlane.invocations.map((call) => call.actorId);
    expect(actors).toHaveLength(2);
    expect(actors[0]).toBe(actors[1]);
    expect((harness.controlPlane.invocations[0].args[0] as ActorHttpRequest).headers).toContainEqual(['idempotency-key', key]);
    expect(actors[0]).toBe(await deriveKeyedWorkspaceId('bootstrap-secret-0123456789abcdef', key));
    // An owner-scoped keyed create derives per owner, as the engine scopes its record.
    const owned = await fetch(`${harness.baseUrl}/v1/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': key, authorization: `Bearer ${await harness.credential(OTHER_WORKSPACE_ID, 'workspace')}` },
      body: JSON.stringify({ name: 'team' }),
    });
    expect(owned.status).toBe(201);
    // The owner was authenticated through its own actor, and the child's create carries no bearer (the owner is in the derived id).
    const [ownerProbe, ownedCreate] = harness.controlPlane.invocations.slice(2);
    expect([ownerProbe.method, ownerProbe.actorId]).toEqual(['handle', OTHER_WORKSPACE_ID]);
    expect(ownedCreate.actorId).toBe(await deriveKeyedWorkspaceId('bootstrap-secret-0123456789abcdef', key, OTHER_WORKSPACE_ID));
    expect(ownedCreate.actorId).not.toBe(actors[0]);
    expect((await readJson(owned)).data).toMatchObject({ bearer: null });
    // An owner key its workspace refuses never reaches a child actor.
    const refused = await fetch(`${harness.baseUrl}/v1/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': key, authorization: `Bearer ${await harness.credential(WORKSPACE_ID, 'workspace')}` },
      body: JSON.stringify({ name: 'team' }),
    });
    expect(refused.status).toBe(401);
    expect(harness.controlPlane.invocations).toHaveLength(5);
    // A temporary answer from the owner's workspace (429 with its retry header) is passed on, not turned into 401.
    busyOwner = true;
    const busy = await fetch(`${harness.baseUrl}/v1/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': key, authorization: `Bearer ${await harness.credential(OTHER_WORKSPACE_ID, 'workspace')}` },
      body: JSON.stringify({ name: 'team' }),
    });
    expect(busy.status).toBe(429);
    expect(busy.headers.get('retry-after')).toBe('7');
    expect(harness.controlPlane.invocations).toHaveLength(6);
    // Another key is another actor; no key is a fresh snowflake every time.
    const other = await readJson(await create('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'));
    expect((other.data as { workspace_id: string }).workspace_id).not.toBe((first.data as { workspace_id: string }).workspace_id);
    const plainA = await readJson(await create());
    const plainB = await readJson(await create());
    expect((plainA.data as { workspace_id: string }).workspace_id).not.toBe((plainB.data as { workspace_id: string }).workspace_id);
  });

  it('retries an unkeyed create once under a fresh id when two replicas minted the same snowflake', async () => {
    let first: string | undefined;
    const collidingWorkspace = (id: string): FakeWorkspace => ({
      create: () => {
        first ??= id;
        return id === first
          ? jsonResponse(409, { ok: false, error: { code: 'workspace_exists', message: 'taken' } })
          : jsonResponse(201, { ok: true, data: { workspace_id: id } });
      },
      handle: () => jsonResponse(404, { ok: false, error: { code: 'not_found', message: 'no' } }),
    });
    harness = await startHarness({ workspace: collidingWorkspace });
    const response = await fetch(`${harness.baseUrl}/v1/workspaces`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'team' }) });
    expect(response.status).toBe(201);
    const actors = harness.controlPlane.invocations.map((call) => call.actorId);
    expect(actors).toHaveLength(2);
    expect(actors[0]).not.toBe(actors[1]);
    expect((await readJson(response)).data).toEqual({ workspace_id: actors[1] });
  });

  it('retries a taken id once only: a second 409 is answered as is', async () => {
    const alwaysTaken = (): FakeWorkspace => ({
      create: () => jsonResponse(409, { ok: false, error: { code: 'workspace_exists', message: 'taken' } }),
      handle: () => jsonResponse(404, { ok: false, error: { code: 'not_found', message: 'no' } }),
    });
    harness = await startHarness({ workspace: alwaysTaken });
    const response = await fetch(`${harness.baseUrl}/v1/workspaces`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'team' }) });
    expect(response.status).toBe(409);
    expect((await readJson(response)).error).toMatchObject({ code: 'workspace_exists' });
    expect(harness.controlPlane.invocations).toHaveLength(2);
  });

  it('fails a keyed create closed when the deployment has no bootstrap secret, as the engine does', async () => {
    harness = await startHarness({ workspace: echoWorkspace });
    const response = await fetch(`${harness.baseUrl}/v1/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
      body: JSON.stringify({ name: 'team' }),
    });
    expect(response.status).toBe(503);
    expect((await readJson(response)).error).toMatchObject({ code: 'workspace_create_idempotency_unavailable' });
    expect(harness.controlPlane.invocations).toHaveLength(0);
  });

  it('gates an anonymous keyed create on X-Workspace-Bootstrap-Secret at the edge when the deployment requires proof', async () => {
    const secret = 'bootstrap-secret-0123456789abcdef';
    harness = await startHarness({ workspace: echoWorkspace, env: { RELAYCAST_WORKSPACE_BOOTSTRAP_SECRET: secret, RELAYCAST_WORKSPACE_BOOTSTRAP_PROOF_REQUIRED: 'true' } });
    const key = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const create = (headers: Record<string, string>) => fetch(`${harness!.baseUrl}/v1/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': key, ...headers },
      body: JSON.stringify({ name: 'team' }),
    });
    // Missing, empty, wrong, or off by a character: the engine's answer, and no actor is called.
    for (const proof of [undefined, '', 'not-the-configured-secret', `${secret}x`, secret.slice(0, -1)]) {
      const refused = await create(proof === undefined ? {} : { 'x-workspace-bootstrap-secret': proof });
      expect(refused.status, `proof ${JSON.stringify(proof)}`).toBe(401);
      expect((await readJson(refused)).error).toMatchObject({ code: 'workspace_create_bootstrap_secret_invalid' });
    }
    expect(harness.controlPlane.invocations).toHaveLength(0);
    expect(harness.logs.filter((entry) => entry.event === 'http.request')).toHaveLength(5);
    // The proof: the create reaches the key's actor with the header unchanged, so the actor's engine checks it too.
    const proven = await create({ 'x-workspace-bootstrap-secret': secret });
    expect(proven.status).toBe(201);
    const [invocation] = harness.controlPlane.invocations;
    expect(invocation).toMatchObject({ method: 'create', actorId: await deriveKeyedWorkspaceId(secret, key) });
    const forwarded = (invocation.args[0] as ActorHttpRequest).headers;
    expect(forwarded).toContainEqual(['x-workspace-bootstrap-secret', secret]);
    expect(forwarded).toContainEqual(['idempotency-key', key]);
    expect(JSON.stringify(harness.logs)).not.toContain(secret);
    // The gate is for keyed creates: an unkeyed create needs no proof, and an owner-keyed create
    // (an ar_ws_ bearer) is authenticated through the owner's actor instead.
    const unkeyed = await fetch(`${harness.baseUrl}/v1/workspaces`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'team' }) });
    expect(unkeyed.status).toBe(201);
    const owned = await create({ authorization: `Bearer ${await harness.credential(OTHER_WORKSPACE_ID, 'workspace')}` });
    expect(owned.status).toBe(201);
    expect(harness.controlPlane.invocations.slice(-2).map((call) => [call.method, call.actorId])).toEqual([
      ['handle', OTHER_WORKSPACE_ID],
      ['create', await deriveKeyedWorkspaceId(secret, key, OTHER_WORKSPACE_ID)],
    ]);
  });

  it('gates a keyed create with any bearer other than an ar_ws_ credential, so no actor is activated for one the engine would refuse', async () => {
    const secret = 'bootstrap-secret-0123456789abcdef';
    harness = await startHarness({ workspace: echoWorkspace, env: { RELAYCAST_WORKSPACE_BOOTSTRAP_SECRET: secret, RELAYCAST_WORKSPACE_BOOTSTRAP_PROOF_REQUIRED: 'true' } });
    const key = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const create = (headers: Record<string, string>) => fetch(`${harness!.baseUrl}/v1/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': key, ...headers },
      body: JSON.stringify({ name: 'team' }),
    });
    const bearers = ['Bearer junk', `Bearer at_live_${'0'.repeat(32)}`, `Bearer ${await harness.credential(OTHER_WORKSPACE_ID, 'agent')}`, 'Basic dXNlcjpwYXNz'];
    // Without the proof: the engine's answer, before any actor call (the engine's own 401 would come after the key's actor was activated).
    for (const authorization of bearers) {
      const refused = await create({ authorization });
      expect(refused.status, authorization.slice(0, 12)).toBe(401);
      expect((await readJson(refused)).error).toMatchObject({ code: 'workspace_create_bootstrap_secret_invalid' });
    }
    expect(harness.controlPlane.invocations).toHaveLength(0);
    // With the proof: the create goes to the anonymous key's actor with the bearer as sent, and the engine answers the bearer itself.
    for (const authorization of bearers) {
      const admitted = await create({ authorization, 'x-workspace-bootstrap-secret': secret });
      expect(admitted.status).toBe(201);
      const call = harness.controlPlane.invocations.at(-1)!;
      expect(call).toMatchObject({ method: 'create', actorId: await deriveKeyedWorkspaceId(secret, key) });
      const forwarded = (call.args[0] as ActorHttpRequest).headers;
      expect(forwarded).toContainEqual(['authorization', authorization]);
      expect(forwarded.filter(([name]) => name === 'x-workspace-bootstrap-secret')).toEqual([['x-workspace-bootstrap-secret', secret]]);
    }
    expect(harness.controlPlane.invocations).toHaveLength(bearers.length);
    // The owner path is unchanged: an ar_ws_ bearer needs no proof here; it is verified through the owner's actor.
    const owned = await create({ authorization: `Bearer ${await harness.credential(OTHER_WORKSPACE_ID, 'workspace')}` });
    expect(owned.status).toBe(201);
    expect(harness.controlPlane.invocations.slice(-2).map((call) => [call.method, call.actorId])).toEqual([
      ['handle', OTHER_WORKSPACE_ID],
      ['create', await deriveKeyedWorkspaceId(secret, key, OTHER_WORKSPACE_ID)],
    ]);
    // An ar_ws_ bearer this keyring did not tag is refused before any actor call, as before.
    const forged = await create({ authorization: `Bearer ${await foreignCredential(OTHER_WORKSPACE_ID, 'workspace')}` });
    expect(forged.status).toBe(401);
    expect((await readJson(forged)).error).toMatchObject({ code: 'unauthorized' });
    expect(harness.controlPlane.invocations).toHaveLength(bearers.length + 2);
  });

  it('proves the secret itself for an owner-keyed create when the deployment requires proof, in place of anything the client sent', async () => {
    const secret = 'bootstrap-secret-0123456789abcdef';
    harness = await startHarness({ workspace: echoWorkspace, env: { RELAYCAST_WORKSPACE_BOOTSTRAP_SECRET: secret, RELAYCAST_WORKSPACE_BOOTSTRAP_PROOF_REQUIRED: 'true' } });
    const key = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const owner = await harness.credential(OTHER_WORKSPACE_ID, 'workspace');
    const create = (headers: Record<string, string> = {}) => fetch(`${harness!.baseUrl}/v1/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': key, authorization: `Bearer ${owner}`, ...headers },
      body: JSON.stringify({ name: 'team' }),
    });
    const proofHeaders = (call: { args: unknown[] }) => (call.args[0] as ActorHttpRequest).headers.filter(([name]) => name === 'x-workspace-bootstrap-secret');
    // The bearer is checked in the owner's actor and dropped; the child sees an anonymous keyed create, so the gateway's proof travels with it.
    const created = await create();
    expect(created.status).toBe(201);
    // A replay: the same owner and key reach the same actor, with the proof again.
    const replayed = await create();
    expect(replayed.status).toBe(201);
    // A client-supplied header is replaced, not forwarded.
    const bogus = await create({ 'x-workspace-bootstrap-secret': 'not-the-configured-secret' });
    expect(bogus.status).toBe(201);
    const childId = await deriveKeyedWorkspaceId(secret, key, OTHER_WORKSPACE_ID);
    expect(harness.controlPlane.invocations.map((call) => [call.method, call.actorId])).toEqual([
      ['handle', OTHER_WORKSPACE_ID], ['create', childId],
      ['handle', OTHER_WORKSPACE_ID], ['create', childId],
      ['handle', OTHER_WORKSPACE_ID], ['create', childId],
    ]);
    for (const call of harness.controlPlane.invocations.filter((invocation) => invocation.method === 'create')) {
      expect(proofHeaders(call)).toEqual([['x-workspace-bootstrap-secret', secret]]);
      expect((call.args[0] as ActorHttpRequest).headers.map(([name]) => name)).not.toContain('authorization');
    }
    expect(JSON.stringify(harness.logs)).not.toContain(secret);
  });

  it('treats a blank Authorization header as absent: the proof gate applies to the keyed create', async () => {
    const secret = 'bootstrap-secret-0123456789abcdef';
    harness = await startHarness({ workspace: echoWorkspace, env: { RELAYCAST_WORKSPACE_BOOTSTRAP_SECRET: secret, RELAYCAST_WORKSPACE_BOOTSTRAP_PROOF_REQUIRED: 'true' } });
    // `fetch` normalizes header values, so the whitespace-only case goes through node:http as is.
    const create = (authorization: string, proof?: string) => new Promise<{ status: number; body: string }>((resolve, reject) => {
      const url = new URL(`${harness!.baseUrl}/v1/workspaces`);
      const req = request({
        host: url.hostname,
        port: url.port,
        path: url.pathname,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          authorization,
          ...(proof === undefined ? {} : { 'x-workspace-bootstrap-secret': proof }),
        },
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      });
      req.on('error', reject);
      req.end(JSON.stringify({ name: 'team' }));
    });
    for (const authorization of ['', '   ']) {
      const refused = await create(authorization);
      expect(refused.status, JSON.stringify(authorization)).toBe(401);
      expect(JSON.parse(refused.body).error).toMatchObject({ code: 'workspace_create_bootstrap_secret_invalid' });
    }
    expect(harness.controlPlane.invocations).toHaveLength(0);
    // With the proof it passes the gate and reaches the key's actor, whose engine answers the blank header itself.
    expect((await create('', secret)).status).toBe(201);
    expect(harness.controlPlane.invocations).toHaveLength(1);
    expect(harness.controlPlane.invocations[0]).toMatchObject({ method: 'create', actorId: await deriveKeyedWorkspaceId(secret, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa') });
  });

  it('asks no proof when the deployment does not require one, and fails a keyed create closed before any proof when it has no secret', async () => {
    const secret = 'bootstrap-secret-0123456789abcdef';
    harness = await startHarness({ workspace: echoWorkspace, env: { RELAYCAST_WORKSPACE_BOOTSTRAP_SECRET: secret } });
    const create = (base: string, headers: Record<string, string> = {}) => fetch(`${base}/v1/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', ...headers },
      body: JSON.stringify({ name: 'team' }),
    });
    expect((await create(harness.baseUrl)).status).toBe(201);
    // A proof that happens to be sent travels to the actor as any header does.
    expect((await create(harness.baseUrl, { 'x-workspace-bootstrap-secret': 'whatever' })).status).toBe(201);
    expect((harness.controlPlane.invocations[1].args[0] as ActorHttpRequest).headers).toContainEqual(['x-workspace-bootstrap-secret', 'whatever']);

    const unconfigured = await startHarness({ workspace: echoWorkspace, env: { RELAYCAST_WORKSPACE_BOOTSTRAP_PROOF_REQUIRED: 'true' } });
    try {
      const closed = await create(unconfigured.baseUrl, { 'x-workspace-bootstrap-secret': secret });
      expect(closed.status).toBe(503);
      expect((await readJson(closed)).error).toMatchObject({ code: 'workspace_create_idempotency_unavailable' });
      expect(unconfigured.controlPlane.invocations).toHaveLength(0);
    } finally {
      await unconfigured.close();
    }
  });

  it('answers 400 for a Host header the URL parser refuses, on requests and upgrades alike', async () => {
    harness = await startHarness({ workspace: echoWorkspace });
    const port = Number(new URL(harness.baseUrl).port);
    const raw = (headers: Record<string, string>) => new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path: '/v1/channels', method: 'GET', setHost: false, headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      });
      req.on('error', reject);
      req.end();
    });
    const plain = await raw({ host: 'x:bad', authorization: `Bearer ${await harness.credential()}` });
    expect(plain.status).toBe(400);
    expect(JSON.parse(plain.body)).toMatchObject({ ok: false, error: { code: 'invalid_request' } });
    const upgrade = await raw({ host: 'x:bad', connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' });
    expect(upgrade.status).toBe(400);
    // The gateway is still serving.
    expect((await fetch(`${harness.baseUrl}/healthz`)).status).toBe(200);
    expect(harness.controlPlane.invocations).toHaveLength(0);
  });

  it("sends the gateway's CORS headers once, even when the actor's response carries the engine's copy", async () => {
    const corsWorkspace = (id: string): FakeWorkspace => ({
      handle: () => jsonResponse(200, { ok: true, data: { workspace_id: id } }, [
        ['access-control-allow-origin', '*'],
        ['access-control-expose-headers', 'X-Request-Id'],
        ['x-custom', 'a'],
        ['x-custom', 'b'],
      ]),
    });
    harness = await startHarness({ workspace: corsWorkspace });
    const response = await fetch(`${harness.baseUrl}/v1/channels`, { headers: { authorization: `Bearer ${await harness.credential()}` } });
    expect(response.status).toBe(200);
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
    expect(response.headers.get('access-control-expose-headers')).toBe('X-Request-Id');
    expect(response.headers.get('x-custom')).toBe('a, b');
  });

  it('answers 502 workspace_unavailable when the actor call fails, without leaking the control plane', async () => {
    harness = await startHarness({ workspace: echoWorkspace, controlPlane: { secret: 'plane-secret' }, env: { DURABLE_ACTORS_SECRET: 'wrong-secret' } });
    const response = await fetch(`${harness.baseUrl}/v1/agents`, { headers: { authorization: `Bearer ${await harness.credential()}` } });
    expect(response.status).toBe(502);
    const text = await response.text();
    expect(JSON.parse(text).error).toEqual({ code: 'workspace_unavailable', message: 'The workspace could not be reached; retry' });
    expect(text).not.toContain('127.0.0.1');
    expect(JSON.stringify(harness.logs)).not.toContain('wrong-secret');
    expect(harness.logs.find((entry) => entry.event === 'actor.call_failed')).toMatchObject({ code: 'unauthenticated' });
  });

  it('retries a not_executed outcome once and sends the control plane credential', async () => {
    harness = await startHarness({ workspace: echoWorkspace, controlPlane: { secret: 'plane-secret' }, env: { DURABLE_ACTORS_SECRET: 'plane-secret' } });
    let attempts = 0;
    harness.controlPlane.interceptInvoke = () => (attempts++ === 0 ? { status: 200, body: { outcome: { type: 'not_executed', reason: 'host_unavailable' } } } : undefined);
    const response = await fetch(`${harness.baseUrl}/v1/agents`, { headers: { authorization: `Bearer ${await harness.credential()}` } });
    expect(response.status).toBe(200);
    expect(attempts).toBe(2);
    expect(harness.controlPlane.invocations[0].headers.authorization).toBe('Bearer plane-secret');
  });

  it('treats a malformed actor result as unavailable', async () => {
    harness = await startHarness({ workspace: echoWorkspace });
    harness.controlPlane.interceptInvoke = () => ({ status: 200, body: { outcome: { type: 'completed', result: { nope: true } } } });
    const response = await fetch(`${harness.baseUrl}/v1/agents`, { headers: { authorization: `Bearer ${await harness.credential()}` } });
    expect(response.status).toBe(502);
  });
});
