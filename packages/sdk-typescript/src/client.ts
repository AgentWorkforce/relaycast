import { z } from 'zod';
import { ApiErrorSchema } from '@relaycast/types';
import { SDK_VERSION } from './version.js';
import {
  ORIGIN_ACTOR_HEADER,
  SDK_ORIGIN,
  agentRelayIdentityHeaders,
  agentRelayIdentityOrigin,
  resolveAgentRelayIdentity,
  sanitizeOriginActor,
  type AgentRelayIdentity,
  type InternalOrigin,
} from './origin.js';
import { camelizeKeys, decamelizeKey, decamelizeKeys, type Camelize } from './casing.js';
import { RelayError, relayErrorFromApi } from './errors.js';

export interface ClientOptions {
  apiKey: string;
  baseUrl?: string;
  retryPolicy?: RetryPolicyInput;
  /**
   * Optional User-Agent-style identifier for the originActor driving requests
   * (e.g. `'claude-code/2.3 (model=opus-4.8)'`, `'codex'`, `'human'`). Sent as
   * the `X-Relaycast-Origin-Actor` header; invalid values are dropped. See
   * {@link sanitizeOriginActor}.
   */
  originActor?: string;
  /**
   * Optional Agent Relay distinct telemetry id. Sent as the
   * `X-Agent-Relay-Distinct-Id` header so Relaycast telemetry can be joined to
   * Agent Relay CLI telemetry without sending user-identifying data. Invalid
   * values are dropped.
   */
  agentRelayDistinctId?: string;
  /**
   * Optional Agent Relay Cloud user id of the signed-in operator. Sent as the
   * `X-Agent-Relay-User-Id` header, and used as the distinct id when
   * `agentRelayDistinctId` is unset so both sides report one PostHog person.
   */
  agentRelayUserId?: string;
  /**
   * Optional hashed machine id, sent as `X-Agent-Relay-Machine-Id` alongside the
   * distinct id so machine-level cross-tabs survive after login.
   */
  agentRelayMachineId?: string;
  /** Optional Agent Relay Cloud organization id, for group analytics. */
  agentRelayOrgId?: string;
  /** Optional organization slug, for readable analytics breakdowns. */
  agentRelayOrgSlug?: string;
}

export interface RequestOptions {
  headers?: Record<string, string>;
  schema?: z.ZodType;
  /** Whether this request may be retried automatically. Defaults to true. */
  retry?: boolean;
  /**
   * Abort each attempt (response and JSON body) after this many milliseconds
   * and fail it as a `transport_error`. Unset means no timeout. A timed-out
   * attempt is retried only when the request itself is retryable.
   */
  timeoutMs?: number;
}

export interface ResponseEnvelope<T> {
  data: T;
  cursor?: {
    next: string | null;
    hasMore: boolean;
  };
}

export interface RetryPolicy {
  maxRetries: number;
  backoffMs: number;
  backoffMultiplier: number;
  jitter: boolean;
  retryOn: number[];
}

export type RetryPolicyInput = Partial<Omit<RetryPolicy, 'retryOn'>> & {
  retryOn?: number[];
};

const INTERNAL_ORIGIN = Symbol('relaycast.internal.origin');

type OriginCapableOptions = {
  apiKey?: string;
  baseUrl?: string;
};

type OriginCapableWithInternalOrigin = OriginCapableOptions & {
  [INTERNAL_ORIGIN]?: InternalOrigin;
};

function readInternalOrigin(options: OriginCapableOptions): InternalOrigin | undefined {
  return (options as OriginCapableWithInternalOrigin)[INTERNAL_ORIGIN];
}

export function withInternalOrigin<T extends OriginCapableOptions>(
  options: T,
  origin: InternalOrigin,
): T {
  const copy = { ...options } as OriginCapableWithInternalOrigin;
  Object.defineProperty(copy, INTERNAL_ORIGIN, {
    value: origin,
    enumerable: false,
    writable: false,
    configurable: false,
  });
  return copy as T;
}

export { RelayError } from './errors.js';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxRetries: 3,
  backoffMs: 1000,
  backoffMultiplier: 2,
  jitter: true,
  retryOn: [429, 500, 502, 503, 504],
};

