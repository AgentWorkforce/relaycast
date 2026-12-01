import { createMiddleware } from 'hono/factory';
import type { AppEnv } from '../env.js';
import { qualifiedSenderBody } from '../engine/senderIncarnation.js';

/** Capture signed bytes before any host admission hook can parse/cache JSON. */
export const captureSenderBody = createMiddleware<AppEnv>(async (c, next) => {
  if (['Relay-Sender-Incarnation', 'Relay-Sender-Proof', 'Relay-Sender-Translation'].some((name) => c.req.header(name) !== undefined)) {
    c.set('senderRawBody', await qualifiedSenderBody(c.req));
  }
  await next();
});
