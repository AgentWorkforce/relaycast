import { ConfigError, secretFromEnv } from '../bin/secretEnv.js';
import { parseApnsPrivateKey, type ApnsConfig } from '../adapters/node/apns.js';

/**
 * The APNs signing key of a self-hosted engine, from its environment
 * (docs/mobile-push.md). The `relaycast-engine` binary and the container
 * entrypoint both read it here:
 *
 * - `RELAYCAST_APNS_PRIVATE_KEY_BASE64(_FILE)`: the `.p8` file, base64 encoded;
 * - `RELAYCAST_APNS_KEY_ID(_FILE)` and `RELAYCAST_APNS_TEAM_ID(_FILE)`.
 *
 * None set: undefined, push is off. Some but not all, or a value APNs could
 * never accept: a {@link ConfigError} that never quotes the key.
 */
export function apnsConfigFromEnv(env: NodeJS.ProcessEnv): ApnsConfig | undefined {
  const values = {
    RELAYCAST_APNS_PRIVATE_KEY_BASE64: secretFromEnv(env, 'RELAYCAST_APNS_PRIVATE_KEY_BASE64'),
    RELAYCAST_APNS_KEY_ID: secretFromEnv(env, 'RELAYCAST_APNS_KEY_ID'),
    RELAYCAST_APNS_TEAM_ID: secretFromEnv(env, 'RELAYCAST_APNS_TEAM_ID'),
  };
  const { RELAYCAST_APNS_PRIVATE_KEY_BASE64: key, RELAYCAST_APNS_KEY_ID: keyId, RELAYCAST_APNS_TEAM_ID: teamId } = values;
  if (!key && !keyId && !teamId) return undefined;
  if (!key || !keyId || !teamId) {
    const missing = Object.entries(values).filter(([, value]) => !value).map(([name]) => name);
    throw new ConfigError(`APNs push needs all three RELAYCAST_APNS_* settings; missing ${missing.join(' and ')}`);
  }
  for (const name of ['RELAYCAST_APNS_KEY_ID', 'RELAYCAST_APNS_TEAM_ID'] as const) {
    if (!/^[A-Z0-9]{10}$/.test(values[name]!)) throw new ConfigError(`${name} must be Apple's 10-character identifier`);
  }
  const privateKey = Buffer.from(key, 'base64').toString('utf8');
  try {
    parseApnsPrivateKey(privateKey);
  } catch (error) {
    throw new ConfigError(`RELAYCAST_APNS_PRIVATE_KEY_BASE64 must be a base64-encoded .p8 file (${(error as Error).message})`);
  }
  return { privateKey, keyId, teamId };
}
