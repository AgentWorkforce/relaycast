import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../env.js';
import { acceptOwnerInboxHint, authenticateOwnerInboxCredential, type AcceptHintResult } from '../engine/ownerInboxAlert.js';
import { registerPushDevice, unregisterPushDevice } from '../engine/mobilePushDevice.js';
import { errorResponse } from '../lib/httpError.js';
import { jsonError, jsonMalformedBody, jsonOk } from '../lib/httpResponse.js';
import { requireAgentToken } from '../middleware/auth.js';
import { rateLimit } from '../middleware/rateLimit.js';
import { APNS_TOPICS } from '../ports/mobilePush.js';

/** Mounted only when the host provides `mobilePush` (docs/mobile-push.md). */
export const mobilePushRoutes = new Hono<AppEnv>();

mobilePushRoutes.use('/mobile/push-device', async (c, next) => {
  await next();
  c.header('Cache-Control', 'no-store');
});
mobilePushRoutes.use('/notifications/owner-inbox', async (c, next) => {
  await next();
  c.header('Cache-Control', 'no-store');
});

const DEVICE_BODY_MAX_BYTES = 4096;
const HINT_BODY_MAX_BYTES = 2048;

const deviceSchema = z.object({
  device_token: z.string().regex(/^[0-9a-f]{64,256}$/),
  environment: z.enum(['production', 'sandbox']),
  // The standard app omits it.
  apns_topic: z.enum(APNS_TOPICS).default('com.agentworkforce.relayipad'),
});

const hintSchema = z.object({
  idempotency_key: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  request_id: z.string().regex(/^(apq_|huq_)[A-Za-z0-9_-]{1,124}$/),
  expires_at: z.number().int().positive(),
}).strict();

/** The body as text, or null once it exceeds `maxBytes` (a chunked body carries no length). */
async function readBoundedBody(request: Request, maxBytes: number): Promise<string | null> {
  const reader = request.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return new TextDecoder().decode(Buffer.concat(chunks));
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
}

function parseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try { return { ok: true, value: JSON.parse(text) }; } catch { return { ok: false }; }
}

// PUT|DELETE /v1/mobile/push-device - Register or unregister this device for push
mobilePushRoutes.on(['PUT', 'DELETE'], '/mobile/push-device', requireAgentToken, rateLimit, async (c) => {
  try {
    const agent = c.get('agent')!;
    if (agent.type !== 'human') {
      return jsonError(c, 'mobile_agent_required', 'A human mobile agent is required', 403);
    }
    const text = await readBoundedBody(c.req.raw, DEVICE_BODY_MAX_BYTES);
    if (text === null) return jsonError(c, 'body_too_large', 'Device request is too large', 413);
    const body = parseJson(text);
    if (!body.ok) return jsonMalformedBody(c);
    const parsed = deviceSchema.safeParse(body.value);
    if (!parsed.success) {
      return jsonError(c, 'invalid_device', 'A valid APNs device token, environment and supported topic are required', 400);
    }
    const owner = { workspaceId: c.get('workspace').id, agentId: agent.id };
    const device = {
      deviceToken: parsed.data.device_token,
      environment: parsed.data.environment,
      apnsTopic: parsed.data.apns_topic,
    };
    const registered = c.req.method === 'PUT';
    try {
      if (registered) {
        const credentialHash = c.get('agentCredentialHash');
        if (!credentialHash) return jsonError(c, 'unauthorized', 'An agent credential is required', 401);
        await registerPushDevice(c.get('db'), owner, device, credentialHash);
      } else {
        await unregisterPushDevice(c.get('db'), owner, device);
      }
    } catch {
      // The database error can expose the device token in query parameters or a nested cause.
      throw new Error(registered ? 'Failed to register APNs device' : 'Failed to unregister APNs device');
    }
    return jsonOk(c, { registered });
  } catch (error) {
    return errorResponse(c, error);
  }
});
mobilePushRoutes.all('/mobile/push-device', (c) => jsonError(c, 'method_not_allowed', 'Use PUT or DELETE', 405));

const HINT_REFUSALS: Record<Exclude<AcceptHintResult, 'accepted'>, { status: 400 | 403 | 409 | 429; message: string }> = {
  invalid_expiry: { status: 400, message: 'expires_at must be in the future, within 24 hours and within the scope expiry' },
  scope_unavailable: { status: 403, message: 'The alert scope is not available' },
  idempotency_conflict: { status: 409, message: 'idempotency_key was used with another request or expiry' },
  not_accepted: { status: 429, message: 'The scope has reached its hourly alert limit' },
};

// POST /v1/notifications/owner-inbox - Accept a generic owner-inbox alert hint.
// Its own credential only: never a workspace key, agent token or internal secret.
mobilePushRoutes.post('/notifications/owner-inbox', async (c) => {
  try {
    const wake = c.get('engine').mobilePush?.wakeOwnerInbox;
    if (!wake) return jsonError(c, 'owner_inbox_unavailable', 'Mobile push is not configured', 503);
    const token = /^Bearer (oia_live_[A-Za-z0-9_-]{43,128})$/.exec(c.req.header('Authorization') ?? '')?.[1];
    if (!token) return jsonError(c, 'unauthorized', 'An owner-inbox alert credential is required', 401);
    const db = c.get('db');
    const grant = await authenticateOwnerInboxCredential(db, token);
    if (!grant.ok) {
      return grant.code === 'unauthorized'
        ? jsonError(c, 'unauthorized', 'An owner-inbox alert credential is required', 401)
        : jsonError(c, grant.code, HINT_REFUSALS[grant.code].message, 403);
    }
    const text = await readBoundedBody(c.req.raw, HINT_BODY_MAX_BYTES);
    if (text === null) return jsonError(c, 'body_too_large', 'Hint is too large', 413);
    const body = parseJson(text);
    const hint = hintSchema.safeParse(body.ok ? body.value : undefined);
    if (!hint.success) return jsonError(c, 'invalid_hint', 'Exactly idempotency_key, request_id and expires_at are required', 400);
    const result = await acceptOwnerInboxHint(db, grant, {
      idempotencyKey: hint.data.idempotency_key,
      requestId: hint.data.request_id,
      expiresAt: hint.data.expires_at,
    });
    if (result !== 'accepted') return jsonError(c, result, HINT_REFUSALS[result].message, HINT_REFUSALS[result].status);
    wake();
    return jsonOk(c, { accepted: true }, 202);
  } catch (error) {
    return errorResponse(c, error);
  }
});
mobilePushRoutes.all('/notifications/owner-inbox', (c) => jsonError(c, 'method_not_allowed', 'Use POST', 405));