const MAX_AUTOMATIC_RETRY_DELAY_MS = 60_000;

function normalizeRetryPolicy(input?: RetryPolicyInput): RetryPolicy {
  return {
    maxRetries: Number.isFinite(input?.maxRetries) ? Math.max(0, Math.floor(input!.maxRetries!)) : DEFAULT_RETRY_POLICY.maxRetries,
    backoffMs: Number.isFinite(input?.backoffMs) ? Math.max(0, Math.floor(input!.backoffMs!)) : DEFAULT_RETRY_POLICY.backoffMs,
    backoffMultiplier: Number.isFinite(input?.backoffMultiplier)
      ? Math.max(1, input!.backoffMultiplier!)
      : DEFAULT_RETRY_POLICY.backoffMultiplier,
    jitter: typeof input?.jitter === 'boolean' ? input.jitter : DEFAULT_RETRY_POLICY.jitter,
    retryOn: Array.isArray(input?.retryOn)
      ? input.retryOn.filter((status): status is number => Number.isInteger(status) && status >= 100)
      : [...DEFAULT_RETRY_POLICY.retryOn],
  };
}

function computeBackoffMs(policy: RetryPolicy, retryAttempt: number): number {
  const exponential = policy.backoffMs * (policy.backoffMultiplier ** retryAttempt);
  if (!policy.jitter) return Math.max(0, Math.round(exponential));
  const jitterFactor = 0.5 + Math.random();
  return Math.max(0, Math.round(exponential * jitterFactor));
}

/**
 * Settle with `promise`, or reject once `signal` aborts, so a timed-out attempt
 * settles even when an injected fetch ignores its signal.
 */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    // Always observe `promise`, so a late rejection is never unhandled.
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
    if (signal.aborted) onAbort();
  });
}

function parseRetryAfterMs(res: Response): number | null {
  // Lightweight SDK test doubles and Fetch-compatible shims can omit
  // `headers`; treat that exactly as an absent Retry-After value.
  const header = res.headers?.get('Retry-After');
  if (!header) return null;

  const asSeconds = Number(header);
  if (Number.isFinite(asSeconds)) {
    return Math.max(0, Math.round(asSeconds * 1000));
  }

  const asDate = Date.parse(header);
  if (Number.isNaN(asDate)) return null;
  return Math.max(0, asDate - Date.now());
}

const apiEnvelopeSchema = z.object({
  ok: z.boolean(),
  data: z.unknown().optional(),
  cursor: z.object({
    next: z.string().nullable(),
    has_more: z.boolean(),
  }).optional(),
  error: z.object({
    code: z.string(),
    message: z.string(),
  }).optional(),
});

export class HttpClient {
  private _apiKey: string;
  private _baseUrl: string;
  private _originClient: string;
  private _originVersion: string;
  private _originActor?: string;
  private _identity: AgentRelayIdentity;
  private _retryPolicy: RetryPolicy;

  constructor(options: ClientOptions) {
    const origin = readInternalOrigin(options) ?? SDK_ORIGIN;
    this._apiKey = options.apiKey;
    this._baseUrl = options.baseUrl ?? 'https://cast.agentrelay.com';
    this._originClient = origin.client;
    this._originVersion = origin.version;
    // A wrapping host's internal origin is authoritative about the originActor;
    // fall back to the public `originActor` option for plain consumers.
    this._originActor = sanitizeOriginActor(origin.originActor ?? options.originActor);
    // A wrapping host's internal origin wins over the public options.
    this._identity = resolveAgentRelayIdentity(origin, options);
    this._retryPolicy = normalizeRetryPolicy(options.retryPolicy);
  }

  get apiKey(): string {
    return this._apiKey;
  }

  get baseUrl(): string {
    return this._baseUrl;
  }

  get originClient(): string {
    return this._originClient;
  }

  get originVersion(): string {
    return this._originVersion;
  }

  /** Sanitized originActor identifier, or `undefined` when none was supplied. */
  get originActor(): string | undefined {
    return this._originActor;
  }

