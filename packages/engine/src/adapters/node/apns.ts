import { createPrivateKey, sign, type KeyObject } from 'node:crypto';
import { connect, constants, type ClientHttp2Session } from 'node:http2';
import { APNS_SEND_LEASE_SECONDS, type ApnsEnvironment, type ApnsNotification, type ApnsOutcome } from '../../ports/mobilePush.js';

/** An APNs token-signing key (Apple Developer > Keys), restricted there to the topics and environments it may push to. */
export interface ApnsConfig {
  /** The `.p8` file's PEM text. Never logged. */
  privateKey: string;
  keyId: string;
  teamId: string;
  /** Test override of the APNs origins. */
  origins?: Partial<Record<ApnsEnvironment, string>>;
  /** Longest one push may take, connecting included. Default 10 s, at most 59 s. */
  requestTimeoutMs?: number;
}

const ORIGINS: Record<ApnsEnvironment, string> = {
  production: 'https://api.push.apple.com',
  sandbox: 'https://api.sandbox.push.apple.com',
};
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
// Leases are stored in whole database seconds.
const MAX_REQUEST_TIMEOUT_MS = (APNS_SEND_LEASE_SECONDS - 1) * 1_000;
/** APNs refuses provider tokens older than an hour, and ones renewed more often than every 20 minutes. */
const TOKEN_LIFETIME_SECONDS = 50 * 60;
const MAX_RESPONSE_BYTES = 4096;

/** The signing key, or an error that never quotes it. */
export function parseApnsPrivateKey(pem: string): KeyObject {
  let key: KeyObject;
  try { key = createPrivateKey(pem); } catch { throw new Error('not a PEM private key'); }
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw new Error('not a P-256 private key');
  }
  return key;
}

const base64url = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');

/**
 * Sends APNs notifications over HTTP/2, the only protocol APNs serves (Node's
 * `fetch` speaks HTTP/1.1). One connection per environment, opened on first
 * use and replaced when APNs closes it or a request on it times out.
 */
export class ApnsClient {
  private readonly key: KeyObject;
  private readonly requestTimeoutMs: number;
  private readonly sessions = new Map<string, ClientHttp2Session>();
  private readonly activeRequests = new Set<() => void>();
  private token: { value: string; issuedAt: number } | undefined;
  private closed = false;

