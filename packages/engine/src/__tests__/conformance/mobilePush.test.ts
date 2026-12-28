import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { inspect } from 'node:util';
import { DrizzleQueryError, eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createNodeRuntimeWithDb } from '../../adapters/node/index.js';
import { OwnerInboxDispatcher } from '../../adapters/node/ownerInboxDispatcher.js';
import { DurableEventQueue } from '../../adapters/node/event-queue.js';
import * as sqlx from '../../db/sqlx.js';
import {
  agents, mobilePushDevices, ownerInboxAlertCredentials, ownerInboxAlertDeliveries, ownerInboxAlerts, ownerInboxAlertScopes,
} from '../../db/tables.js';
import { deliverOwnerInboxAlert, OWNER_INBOX_HOURLY_LIMIT, OWNER_INBOX_MAX_ATTEMPTS, pruneOwnerInboxAlerts } from '../../engine/ownerInboxAlert.js';
import * as ownerInbox from '../../engine/ownerInboxAlert.js';
import * as mobilePushDevice from '../../engine/mobilePushDevice.js';
import { exceedsAtomicDeleteSize } from '../../engine/workspaceDrain.js';
import { createEngine } from '../../engine.js';
import { sha256Hex } from '../../lib/crypto.js';
import type { ApnsOutcome } from '../../ports/mobilePush.js';
import { FakeApns } from '../fixtures/fakeApns.js';
import { createWorkspace, makeNodeStack, registerAgent, type TestStack } from './harness.js';

const ALPHA = 'com.agentworkforce.relayipad.alpha';
const STANDARD = 'com.agentworkforce.relayipad';
const TOKEN = 'a1'.repeat(32);
const OTHER = 'b2'.repeat(32);
const inSeconds = (seconds: number) => new Date(Date.now() + seconds * 1000);
const epochIn = (seconds: number) => Math.floor(Date.now() / 1000) + seconds;