  /** Sanitized Agent Relay distinct id, or `undefined` when none was supplied. */
  get agentRelayDistinctId(): string | undefined {
    return this._identity.distinctId;
  }

  /** Sanitized Agent Relay Cloud user id, or `undefined` when none was supplied. */
  get agentRelayUserId(): string | undefined {
    return this._identity.userId;
  }

  /** Sanitized hashed machine id, or `undefined` when none was supplied. */
  get agentRelayMachineId(): string | undefined {
    return this._identity.machineId;
  }

  /** Sanitized Agent Relay Cloud organization id, or `undefined`. */
  get agentRelayOrgId(): string | undefined {
    return this._identity.orgId;
  }

  /** Sanitized Agent Relay Cloud organization slug, or `undefined`. */
  get agentRelayOrgSlug(): string | undefined {
    return this._identity.orgSlug;
  }

  get retryPolicy(): RetryPolicy {
    return this._retryPolicy;
  }

  /**
   * This client's full origin — client/version, origin actor, and every
   * identity dimension — for handing to a derived HTTP or WebSocket client.
   * Single source so a newly added dimension reaches every socket at once.
   */
  get internalOrigin(): InternalOrigin {
    return {
      client: this._originClient,
      version: this._originVersion,
      ...(this._originActor ? { originActor: this._originActor } : {}),
      ...agentRelayIdentityOrigin(this._identity),
    };
  }

  withApiKey(apiKey: string): HttpClient {
    return new HttpClient(withInternalOrigin(
      { apiKey, baseUrl: this._baseUrl, retryPolicy: this._retryPolicy },
      this.internalOrigin,
    ));
  }

