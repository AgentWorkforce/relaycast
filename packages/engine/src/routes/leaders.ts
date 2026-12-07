import { Hono, type MiddlewareHandler } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../env.js';
import { requireAgentToken, requireSender, requireWorkspaceKey } from '../middleware/auth.js';
import { rateLimit } from '../middleware/rateLimit.js';
import * as leadersEngine from '../engine/leaders.js';
import { emitServerEvent } from '../lib/serverTelemetry.js';
import { errorResponse } from '../lib/httpError.js';
import { jsonError, jsonInvalidRequest, jsonOk, parseJsonBody, parseOptionalJsonBody } from '../lib/httpResponse.js';

export const leadersRoutes = new Hono<AppEnv>();
const selfBodyLimit: MiddlewareHandler<AppEnv> = async (c, next) => {
  const tooLarge = () => jsonError(c, 'invalid_request', 'Self membership body must be at most 128 bytes', 413);
  if (Number(c.req.header('content-length')) > 128) return tooLarge();
  if (!c.req.raw.body) return next();
  // Count actual bytes even if the caller supplies a smaller Content-Length.
  const reader = c.req.raw.body.getReader();
  const buffer = new Uint8Array(128);
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.byteLength > buffer.byteLength) {
        void reader.cancel().catch(() => {});
        return tooLarge();
      }
      buffer.set(value, size);
      size += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  c.req.raw = new Request(c.req.raw, { body: buffer.subarray(0, size) });
  return next();
};

for (const method of ['post', 'delete'] as const) {
  leadersRoutes[method]('/workspace/leaders/self', requireAgentToken, rateLimit, selfBodyLimit, async (c) => {
    try {
      // No target fields are accepted, even when they name this agent.
      if (new URL(c.req.url).searchParams.size !== 0) {
        return jsonInvalidRequest(c, 'Self membership accepts no query parameters');
      }
      const parsed = await parseOptionalJsonBody(c, z.object({}).strict(), 'Self membership accepts no fields', {
        malformedBodyError: { code: 'invalid_request', message: 'Expected an empty object or no body' },
      });
      if (!parsed.ok) return parsed.response;
      const agent = c.get('agent')!;
      const result = await leadersEngine.changeOwnWorkspaceLeader(c.get('db'), {
        workspaceId: c.get('workspace').id, id: agent.id, name: agent.name,
      }, method === 'post' ? 'add' : 'remove', c.get('originActor') ?? 'unknown');
      return jsonOk(c, result);
    } catch (err: unknown) {
      return errorResponse(c, err);
    }
  });
}

const updateLeadersSchema = z.object({
  patterns: z.unknown().optional(),
  reset: z.boolean().optional(),
}).passthrough();

// GET accepts a workspace key, agent token or node token; PUT requires the workspace key.
leadersRoutes.get('/workspace/leaders', requireSender, rateLimit, async (c) => {
  try {
    const db = c.get('db');
    const workspace = c.get('workspace');
    const result = await leadersEngine.getWorkspaceLeaders(db, workspace.id);
    return jsonOk(c, result);
  } catch (err: unknown) {
    return errorResponse(c, err);
  }
});

leadersRoutes.put('/workspace/leaders', requireWorkspaceKey, rateLimit, async (c) => {
  try {
    const db = c.get('db');
    const workspace = c.get('workspace');
    const parsed = await parseJsonBody(c, updateLeadersSchema, 'invalid leaders body', {
      malformedBodyError: { code: 'invalid_request', message: 'Malformed JSON in request body' },
    });
    if (!parsed.ok) {
      return parsed.response;
    }
    const { patterns, reset } = parsed.data;

    let normalized: string[];
    if (reset === true) {
      if (patterns !== undefined) {
        return jsonInvalidRequest(c, 'reset cannot be combined with patterns');
      }
      normalized = [];
    } else {
      if (patterns === undefined) {
        return jsonInvalidRequest(c, 'patterns is required (or pass reset: true)');
      }
      const validation = leadersEngine.normalizeLeaderPatterns(patterns);
      if (!validation.ok) {
        return jsonInvalidRequest(c, validation.message);
      }
      normalized = validation.patterns;
    }

    const result = await leadersEngine.setWorkspaceLeaders(db, workspace.id, normalized);
    emitServerEvent(c, workspace.id, 'workspace.leaders.updated', {
      pattern_count: normalized.length,
    });
    return jsonOk(c, result);
  } catch (err: unknown) {
    return errorResponse(c, err);
  }
});