describe('mobile push', () => {
  let apns: FakeApns;
  let stack: TestStack;
  beforeEach(async () => {
    apns = await FakeApns.start();
    stack = makeNodeStack({ apns: apns.config() });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(async () => {
    await stack.runtime.ownerInbox?.poll();
    await stack.close();
    vi.restoreAllMocks();
    await apns.close();
  });

  const db = () => stack.runtime.deps.db;
  const call = (method: string, path: string, token?: string, body?: unknown) => stack.app.request(path, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
  const code = async (response: Response) => [response.status, ((await response.json()) as { error?: { code: string } }).error?.code];
  const device = (overrides = {}) => ({ device_token: TOKEN, environment: 'production', apns_topic: ALPHA, ...overrides });

  async function seed() {
    const ws = await createWorkspace(stack.app, `push-${randomBytes(4).toString('hex')}`);
    const response = await call('POST', '/v1/agents', ws.workspaceKey, { name: 'ada', type: 'human' });
    const ada = ((await response.json()) as { data: { id: string; token: string } }).data;
    return { ws, ada };
  }

  /** What the operator provisions (docs/mobile-push.md). */
  async function provision(workspaceId: string, recipientId: string, expiresAt = inSeconds(86_400 * 30)) {
    const scopeId = `scope_${randomBytes(6).toString('hex')}`;
    const credential = `oia_live_${randomBytes(32).toString('base64url')}`;
    await db().insert(ownerInboxAlertScopes).values({ id: scopeId, workspaceId, recipientId, authorityRef: 'test', expiresAt });
    await db().insert(ownerInboxAlertCredentials).values({ tokenHash: await sha256Hex(credential), scopeId, expiresAt });
    return { scopeId, credential };
  }

  const hint = (overrides = {}) => ({ idempotency_key: 'outbox-1', request_id: 'apq_example', expires_at: epochIn(3600), ...overrides });
  const post = (credential: string | undefined, body: unknown) => call('POST', '/v1/notifications/owner-inbox', credential, body);
  const poll = () => stack.runtime.ownerInbox!.poll();
  const deliveries = () => db().select().from(ownerInboxAlertDeliveries);
  const makeDue = () => db().update(ownerInboxAlertDeliveries).set({ leaseUntil: new Date(0) });

  describe('device registration', () => {
    it('registers, renews, moves and unregisters exactly the device described', async () => {
      const { ws, ada } = await seed();
      const registered = await call('PUT', '/v1/mobile/push-device', ada.token, device());
      expect([registered.status, await registered.json()]).toEqual([200, { ok: true, data: { registered: true } }]);
      expect(registered.headers.get('cache-control')).toBe('no-store');
      const [first] = await db().select().from(mobilePushDevices);
      expect(first).toMatchObject({ deviceToken: TOKEN, workspaceId: ws.workspaceId, agentId: ada.id, environment: 'production', apnsTopic: ALPHA });

      await call('PUT', '/v1/mobile/push-device', ada.token, device());
      const [renewed] = await db().select().from(mobilePushDevices);
      expect(renewed!.registrationGeneration).not.toBe(first!.registrationGeneration);

      const other = await seed();
      await call('DELETE', '/v1/mobile/push-device', other.ada.token, device());
      expect(await db().select().from(mobilePushDevices)).toHaveLength(1);
      await call('DELETE', '/v1/mobile/push-device', ada.token, device({ apns_topic: STANDARD }));
      expect(await db().select().from(mobilePushDevices)).toHaveLength(1);

      await call('PUT', '/v1/mobile/push-device', other.ada.token, device());
      expect(await db().select().from(mobilePushDevices)).toMatchObject([{ workspaceId: other.ws.workspaceId, agentId: other.ada.id }]);
      const removed = await call('DELETE', '/v1/mobile/push-device', other.ada.token, device());
      expect(await removed.json()).toEqual({ ok: true, data: { registered: false } });
      expect(await db().select().from(mobilePushDevices)).toEqual([]);
    });

    it('defaults to the standard app topic', async () => {
      const { ada } = await seed();
      await call('PUT', '/v1/mobile/push-device', ada.token, { device_token: TOKEN, environment: 'sandbox' });
      expect(await db().select().from(mobilePushDevices)).toMatchObject([{ apnsTopic: STANDARD, environment: 'sandbox' }]);
    });

    it('keeps the device token out of logs when a registration query fails', async () => {
      const { ada } = await seed();
      const detail = new Error(`Failed row contains ${TOKEN}`);
      const cause = new Error('Database rejected registration', { cause: detail });
      const error = new DrizzleQueryError('insert into mobile_push_devices values ($1, ...)', [TOKEN], cause);
      vi.spyOn(mobilePushDevice, 'registerPushDevice').mockRejectedValueOnce(error);

      const response = await call('PUT', '/v1/mobile/push-device', ada.token, device());

      expect(response.status).toBe(500);
      expect(await response.text()).not.toContain(TOKEN);
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining('Unhandled request error'),
        expect.objectContaining({ error_message: 'Failed to register APNs device' }),
      );
      expect(inspect([vi.mocked(console.error).mock.calls, vi.mocked(console.warn).mock.calls], { depth: null }))
        .not.toContain(TOKEN);
    });

    it('refuses other methods, callers and bodies', async () => {
      const { ws, ada } = await seed();
      const bot = await registerAgent(stack.app, ws.workspaceKey, 'bot');
      const path = '/v1/mobile/push-device';
      expect(await code(await call('GET', path))).toEqual([405, 'method_not_allowed']);
      expect((await call('PUT', path, undefined, device())).status).toBe(401);
      expect((await call('PUT', path, ws.workspaceKey, device())).status).toBe(401);
      expect(await code(await call('PUT', path, bot.token, device()))).toEqual([403, 'mobile_agent_required']);
      expect(await code(await call('PUT', path, ada.token, '{'))).toEqual([400, 'invalid_json']);
      expect(await code(await call('PUT', path, ada.token, 'x'.repeat(4097)))).toEqual([413, 'body_too_large']);
      for (const bad of [{ device_token: 'XYZ' }, { environment: 'dev' }, { apns_topic: 'com.example.other' }]) {
        expect(await code(await call('PUT', path, ada.token, device(bad)))).toEqual([400, 'invalid_device']);
      }
      expect(await db().select().from(mobilePushDevices)).toEqual([]);
    });
  });

  describe('owner inbox alerts', () => {
    it('pushes fixed text to each of the recipient\'s devices at its own topic, once per hint', async () => {
      const { ws, ada } = await seed();
      const { credential } = await provision(ws.workspaceId, ada.id);
      await call('PUT', '/v1/mobile/push-device', ada.token, device());
      await call('PUT', '/v1/mobile/push-device', ada.token, device({ device_token: OTHER, apns_topic: STANDARD }));
      const other = await seed();
      await call('PUT', '/v1/mobile/push-device', other.ada.token, device({ device_token: 'c3'.repeat(32) }));

      const body = hint();
      const accepted = await post(credential, body);
      expect([accepted.status, await accepted.json()]).toEqual([202, { ok: true, data: { accepted: true } }]);
      await poll();
      const [alert] = await db().select().from(ownerInboxAlerts);
      expect(apns.requests.map((r) => [r.deviceToken, r.headers['apns-topic']]).sort()).toEqual([[TOKEN, ALPHA], [OTHER, STANDARD]]);
      for (const request of apns.requests) {
        expect(request.headers).toMatchObject({ 'apns-collapse-id': alert!.id, 'apns-expiration': String(body.expires_at) });
        expect(request.body).toEqual({
          aps: { alert: { title: 'Needs your input', body: 'An agent is waiting for you in Agent Relay.' }, sound: 'default' },
          owner_inbox: { version: 1, notification_id: alert!.id },
        });
      }
      expect((await deliveries()).map((d) => d.status)).toEqual(['delivered', 'delivered']);

      expect((await post(credential, body)).status).toBe(202);
      await poll();
      expect(apns.requests).toHaveLength(2);
      expect(await code(await post(credential, { ...body, request_id: 'huq_other' }))).toEqual([409, 'idempotency_conflict']);
    });

    it('accepts concurrent copies of each hint and keeps one receipt per key', async () => {
      const { ws, ada } = await seed();
      const { credential } = await provision(ws.workspaceId, ada.id);

      for (let i = 0; i < 5; i += 1) {
        const body = hint({ idempotency_key: `concurrent-${i}` });
        const copies = await Promise.all(Array.from({ length: 10 }, () => post(credential, body)));
        expect(copies.map((response) => response.status)).toEqual(Array<number>(10).fill(202));
      }

      expect(await db().select().from(ownerInboxAlerts)).toHaveLength(5);
    });

    it('accepts only its own live credential', async () => {
      const { ws, ada } = await seed();
      const { scopeId, credential } = await provision(ws.workspaceId, ada.id);
      expect(await code(await call('GET', '/v1/notifications/owner-inbox'))).toEqual([405, 'method_not_allowed']);
      for (const token of [undefined, ws.workspaceKey, ada.token, `oia_live_${'x'.repeat(43)}`]) {
        expect(await code(await post(token, hint()))).toEqual([401, 'unauthorized']);
      }
      // The credential opens nothing else.
      expect((await call('GET', '/v1/agents', credential)).status).toBe(401);

      await db().update(agents).set({ status: 'released' }).where(eq(agents.id, ada.id));
      expect(await code(await post(credential, hint()))).toEqual([403, 'scope_unavailable']);
      await db().update(agents).set({ status: 'active', type: 'agent' }).where(eq(agents.id, ada.id));
      expect(await code(await post(credential, hint()))).toEqual([403, 'scope_unavailable']);
      await db().update(agents).set({ type: 'human' }).where(eq(agents.id, ada.id));
      await db().update(ownerInboxAlertScopes).set({ revokedAt: new Date() }).where(eq(ownerInboxAlertScopes.id, scopeId));
      expect(await code(await post(credential, hint()))).toEqual([403, 'scope_unavailable']);
      await db().update(ownerInboxAlertScopes).set({ revokedAt: null });
      await db().update(ownerInboxAlertCredentials).set({ revokedAt: new Date() });
      expect(await code(await post(credential, hint()))).toEqual([401, 'unauthorized']);
      await db().update(ownerInboxAlertCredentials).set({ revokedAt: null, expiresAt: inSeconds(-5) });
      expect(await code(await post(credential, hint()))).toEqual([401, 'unauthorized']);
      expect(await db().select().from(ownerInboxAlerts)).toEqual([]);
    });

    it('refuses malformed, oversized and out-of-range hints', async () => {
      const { ws, ada } = await seed();
      const { credential } = await provision(ws.workspaceId, ada.id, inSeconds(7200));
      for (const bad of ['{', { ...hint(), text: 'hi' }, hint({ request_id: 'other_1' }), hint({ idempotency_key: 'a b' })]) {
        expect(await code(await post(credential, bad))).toEqual([400, 'invalid_hint']);
      }
      expect(await code(await post(credential, 'x'.repeat(2049)))).toEqual([413, 'body_too_large']);
      for (const seconds of [-1, 7300, 90_000]) {
        expect(await code(await post(credential, hint({ expires_at: epochIn(seconds) })))).toEqual([400, 'invalid_expiry']);
      }
    });

    it('caps new alerts per scope per hour but still accepts a retry', async () => {
      const { ws, ada } = await seed();
      const { scopeId, credential } = await provision(ws.workspaceId, ada.id);
      const first = hint();
      await post(credential, first);
      const rows = Array.from({ length: OWNER_INBOX_HOURLY_LIMIT - 2 }, (_, i) => ({
        id: `fill-${i}`, scopeId, idempotencyKey: `fill-${i}`, requestId: 'apq_fill', expiresAt: inSeconds(60), plannedAt: new Date(),
      }));
      for (let i = 0; i < rows.length; i += 3000) await db().insert(ownerInboxAlerts).values(rows.slice(i, i + 3000));
      const contenders = await Promise.all(['last-a', 'last-b'].map((idempotency_key) =>
        post(credential, hint({ idempotency_key }))));
      expect(contenders.map((response) => response.status).sort()).toEqual([202, 429]);
      expect(await code(contenders.find((response) => response.status === 429)!)).toEqual([429, 'not_accepted']);
      expect((await post(credential, first)).status).toBe(202);
    });

    it('reports background database errors without their query parameters or causes', async () => {
      const { ws, ada } = await seed();
      const { scopeId } = await provision(ws.workspaceId, ada.id);
      await db().insert(ownerInboxAlerts).values({
        id: 'unsafe-error', scopeId, idempotencyKey: 'unsafe-error', requestId: 'apq_error', expiresAt: inSeconds(60),
      });
      const error = new DrizzleQueryError('insert into owner_inbox_alert_deliveries values ($1, ...)', [TOKEN],
        new Error('Driver rejected insert', { cause: new Error(`Failed row contains ${TOKEN}`) }));
      vi.spyOn(ownerInbox, 'deliverOwnerInboxAlert').mockRejectedValueOnce(error);
      const onError = vi.fn();
      const dispatcher = new OwnerInboxDispatcher(db(), async () => ({ result: 'delivered' }), () => {}, onError);

      await dispatcher.poll();

      expect(onError).toHaveBeenCalledWith(new Error('Owner inbox dispatch failed'), { source: 'node.owner_inbox', op: 'poll' });
      expect(inspect(onError.mock.calls, { depth: null })).not.toContain(TOKEN);
    });

    it('checks credential revocation both when planning and before retrying an APNs delivery', async () => {
      const { ws, ada } = await seed();
      const { credential } = await provision(ws.workspaceId, ada.id);
      const path = '/v1/agents/ada/device-tokens';
      const minted = await call('POST', path, ws.workspaceKey, {
        agent_id: ada.id, device: { id: 'phone', name: 'Phone', kind: 'desktop' },
      });
      expect(minted.status).toBe(201);
      const { data: { token } } = await minted.json() as { data: { token: string } };
      expect((await call('PUT', '/v1/mobile/push-device', token, device())).status).toBe(200);
      apns.respond = () => ({ status: 503, reason: 'ServiceUnavailable' });
      expect((await post(credential, hint())).status).toBe(202);
      await poll();
      expect(apns.requests).toHaveLength(1);

      const revoked = await call('DELETE', `${path}/phone`, ws.workspaceKey);
      expect(revoked.status).toBe(200);
      await makeDue();
      await poll();
      expect((await deliveries())[0]?.status).toBe('dropped');
      await post(credential, hint({ idempotency_key: 'after-revocation' }));
      await poll();
      expect(apns.requests).toHaveLength(1);
      expect(await deliveries()).toHaveLength(1);
    });

    it('answers 503 without an APNs key, while devices can still register', async () => {
      const keyless = createEngine({ ...stack.runtime.deps, mobilePush: {} });
      const { ada } = await seed();
      const request = (method: string, path: string, body: unknown) => keyless.request(path, {
        method, headers: { authorization: `Bearer ${ada.token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      expect(await code(await request('POST', '/v1/notifications/owner-inbox', hint()))).toEqual([503, 'owner_inbox_unavailable']);
      expect((await request('PUT', '/v1/mobile/push-device', device())).status).toBe(200);
      const none = createEngine({ ...stack.runtime.deps, mobilePush: undefined });
      expect((await none.request('/v1/mobile/push-device')).status).toBe(404);
    });

    it('retries only the undelivered device, with backoff, until it is delivered', async () => {
      const { ws, ada } = await seed();
      const { credential } = await provision(ws.workspaceId, ada.id);
      await call('PUT', '/v1/mobile/push-device', ada.token, device());
      await call('PUT', '/v1/mobile/push-device', ada.token, device({ device_token: OTHER }));
      apns.respond = (r) => (r.deviceToken === OTHER ? { status: 403, reason: 'BadEnvironmentKeyInToken' } : { status: 200 });
      await post(credential, hint());
      await poll();
      const waiting = (await deliveries()).find((d) => d.deviceToken === OTHER)!;
      expect(waiting).toMatchObject({ status: 'pending', attempts: 1 });
      expect(waiting.leaseUntil.getTime()).toBeGreaterThan(Date.now());
      expect(console.error).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ reason: expect.stringContaining('TESTKEY001'), retrying: true }));
      expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(OTHER);
      // A configuration error keeps the registration.
      expect(await db().select().from(mobilePushDevices)).toHaveLength(2);

      await poll();
      expect(apns.requests).toHaveLength(2);
      apns.respond = () => ({ status: 200 });
      await makeDue();
      await poll();
      expect(apns.requests.map((r) => r.deviceToken).filter((t) => t === TOKEN)).toHaveLength(1);
      expect((await deliveries()).map((d) => d.status)).toEqual(['delivered', 'delivered']);
    });

    it('gives up after the last attempt', async () => {
      const { ws, ada } = await seed();
      const { credential } = await provision(ws.workspaceId, ada.id);
      await call('PUT', '/v1/mobile/push-device', ada.token, device());
      apns.respond = () => ({ status: 503, reason: 'ServiceUnavailable' });
      await post(credential, hint());
      await poll();
      for (let i = 0; i < OWNER_INBOX_MAX_ATTEMPTS + 2; i += 1) { await makeDue(); await poll(); }
      expect(apns.requests).toHaveLength(OWNER_INBOX_MAX_ATTEMPTS);
      expect(await deliveries()).toMatchObject([{ status: 'dropped', attempts: OWNER_INBOX_MAX_ATTEMPTS }]);
    });

    it('backs off a full batch when the application clock is behind the database', async () => {
      const { ws, ada } = await seed();
      const { scopeId } = await provision(ws.workspaceId, ada.id);
      await call('PUT', '/v1/mobile/push-device', ada.token, device());
      const [registered] = await db().select().from(mobilePushDevices);
      const ids = Array.from({ length: 5 }, (_, i) => `waiting-${i}`);
      await db().insert(ownerInboxAlerts).values(ids.map((id) => ({
        id, scopeId, idempotencyKey: id, requestId: 'apq_waiting', expiresAt: inSeconds(600), plannedAt: inSeconds(-30),
      })));
      await db().insert(ownerInboxAlertDeliveries).values(ids.map((alertId) => ({
        alertId, deviceToken: TOKEN, environment: 'production', apnsTopic: ALPHA,
        deviceGeneration: registered!.registrationGeneration, attempts: 4, leaseUntil: inSeconds(-10),
      })));

      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() - 120_000);
      const scan = ownerInbox.dueOwnerInboxAlerts;
      let scans = 0;
      const due = vi.spyOn(ownerInbox, 'dueOwnerInboxAlerts').mockImplementation((...args) => {
        // Bound the test even if a regression keeps returning the same batch.
        if (++scans > 2) throw new Error('Dispatcher did not back off');
        return scan(...args);
      });
      const send = vi.fn(async (): Promise<ApnsOutcome> => ({ result: 'retry', reason: 'test retry' }));
      const onError = vi.fn();
      const dispatcher = new OwnerInboxDispatcher(db(), send, () => {}, onError);

      try {
        await dispatcher.poll();
      } finally {
        due.mockRestore();
        clock.mockRestore();
      }

      expect(onError).not.toHaveBeenCalled();
      expect(send).toHaveBeenCalledTimes(5);
      expect(await scan(db(), 5)).toEqual([]);
      expect(await deliveries()).toMatchObject(ids.map(() => ({ status: 'pending', attempts: 5 })));
    });

    it('removes a dead registration, but not one renewed while the push was in flight', async () => {
      const { ws, ada } = await seed();
      const { credential } = await provision(ws.workspaceId, ada.id);
      await call('PUT', '/v1/mobile/push-device', ada.token, device());
      apns.respond = async () => {
        await call('PUT', '/v1/mobile/push-device', ada.token, device());
        return { status: 410, reason: 'Unregistered' };
      };
      await post(credential, hint());
      await poll();
      expect(await deliveries()).toMatchObject([{ status: 'dropped' }]);
      expect(await db().select().from(mobilePushDevices)).toHaveLength(1);
      apns.respond = () => ({ status: 410, reason: 'Unregistered' });
      await post(credential, hint({ idempotency_key: 'outbox-2' }));
      await poll();
      expect(await db().select().from(mobilePushDevices)).toEqual([]);
    });

    it('drops pending deliveries once the grant is revoked, the device re-registers or the alert expires', async () => {
      const { ws, ada } = await seed();
      const { scopeId, credential } = await provision(ws.workspaceId, ada.id);
      apns.respond = () => ({ status: 503, reason: 'ServiceUnavailable' });
      const attempt = async (key: string, change: () => Promise<unknown>) => {
        await call('PUT', '/v1/mobile/push-device', ada.token, device());
        await post(credential, hint({ idempotency_key: key }));
        await poll();
        const sent = apns.requests.length;
        await change();
        await makeDue();
        await poll();
        expect(apns.requests).toHaveLength(sent);
      };
      await attempt('renewed', () => call('PUT', '/v1/mobile/push-device', ada.token, device()) as Promise<unknown>);
      await attempt('expired', async () => { await db().update(ownerInboxAlerts).set({ expiresAt: inSeconds(-5) }); });
      await attempt('revoked', async () => {
        await db().update(ownerInboxAlertScopes).set({ revokedAt: new Date() }).where(eq(ownerInboxAlertScopes.id, scopeId));
      });
      const [revoked] = await db().select({ status: ownerInboxAlertDeliveries.status }).from(ownerInboxAlertDeliveries)
        .innerJoin(ownerInboxAlerts, eq(ownerInboxAlerts.id, ownerInboxAlertDeliveries.alertId))
        .where(eq(ownerInboxAlerts.idempotencyKey, 'revoked'));
      expect(revoked).toEqual({ status: 'dropped' });
    });

    it('sends once when two processes deliver the same alert together', async () => {
      const { ws, ada } = await seed();
      const { scopeId } = await provision(ws.workspaceId, ada.id);
      await call('PUT', '/v1/mobile/push-device', ada.token, device());
      await db().insert(ownerInboxAlerts).values({ id: 'race', scopeId, idempotencyKey: 'race', requestId: 'apq_r', expiresAt: inSeconds(600) });
      const sent: string[] = [];
      const send = async (n: { deviceToken: string }): Promise<ApnsOutcome> => {
        sent.push(n.deviceToken);
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { result: 'delivered' };
      };
      await Promise.all([1, 2, 3].map(() => deliverOwnerInboxAlert(db(), 'race', send, () => {})));
      await deliverOwnerInboxAlert(db(), 'race', send, () => {});
      expect(sent).toEqual([TOKEN]);
    });

    it('never rebinds a scope, and prunes receipts a week after expiry', async () => {
      const { ws, ada } = await seed();
      const { scopeId } = await provision(ws.workspaceId, ada.id);
      const bob = await registerAgent(stack.app, ws.workspaceKey, 'bob');
      await expect((async () => {
        await db().update(ownerInboxAlertScopes).set({ recipientId: bob.agentId }).where(eq(ownerInboxAlertScopes.id, scopeId));
      })()).rejects.toThrow();
      expect(await db().select().from(ownerInboxAlertScopes)).toMatchObject([{ recipientId: ada.id }]);
      for (const [id, age] of [['old', 8], ['recent', 6]] as const) {
        await db().insert(ownerInboxAlerts).values({ id, scopeId, idempotencyKey: id, requestId: 'apq_p', expiresAt: inSeconds(-86_400 * age) });
        await db().insert(ownerInboxAlertDeliveries).values({
          alertId: id, deviceToken: TOKEN, environment: 'production', apnsTopic: ALPHA, deviceGeneration: 'g', leaseUntil: new Date(0),
        });
      }
      expect(await pruneOwnerInboxAlerts(db())).toBe(false);
      expect((await db().select().from(ownerInboxAlerts)).map((a) => a.id)).toEqual(['recent']);
      expect((await deliveries()).map((d) => d.alertId)).toEqual(['recent']);
    });

    it('prunes with push disabled and includes delivery rows in the bounded workspace count', async () => {
      const { ws, ada } = await seed();
      const { scopeId } = await provision(ws.workspaceId, ada.id);
      await db().insert(ownerInboxAlerts).values({
        id: 'old-disabled', scopeId, idempotencyKey: 'old-disabled', requestId: 'apq_old', expiresAt: inSeconds(-8 * 86_400),
      });
      const rowLimit = 8;
      expect(await exceedsAtomicDeleteSize(db(), ws.workspaceId, rowLimit)).toBe(false);
      await db().insert(ownerInboxAlertDeliveries).values(Array.from({ length: 5 }, (_, i) => ({
        alertId: 'old-disabled', deviceToken: i.toString(16).repeat(64), environment: 'production' as const,
        apnsTopic: ALPHA, deviceGeneration: 'g', leaseUntil: new Date(0),
      })));
      expect(await exceedsAtomicDeleteSize(db(), ws.workspaceId, rowLimit)).toBe(true);
      const keyless = createNodeRuntimeWithDb(db(), {
        baseUrl: 'http://localhost:0', fileDir: tmpdir(),
        eventQueue: { pollIntervalMs: 0 }, ownerInbox: { pollIntervalMs: 0 },
      }, () => {});
      try {
        expect(keyless.deps.mobilePush?.wakeOwnerInbox).toBeUndefined();
        await keyless.ownerInbox!.poll();
        expect(await db().select().from(ownerInboxAlerts)).toEqual([]);
        expect(await deliveries()).toEqual([]);
      } finally {
        await keyless.close();
      }
    });

    it('counts alert scope credentials in the bounded workspace probe', async () => {
      const { ws, ada } = await seed();
      const { scopeId } = await provision(ws.workspaceId, ada.id);
      expect(await exceedsAtomicDeleteSize(db(), ws.workspaceId, 6)).toBe(false);
      await db().insert(ownerInboxAlertCredentials).values(Array.from({ length: 6 }, (_, i) => ({
        scopeId, tokenHash: `old-hash-${i}`, expiresAt: inSeconds(86_400), revokedAt: new Date(),
      })));
      expect(await exceedsAtomicDeleteSize(db(), ws.workspaceId, 6)).toBe(true);
    });

    it('includes wakeups received during pruning in the current pass', async () => {
      const { ws, ada } = await seed();
      const { scopeId } = await provision(ws.workspaceId, ada.id);
      const onError = vi.fn();
      const dispatcher = new OwnerInboxDispatcher(db(), async () => ({ result: 'delivered' }), () => {}, onError);
      vi.spyOn(ownerInbox, 'pruneOwnerInboxAlerts').mockImplementationOnce(async () => {
        await db().insert(ownerInboxAlerts).values({
          id: 'during-prune', scopeId, idempotencyKey: 'during-prune', requestId: 'apq_prune', expiresAt: inSeconds(60),
        });
        void dispatcher.poll();
        return false;
      });
      await dispatcher.poll();
      expect(onError).not.toHaveBeenCalled();
      expect((await db().select().from(ownerInboxAlerts))[0]?.plannedAt).toBeInstanceOf(Date);
    });

    it('fills a batch from indexed due work even when one alert has many devices', async () => {
      const { ws, ada } = await seed();
      const { scopeId } = await provision(ws.workspaceId, ada.id);
      const ids = ['many', 'retry-a', 'retry-b', 'retry-c', 'new', 'finished'];
      await db().insert(ownerInboxAlerts).values(ids.map((id, i) => ({
        id, scopeId, idempotencyKey: id, requestId: 'apq_queue',
        createdAt: inSeconds(i - 10), plannedAt: id === 'new' ? null : new Date(), expiresAt: inSeconds(60),
      })));
      await db().insert(ownerInboxAlertDeliveries).values([
        ...Array.from({ length: 20 }, () => 'many'), 'retry-a', 'retry-b', 'retry-c', 'finished',
      ].map((alertId, i) => ({
        alertId, deviceToken: i.toString(16).padStart(64, '0'), environment: 'production', apnsTopic: ALPHA,
        deviceGeneration: 'g', leaseUntil: new Date(0), status: alertId === 'finished' ? 'delivered' : 'pending',
      })));
      const query = vi.spyOn(sqlx, 'all');
      expect(await ownerInbox.dueOwnerInboxAlerts(db(), 5)).toEqual(ids.slice(0, 5));
      const source = query.mock.calls[0]![1];
      query.mockRestore();
      if (db().engineDialect === 'sqlite') {
        const plan = await sqlx.all(db(), sql`EXPLAIN QUERY PLAN ${source}`);
        expect(JSON.stringify(plan)).toContain('idx_owner_inbox_alerts_unplanned');
        expect(JSON.stringify(plan)).toContain('idx_owner_inbox_deliveries_due');
      }
    });

    it.each(['completed', 'canceled'] as const)('settles a %s APNs send before closing the database', async (outcome) => {
      const { ws, ada } = await seed();
      const { scopeId } = await provision(ws.workspaceId, ada.id);
      await call('PUT', '/v1/mobile/push-device', ada.token, device());
      await db().insert(ownerInboxAlerts).values({
        id: 'shutdown', scopeId, idempotencyKey: 'shutdown', requestId: 'apq_shutdown', expiresAt: inSeconds(60),
      });
      const requested = Promise.withResolvers<void>();
      const respond = Promise.withResolvers<void>();
      apns.respond = () => {
        requested.resolve();
        return outcome === 'canceled' ? 'hang' : respond.promise.then(() => ({ status: 200 }));
      };
      const closeDb = vi.fn();
      const runtime = createNodeRuntimeWithDb(db(), {
        baseUrl: 'http://localhost:0', fileDir: tmpdir(),
        eventQueue: { pollIntervalMs: 0 }, ownerInbox: { pollIntervalMs: 0 }, apns: apns.config(),
      }, closeDb);
      const running = runtime.ownerInbox!.poll();
      try {
        await requested.promise;
        if (outcome === 'canceled') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const closing = runtime.close();
        expect(closeDb).not.toHaveBeenCalled();
        if (outcome === 'canceled') await vi.advanceTimersByTimeAsync(4_000);
        else respond.resolve();
        await closing;
        expect(closeDb).toHaveBeenCalledOnce();
        expect(await deliveries()).toMatchObject([{ status: outcome === 'canceled' ? 'pending' : 'delivered', attempts: 1 }]);
        if (outcome === 'canceled') expect(console.error).toHaveBeenCalledWith(
          expect.stringContaining('owner inbox push not delivered'), expect.objectContaining({ reason: 'APNs request failed: shutdown', retrying: true }),
        );
      } finally {
        vi.useRealTimers();
        respond.resolve();
        await running;
        await runtime.close();
      }
    });

    it('rejects an invalid APNs configuration before starting the webhook poller', () => {
      const start = vi.spyOn(DurableEventQueue.prototype, 'start');
      expect(() => createNodeRuntimeWithDb(db(), {
        baseUrl: 'http://localhost:0', fileDir: tmpdir(), apns: { ...apns.config(), privateKey: 'bad key' },
      }, () => {})).toThrow('not a PEM private key');
      expect(start).not.toHaveBeenCalled();
    });
  });
});