  async requestEnvelope<T>(
    method: string,
    path: string,
    body?: unknown,
    query?: Record<string, string>,
    options?: RequestOptions,
  ): Promise<ResponseEnvelope<Camelize<T>>> {
    const url = new URL(path, this._baseUrl);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined) url.searchParams.set(decamelizeKey(k), v);
      }
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this._apiKey}`,
      'X-SDK-Version': SDK_VERSION,
      'X-Relaycast-Origin-Client': this._originClient,
      'X-Relaycast-Origin-Version': this._originVersion,
      ...(this._originActor ? { [ORIGIN_ACTOR_HEADER]: this._originActor } : {}),
      ...agentRelayIdentityHeaders(this._identity),
      ...(options?.headers || {}),
    };

    const hasBody = body !== undefined && method.toUpperCase() !== 'GET';
    if (hasBody) headers['Content-Type'] = 'application/json';
    const wireBody = hasBody ? decamelizeKeys(body) : undefined;
    // A POST/PATCH without a caller-provided idempotency key is not safe to
    // replay after a lost response. Exact lifecycle operations opt in by
    // carrying their durable key in the request headers.
    const idempotencyKey = Object.entries(headers).find(([name]) => name.toLowerCase() === 'idempotency-key')?.[1];
    const isUnsafeMutation = ['POST', 'PATCH'].includes(method.toUpperCase()) && !idempotencyKey;
    const maxRetries = options?.retry === false || isUnsafeMutation ? 0 : this._retryPolicy.maxRetries;

    const timeoutMs = Number.isFinite(options?.timeoutMs) ? Math.max(1, Math.floor(options!.timeoutMs!)) : undefined;
    let attempt = 0;

    while (true) {
      const attemptAbort = timeoutMs === undefined ? undefined : new AbortController();
      const attemptTimer = attemptAbort
        ? setTimeout(() => attemptAbort.abort(new Error(`Request timed out after ${timeoutMs}ms`)), timeoutMs)
        : undefined;
      const signal = attemptAbort?.signal;
      try {
        let res: Response;
        try {
          res = await untilAborted(fetch(url.toString(), {
            method,
            headers,
            body: hasBody ? JSON.stringify(wireBody) : undefined,
            ...(signal ? { signal } : {}),
          }), signal);
        } catch (err) {
          if (attempt < maxRetries) {
            const waitMs = computeBackoffMs(this._retryPolicy, attempt);
            attempt += 1;
            await sleep(waitMs);
            continue;
          }
          throw new RelayError(
            'transport_error',
            `Network request failed: ${err instanceof Error ? err.message : 'unknown error'}`,
            { retryable: true, cause: err },
          );
        }

        if (this._retryPolicy.retryOn.includes(res.status) && attempt < maxRetries) {
          const waitMs = Math.min(
            parseRetryAfterMs(res) ?? computeBackoffMs(this._retryPolicy, attempt),
            MAX_AUTOMATIC_RETRY_DELAY_MS,
          );
          await res.body?.cancel().catch(() => {});
          attempt += 1;
          await sleep(waitMs);
          continue;
        }

        // 204 No Content — return undefined (used by DELETE endpoints)
        if (res.status === 204) {
          return { data: undefined as Camelize<T> };
        }

        let json: unknown;
        try {
          json = await untilAborted(res.json(), signal);
        } catch (err) {
          if (signal?.aborted) {
            // A body that outlives the timeout is a timeout, not a malformed response.
            await res.body?.cancel().catch(() => {});
            if (attempt < maxRetries) {
              const waitMs = computeBackoffMs(this._retryPolicy, attempt);
              attempt += 1;
              await sleep(waitMs);
              continue;
            }
            throw new RelayError(
              'transport_error',
              `Network request failed: ${(signal.reason as Error).message}`,
              { statusCode: res.status, retryable: true, cause: signal.reason },
            );
          }
          throw new RelayError(
            'transport_error',
            `Failed to parse response as JSON: ${err instanceof Error ? err.message : 'unknown error'}`,
            { statusCode: res.status, retryable: false, cause: err },
          );
        }
        const envelope = apiEnvelopeSchema.safeParse(json);

        if (!envelope.success) {
          throw new RelayError('transport_error', 'Invalid API response', {
            statusCode: res.status,
            retryable: false,
          });
        }

        if (!envelope.data.ok) {
          const errParsed = ApiErrorSchema.safeParse(json);
          const code = errParsed.success ? errParsed.data.error.code : 'unknown_error';
          const message = errParsed.success ? errParsed.data.error.message : 'Unknown error';
          throw relayErrorFromApi(code, message, res.status, parseRetryAfterMs(res) ?? undefined);
        }

        const data = envelope.data.data;

        const parsedData = options?.schema ? options.schema.parse(data) : data;
        return {
          data: camelizeKeys(parsedData) as Camelize<T>,
          ...(envelope.data.cursor
            ? {
              cursor: {
                next: envelope.data.cursor.next,
                hasMore: envelope.data.cursor.has_more,
              },
            }
            : {}),
        };
      } finally {
        if (attemptTimer !== undefined) clearTimeout(attemptTimer);
      }
    }
  }

  async request<T>(
    method: string,
    path: string,
    body?: unknown,
    query?: Record<string, string>,
    options?: RequestOptions,
  ): Promise<Camelize<T>> {
    return (await this.requestEnvelope<T>(method, path, body, query, options)).data;
  }

  getEnvelope<T>(
    path: string,
    query?: Record<string, string>,
    options?: RequestOptions,
  ): Promise<ResponseEnvelope<Camelize<T>>> {
    return this.requestEnvelope<T>('GET', path, undefined, query, options);
  }

  get<T>(path: string, query?: Record<string, string>, options?: RequestOptions): Promise<Camelize<T>> {
    return this.request<T>('GET', path, undefined, query, options);
  }

  post<T>(path: string, body?: unknown, options?: RequestOptions): Promise<Camelize<T>> {
    return this.request<T>('POST', path, body, undefined, options);
  }

  patch<T>(path: string, body?: unknown, options?: RequestOptions): Promise<Camelize<T>> {
    return this.request<T>('PATCH', path, body, undefined, options);
  }

  put<T>(path: string, body?: unknown, options?: RequestOptions): Promise<Camelize<T>> {
    return this.request<T>('PUT', path, body, undefined, options);
  }

  async delete(path: string, options?: RequestOptions): Promise<void> {
    await this.request<unknown>('DELETE', path, undefined, undefined, options);
  }
}
