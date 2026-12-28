import { verify } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeApns, testApnsKey, testApnsPem } from '../../../__tests__/fixtures/fakeApns.js';
import { apnsConfigFromEnv } from '../../../config/apnsEnv.js';
import type { ApnsNotification } from '../../../ports/mobilePush.js';
import { ApnsClient } from '../apns.js';

const TOKEN = 'ab'.repeat(32);
const push = (overrides: Partial<ApnsNotification> = {}): ApnsNotification => ({
  deviceToken: TOKEN, environment: 'production', topic: 'com.agentworkforce.relayipad.alpha',
  payload: { aps: { sound: 'default' } }, collapseId: 'alert-1', expiresAt: 1_900_000_000, ...overrides,
});

describe('ApnsClient', () => {
  let apns: FakeApns;
  let client: ApnsClient;
  beforeEach(async () => { apns = await FakeApns.start(); client = new ApnsClient(apns.config()); });
  afterEach(async () => { client.close(); await apns.close(); });

  it('refuses a request timeout that can outlive its delivery lease', () => {
    expect(() => new ApnsClient(apns.config({ requestTimeoutMs: 60_000 }))).toThrow('requestTimeoutMs');
  });

  it('posts over HTTP/2 to the device topic with a token signed by the key', async () => {
    expect(await client.send(push())).toEqual({ result: 'delivered' });
    const [request] = apns.requests;
    expect(request!.deviceToken).toBe(TOKEN);
    expect(request!.headers).toMatchObject({
      ':method': 'POST', 'apns-topic': 'com.agentworkforce.relayipad.alpha', 'apns-push-type': 'alert',
      'apns-priority': '10', 'apns-collapse-id': 'alert-1', 'apns-expiration': '1900000000',
    });
    expect(request!.body).toEqual({ aps: { sound: 'default' } });
    const [header, claims, signature] = request!.headers.authorization!.replace('bearer ', '').split('.');
    const json = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString()) as Record<string, unknown>;
    expect(json(header!)).toEqual({ alg: 'ES256', kid: 'TESTKEY001' });
    expect(json(claims!)).toEqual({ iss: 'TESTTEAM01', iat: expect.any(Number) });
    expect(verify('sha256', Buffer.from(`${header}.${claims}`),
      { key: testApnsKey.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature!, 'base64url'))).toBe(true);
  });

  it('sends each device to its own topic and environment over one connection per environment', async () => {
    const sandbox = await FakeApns.start();
    const both = new ApnsClient(apns.config({ origins: { production: apns.origin, sandbox: sandbox.origin } }));
    try {
      await Promise.all([both.send(push()), both.send(push({ topic: 'com.agentworkforce.relayipad' })), both.send(push({ environment: 'sandbox' }))]);
      expect(apns.requests.map((r) => r.headers['apns-topic']).sort()).toEqual(['com.agentworkforce.relayipad', 'com.agentworkforce.relayipad.alpha']);
      expect(sandbox.requests).toHaveLength(1);
      expect(apns.connections).toBe(1);
    } finally { both.close(); await sandbox.close(); }
  });

  it.each([
    [410, 'Unregistered', 'unregistered'],
    [400, 'BadDeviceToken', 'unregistered'],
    [429, 'TooManyRequests', 'retry'],
    [503, 'ServiceUnavailable', 'retry'],
    [403, 'BadEnvironmentKeyInToken', 'retry'],
    [403, 'InvalidProviderToken', 'retry'],
    [400, 'TopicDisallowed', 'rejected'],
    [400, 'DeviceTokenNotForTopic', 'rejected'],
  ])('maps APNs %i %s to %s without naming the device', async (status, reason, result) => {
    apns.respond = () => ({ status, reason });
    const outcome = await client.send(push());
    expect(outcome).toMatchObject({ result, reason: expect.stringContaining(`APNs ${status} ${reason}`) });
    expect(JSON.stringify(outcome)).not.toContain(TOKEN);
  });

  it('names the key and environment when the key is not enabled for it', async () => {
    apns.respond = () => ({ status: 403, reason: 'BadEnvironmentKeyInToken' });
    expect(await client.send(push())).toMatchObject({ reason: expect.stringMatching(/TESTKEY001.*production/) });
  });

  it('signs a new token only after APNs calls the current one expired', async () => {
    await client.send(push());
    await client.send(push());
    apns.respond = () => ({ status: 403, reason: 'ExpiredProviderToken' });
    await client.send(push());
    apns.respond = () => ({ status: 200 });
    await client.send(push());
    const tokens = apns.requests.map((r) => r.headers.authorization);
    expect(tokens[1]).toBe(tokens[0]);
    expect(tokens[2]).toBe(tokens[0]);
    expect(tokens[3]).not.toBe(tokens[0]);
  });

  it('retries on a new connection after a timeout, a GOAWAY and a refused connection', async () => {
    const quick = new ApnsClient(apns.config({ requestTimeoutMs: 100 }));
    try {
      apns.respond = () => 'hang';
      expect(await quick.send(push())).toEqual({ result: 'retry', reason: 'APNs request failed: timed out' });
      apns.respond = () => ({ status: 200 });
      expect(await quick.send(push())).toEqual({ result: 'delivered' });
      apns.goaway();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(await quick.send(push())).toEqual({ result: 'delivered' });
      expect(apns.connections).toBe(3);
    } finally { quick.close(); }
    const gone = await FakeApns.start();
    const unreachable = new ApnsClient(gone.config());
    await gone.close();
    // Bun names a refused HTTP/2 connection ECONNRESET.
    expect(await unreachable.send(push())).toMatchObject({ result: 'retry', reason: expect.stringMatching(/ECONN(REFUSED|RESET)/) });
    unreachable.close();
  });
});

describe('apnsConfigFromEnv', () => {
  const env = {
    RELAYCAST_APNS_PRIVATE_KEY_BASE64: Buffer.from(testApnsPem).toString('base64'),
    RELAYCAST_APNS_KEY_ID: 'TESTKEY001',
    RELAYCAST_APNS_TEAM_ID: 'TESTTEAM01',
  };

  it('is off with no setting and reads a complete one', () => {
    expect(apnsConfigFromEnv({})).toBeUndefined();
    expect(apnsConfigFromEnv(env)).toEqual({ privateKey: testApnsPem, keyId: 'TESTKEY001', teamId: 'TESTTEAM01' });
  });

  it('refuses a partial or unusable setting without quoting the key', () => {
    expect(() => apnsConfigFromEnv({ ...env, RELAYCAST_APNS_KEY_ID: '' })).toThrow(/missing RELAYCAST_APNS_KEY_ID/);
    expect(() => apnsConfigFromEnv({ ...env, RELAYCAST_APNS_TEAM_ID: 'short' })).toThrow(/RELAYCAST_APNS_TEAM_ID/);
    const bad = Buffer.from('super-secret-not-a-key').toString('base64');
    let message = '';
    try { apnsConfigFromEnv({ ...env, RELAYCAST_APNS_PRIVATE_KEY_BASE64: bad }); } catch (error) { message = (error as Error).message; }
    expect(message).toMatch(/base64-encoded \.p8/);
    expect(message).not.toContain('super-secret');
    expect(message).not.toContain(bad);
  });
});
