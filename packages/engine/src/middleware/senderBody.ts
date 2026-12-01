import { createMiddleware } from 'hono/factory';
import type { AppEnv } from '../env.js';
import { qualifiedSenderBody } from '../engine/senderIncarnation.js';
import { codedError, errorResponse } from '../lib/httpError.js';

/** One qualification rule for capture and both admission routes. */
export function senderQualification(request: { header(name: string): string | undefined; url: string }) {
  const incarnation = request.header('Relay-Sender-Incarnation');
  const proof = request.header('Relay-Sender-Proof');
  const translation = request.header('Relay-Sender-Translation');
  const qualified = incarnation !== undefined || proof !== undefined || translation !== undefined;
  if (qualified && (!incarnation || !proof)) throw codedError('Incomplete sender proof', 'sender_incarnation_invalid', 403);
  if (translation === '') throw codedError('Empty sender translation', 'sender_incarnation_invalid', 403);
  if (qualified && (request.url.includes('?') || request.url.includes('#'))) throw codedError('Qualified send cannot include a query string or fragment', 'sender_incarnation_invalid', 403);
  return { incarnation, proof, translation, qualified };
}

/** Capture signed bytes before any host admission hook can parse/cache JSON. */
export const captureSenderBody = createMiddleware<AppEnv>(async (c, next) => {
  try {
    if (senderQualification(c.req).qualified) c.set('senderRawBody', await qualifiedSenderBody(c.req));
  } catch (error) {
    return errorResponse(c, error);
  }
  await next();
});