  constructor(private readonly config: ApnsConfig) {
    const timeout = config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > MAX_REQUEST_TIMEOUT_MS) {
      throw new Error(`APNs requestTimeoutMs must be an integer from 1 to ${MAX_REQUEST_TIMEOUT_MS}`);
    }
    this.requestTimeoutMs = timeout;
    this.key = parseApnsPrivateKey(config.privateKey);
  }

  readonly send = async (notification: ApnsNotification): Promise<ApnsOutcome> => {
    try {
      const { status, reason } = await this.post(notification);
      return this.outcome(notification, status, reason);
    } catch (error) {
      return { result: 'retry', reason: `APNs request failed: ${failureOf(error)}` };
    }
  };

  stopAccepting(): void {
    this.closed = true;
  }

  close(): void {
    this.stopAccepting();
    // Requests in flight finish; the connection closes after the last one.
    for (const session of this.sessions.values()) session.close();
    this.sessions.clear();
  }

  /** End each stream still in flight after the graceful shutdown window. */
  cancelInFlight(): void {
    for (const cancel of this.activeRequests) cancel();
  }

  private outcome({ environment, topic }: ApnsNotification, status: number, reason: string): ApnsOutcome {
    if (status === 200) return { result: 'delivered' };
    const detail = `APNs ${status} ${reason}`;
    if (status === 410 || reason === 'BadDeviceToken' || reason === 'Unregistered') {
      return { result: 'unregistered', reason: detail };
    }
    if (status === 429 || status >= 500) return { result: 'retry', reason: detail };
    if (status === 403) {
      // Our signing key or token, not the device: every push in this
      // environment fails alike, so keep the registration and say what to fix.
      if (reason === 'ExpiredProviderToken') this.token = undefined;
      const fix = reason === 'BadEnvironmentKeyInToken'
        ? `: the signing key is not enabled for the ${environment} environment; configure one that is`
        : reason === 'InvalidProviderToken'
          ? ': check that the key ID and team ID belong to the signing key'
          : '';
      return { result: 'retry', reason: `${detail} (key ${this.config.keyId})${fix}` };
    }
    const fix = reason === 'TopicDisallowed' ? `: key ${this.config.keyId} may not push to ${topic}` : '';
    return { result: 'rejected', reason: `${detail}${fix}` };
  }

  private providerToken(): string {
    const now = Math.floor(Date.now() / 1000);
    if (this.token && now - this.token.issuedAt < TOKEN_LIFETIME_SECONDS) return this.token.value;
    const unsigned = `${base64url({ alg: 'ES256', kid: this.config.keyId })}.${base64url({ iss: this.config.teamId, iat: now })}`;
    const signature = sign('sha256', Buffer.from(unsigned), { key: this.key, dsaEncoding: 'ieee-p1363' });
    this.token = { value: `${unsigned}.${signature.toString('base64url')}`, issuedAt: now };
    return this.token.value;
  }

  private session(origin: string): ClientHttp2Session {
    if (this.closed) throw new Error('client closed');
    const open = this.sessions.get(origin);
    if (open && !open.closed && !open.destroyed) return open;
    const session = connect(origin);
    const forget = () => { if (this.sessions.get(origin) === session) this.sessions.delete(origin); };
    // The request streams report a failed connection; this only stops its reuse.
    session.on('error', forget);
    session.on('goaway', forget);
    session.on('close', forget);
    // An idle connection must not keep the process alive.
    session.unref();
    this.sessions.set(origin, session);
    return session;
  }

  private post(notification: ApnsNotification): Promise<{ status: number; reason: string }> {
    const body = JSON.stringify(notification.payload);
    const headers = {
      [constants.HTTP2_HEADER_METHOD]: 'POST',
      [constants.HTTP2_HEADER_PATH]: `/3/device/${notification.deviceToken}`,
      authorization: `bearer ${this.providerToken()}`,
      'apns-topic': notification.topic,
      'apns-push-type': 'alert',
      'apns-priority': '10',
      'content-type': 'application/json',
      ...(notification.collapseId ? { 'apns-collapse-id': notification.collapseId } : {}),
      ...(notification.expiresAt === undefined ? {} : { 'apns-expiration': String(notification.expiresAt) }),
    };
    const session = this.session(this.config.origins?.[notification.environment] ?? ORIGINS[notification.environment]);
    return new Promise((resolve, reject) => {
      const stream = session.request(headers);
      let status = 0;
      let text = '';
      const cleanup = () => {
        clearTimeout(timer);
        this.activeRequests.delete(cancel);
      };
      const cancel = () => {
        cleanup();
        // A successful status already received is an acknowledged delivery,
        // even if cancellation interrupts the remaining stream events.
        if (status === 200) resolve({ status, reason: '' });
        else reject(new Error('shutdown'));
        stream.destroy();
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error('timed out'));
        // The connection may be half open: the next push gets a new one.
        session.destroy();
      }, this.requestTimeoutMs);
      this.activeRequests.add(cancel);
      stream.setEncoding('utf8');
      stream.on('response', (response) => { status = Number(response[constants.HTTP2_HEADER_STATUS] ?? 0); });
      stream.on('data', (chunk: string) => { if (text.length < MAX_RESPONSE_BYTES) text += chunk; });
      stream.on('error', (error) => { cleanup(); reject(error); });
      stream.on('close', () => {
        cleanup();
        if (status === 0) reject(new Error('connection closed before a response'));
        else resolve({ status, reason: reasonOf(text) });
      });
      stream.end(body);
    });
  }
}

/** A cancelled stream names the connection error (`ECONNREFUSED`, `ENOTFOUND`) as its cause. */
function failureOf(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown';
  if (error.cause instanceof Error) return failureOf(error.cause);
  return 'code' in error ? String(error.code) : error.message;
}

/** APNs' machine-readable error code; anything else is reported as `unknown`. */
function reasonOf(text: string): string {
  try {
    const { reason } = JSON.parse(text) as { reason?: unknown };
    return typeof reason === 'string' && /^[A-Za-z]{1,64}$/.test(reason) ? reason : 'unknown';
  } catch {
    return 'unknown';
  }
}
