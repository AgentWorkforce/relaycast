import { ConfigError, secretFromEnv } from '../bin/secretEnv.js';
import { parseNoticeSenders } from './noticeSenders.js';

export function noticeSendersFromEnv(env: NodeJS.ProcessEnv) {
  const raw = secretFromEnv(env, 'RELAYCAST_NOTICE_SENDERS');
  if (raw === undefined) return undefined;
  const admin = secretFromEnv(env, 'RELAYCAST_INTERNAL_SECRET');
  try {
    return parseNoticeSenders(raw, admin);
  } catch {
    throw new ConfigError('Invalid RELAYCAST_NOTICE_SENDERS. Check workspace_id, producer_id and dedicated secret.');
  }
}
