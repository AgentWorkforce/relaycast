import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  parseTelemetryIngestionEvent,
  sanitizeTelemetryProperties,
  type ClientTelemetryEventName,
} from '@relaycast/types';

interface TelemetryState {
  anonymousId: string;
  telemetryDisabled?: boolean;
  missingConsentFile?: boolean;
}

export interface McpTelemetryOptions {
  posthogHost?: string;
  posthogApiKey?: string;
  originClient?: string;
  originVersion?: string;
}

export interface McpTelemetry {
  capture: (event: ClientTelemetryEventName, properties?: Record<string, unknown>) => void;
  flush: (timeoutMs?: number) => Promise<void>;
}

const TELEMETRY_PATH = path.join(os.homedir(), '.relay', 'telemetry.json');
const IDENTITY_PATH = path.join(os.homedir(), '.relay', 'telemetry-identity.json');
const REVOKED_IDENTITIES_PATH = path.join(os.homedir(), '.relay', 'telemetry-revoked-identities.jsonl');
const DEFAULT_POSTHOG_HOST = 'https://i.agentrelay.com';

function isTruthy(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on';
}

function telemetryConsentEnabled(state: TelemetryState): boolean {
  if (isTruthy(process.env.DO_NOT_TRACK) || isTruthy(process.env.RELAYCAST_TELEMETRY_DISABLED)) {
    return false;
  }
  if (state.telemetryDisabled === true) return false;
  return true;
}

function normalizeHost(host: string | undefined): string {
  const value = host?.trim();
  if (!value) return DEFAULT_POSTHOG_HOST;
  return value.endsWith('/') ? value.slice(0, -1) : value;
}

function getPosthogHost(options: McpTelemetryOptions): string {
  return normalizeHost(
    process.env.RELAYCAST_POSTHOG_HOST
      ?? process.env.POSTHOG_HOST
      ?? options.posthogHost,
  );
}

function getPosthogApiKey(options: McpTelemetryOptions): string {
  // No baked-in default: a missing key disables telemetry rather than writing
  // into the project's production PostHog. Production injects the key via env.
  return (
    process.env.RELAYCAST_POSTHOG_API_KEY
    ?? process.env.POSTHOG_API_KEY
    ?? options.posthogApiKey
    ?? ''
  );
}

function isTelemetryState(value: unknown): value is TelemetryState {
  return Boolean(
    value &&
    typeof value === 'object' &&
    'anonymousId' in value &&
    typeof (value as { anonymousId: unknown }).anonymousId === 'string' &&
    (value as { anonymousId: string }).anonymousId.trim().length > 0 &&
    (!('telemetryDisabled' in value) || typeof (value as { telemetryDisabled: unknown }).telemetryDisabled === 'boolean'),
  );
}

type CachedFileEntry<T> = {
  /** Stat signature (`dev:ino:size:mtimeMs:ctimeMs`) or `null` for ENOENT. */
  signature: string | null;
  value: T;
};

type CachedState =
  | { kind: 'state'; state: TelemetryState }
  | { kind: 'missing' }
  | { kind: 'invalid' };

type CachedIdentity =
  | { kind: 'id'; anonymousId: string }
  | { kind: 'missing' }
  | { kind: 'invalid' };

type CachedRevoked =
  | { kind: 'set'; ids: Set<string> }
  | { kind: 'invalid' };

const fileCache = {
  state: undefined as CachedFileEntry<CachedState> | undefined,
  identity: undefined as CachedFileEntry<CachedIdentity> | undefined,
  revoked: undefined as CachedFileEntry<CachedRevoked> | undefined,
};

/** Clear in-memory telemetry file caches (for tests). */
export function resetTelemetryCache(): void {
  fileCache.state = undefined;
  fileCache.identity = undefined;
  fileCache.revoked = undefined;
}

function readFileSignature(filePath: string): string | null | undefined {
  try {
    const stat = fs.statSync(filePath);
    if (!stat) return undefined;
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return undefined;
  }
}

/** Consent is read-only here: identity rotation must never overwrite an opt-out. */
function loadState(anonymousId: string, forceRefresh = false): TelemetryState | undefined {
  const signature = forceRefresh ? undefined : readFileSignature(TELEMETRY_PATH);
  if (signature !== undefined && fileCache.state && fileCache.state.signature === signature) {
    const cached = fileCache.state.value;
    if (cached.kind === 'state') return { ...cached.state };
    if (cached.kind === 'missing') return { anonymousId, missingConsentFile: true };
    return undefined;
  }

  let value: CachedState;
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(TELEMETRY_PATH, 'utf8'));
    value = isTelemetryState(parsed) ? { kind: 'state', state: parsed } : { kind: 'invalid' };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      value = { kind: 'missing' };
    } else {
      // Unknown consent is not permission to reuse an older in-memory opt-in.
      value = { kind: 'invalid' };
    }
  }

  if (signature !== undefined) {
    fileCache.state = { signature, value };
  } else {
    fileCache.state = undefined;
  }

  if (value.kind === 'state') return { ...value.state };
  if (value.kind === 'missing') return { anonymousId, missingConsentFile: true };
  return undefined;
}

function loadAnonymousId(fallback: string, forceRefresh = false): { anonymousId: string; missing?: boolean } | undefined {
  const signature = forceRefresh ? undefined : readFileSignature(IDENTITY_PATH);
  if (signature !== undefined && fileCache.identity && fileCache.identity.signature === signature) {
    const cached = fileCache.identity.value;
    if (cached.kind === 'id') return { anonymousId: cached.anonymousId };
    if (cached.kind === 'missing') return { anonymousId: fallback, missing: true };
    return undefined;
  }

  let value: CachedIdentity;
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(IDENTITY_PATH, 'utf8'));
    value = isTelemetryState(parsed) ? { kind: 'id', anonymousId: parsed.anonymousId } : { kind: 'invalid' };
  } catch (err) {
    value = (err as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'missing' } : { kind: 'invalid' };
  }

  if (signature !== undefined) {
    fileCache.identity = { signature, value };
  } else {
    fileCache.identity = undefined;
  }

  if (value.kind === 'id') return { anonymousId: value.anonymousId };
  if (value.kind === 'missing') return { anonymousId: fallback, missing: true };
  return undefined;
}

function persistAnonymousId(anonymousId: string): boolean {
  fileCache.identity = undefined;
  const temporaryPath = `${IDENTITY_PATH}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.mkdirSync(path.dirname(IDENTITY_PATH), { recursive: true });
    fs.writeFileSync(temporaryPath, JSON.stringify({ anonymousId }) + '\n', { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    fs.renameSync(temporaryPath, IDENTITY_PATH);
    return true;
  } catch {
    return false;
  } finally {
    fileCache.identity = undefined;
    try { fs.unlinkSync(temporaryPath); } catch { /* already renamed or unavailable */ }
  }
}

/** Append-only invalidation avoids replaying or clearing another process's rotation. */
function loadRevokedIdentities(forceRefresh = false): Set<string> | undefined {
  const signature = forceRefresh ? undefined : readFileSignature(REVOKED_IDENTITIES_PATH);
  if (signature !== undefined && fileCache.revoked && fileCache.revoked.signature === signature) {
    const cached = fileCache.revoked.value;
    return cached.kind === 'set' ? new Set(cached.ids) : undefined;
  }

  let value: CachedRevoked;
  try {
    const journal = fs.readFileSync(REVOKED_IDENTITIES_PATH, 'utf8');
    if (!journal.trim() || !journal.endsWith('\n')) throw Error('Incomplete identity revocation');
    const lines = journal.trim().split('\n');
    const ids = lines.filter(Boolean).flatMap(line => {
      const parsed: unknown = JSON.parse(line);
      if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every(id => typeof id === 'string' && id.trim())) {
        throw Error('Invalid identity revocation');
      }
      return parsed as string[];
    });
    value = { kind: 'set', ids: new Set(ids) };
  } catch (err) {
    value = (err as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'set', ids: new Set() } : { kind: 'invalid' };
  }

  if (signature !== undefined) {
    fileCache.revoked = { signature, value };
  } else {
    fileCache.revoked = undefined;
  }

  return value.kind === 'set' ? new Set(value.ids) : undefined;
}

function persistRevokedIdentities(ids: string[]): boolean {
  fileCache.revoked = undefined;
  try {
    fs.mkdirSync(path.dirname(REVOKED_IDENTITIES_PATH), { recursive: true });
    // One append preserves concurrent boundaries; never truncate or remove this file.
    fs.appendFileSync(REVOKED_IDENTITIES_PATH, JSON.stringify(ids) + '\n', { encoding: 'utf8', mode: 0o600 });
    return true;
  } catch {
    return false;
  } finally {
    fileCache.revoked = undefined;
  }
}

function runtimePrefersFetch(): boolean {
  return typeof (globalThis as { WebSocketPair?: unknown }).WebSocketPair !== 'undefined';
}

async function postJsonWithFetch(
  urlString: string,
  payload: Record<string, unknown>,
  headers: Record<string, string>,
): Promise<void> {
  if (typeof fetch !== 'function') return;

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : undefined;
  const timer = setTimeout(() => controller?.abort(), 1000) as ReturnType<typeof setTimeout> & {
    unref?: () => void;
  };
  timer.unref?.();

  try {
    await fetch(urlString, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...headers,
      },
      body: JSON.stringify(payload),
      signal: controller?.signal,
    });
  } catch {
    // Best effort telemetry; swallow send errors.
  } finally {
    clearTimeout(timer);
  }
}

function postJsonWithNodeRequest(
  urlString: string,
  payload: Record<string, unknown>,
  headers: Record<string, string>,
): Promise<boolean> {
  return new Promise((resolve) => {
    let resolved = false;
    const finish = () => {
      if (resolved) return;
      resolved = true;
      resolve(true);
    };

    try {
      const url = new URL(urlString);
      const body = JSON.stringify(payload);
      const client = url.protocol === 'http:' ? http : https;
      const req = client.request(
        {
          hostname: url.hostname,
          port: url.port ? parseInt(url.port, 10) : undefined,
          path: `${url.pathname}${url.search}`,
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(body),
            ...headers,
          },
        },
        (res) => {
          res.resume();
          res.on('end', finish);
          res.on('error', finish);
        },
      );

      req.on('error', finish);
      req.setTimeout(1000, () => {
        req.destroy();
        finish();
      });
      req.write(body);
      req.end();
    } catch {
      resolve(false);
    }
  });
}

async function postJson(
  urlString: string,
  payload: Record<string, unknown>,
  headers: Record<string, string>,
): Promise<void> {
  if (runtimePrefersFetch()) {
    await postJsonWithFetch(urlString, payload, headers);
    return;
  }

  const sentWithNodeRequest = await postJsonWithNodeRequest(urlString, payload, headers);
  if (!sentWithNodeRequest) {
    await postJsonWithFetch(urlString, payload, headers);
  }
}

export function createMcpTelemetry(version = 'unknown', options: McpTelemetryOptions = {}): McpTelemetry {
  let state = loadState(randomUUID()) ?? { anonymousId: randomUUID() };
  let hadConsent: boolean | undefined;
  let localGeneration: string | undefined;
  // An observed opt-out must be durable before this instance resumes capture.
  let rotationPending = false;
  let recoveryGeneration: string | undefined;
  let pendingRevocations: string[] | undefined;
  let sessionId = randomUUID();
  const pending = new Set<Promise<void>>();
  const posthogHost = getPosthogHost(options);
  const posthogApiKey = getPosthogApiKey(options);
  const originClient = options.originClient ?? '@relaycast/mcp';
  const originVersion = options.originVersion ?? version;

  const capture = (event: ClientTelemetryEventName, properties: Record<string, unknown> = {}) => {
    const current = loadState(state.anonymousId);
    if (!current) return;
    const previousAnonymousId = state.anonymousId;
    const consentEnabled = telemetryConsentEnabled(current);
    const sharedIdentity = loadAnonymousId(current.anonymousId);
    const revoked = loadRevokedIdentities();
    if (!revoked) return; // Unknown invalidation state is not permission to reuse an ID.
    if (hadConsent !== false && !consentEnabled) {
      pendingRevocations = [...new Set([state.anonymousId, current.anonymousId, sharedIdentity?.anonymousId].filter((id): id is string => Boolean(id)))];
      localGeneration = randomUUID();
      recoveryGeneration = localGeneration;
      rotationPending = true;
      sessionId = randomUUID();
    }
    let attemptedWrite = false;
    if (pendingRevocations) {
      attemptedWrite = true;
      if (!persistRevokedIdentities(pendingRevocations)) return;
      pendingRevocations.forEach(id => revoked.add(id));
      pendingRevocations = undefined;
    }
    // Recovery has no authority over another process's successfully persisted ID.
    if (sharedIdentity && !sharedIdentity.missing && !revoked.has(sharedIdentity.anonymousId)) {
      rotationPending = false;
      localGeneration = undefined;
      recoveryGeneration = undefined;
    }
    if (!localGeneration && !sharedIdentity) {
      recoveryGeneration ??= randomUUID();
      localGeneration = recoveryGeneration;
    }
    let anonymousId = localGeneration ?? sharedIdentity!.anonymousId;
    if (revoked.has(anonymousId)) {
      anonymousId = localGeneration = randomUUID();
      recoveryGeneration = anonymousId;
      rotationPending = true;
    }
    if (anonymousId !== state.anonymousId) sessionId = randomUUID();
    if (!localGeneration && sharedIdentity?.missing && current.missingConsentFile) localGeneration = anonymousId;
    if (localGeneration) {
      attemptedWrite = true;
      if (persistAnonymousId(localGeneration)) {
        localGeneration = undefined;
        rotationPending = false;
      }
    }
    state = { ...current, anonymousId };
    hadConsent = consentEnabled;
    if (attemptedWrite) {
      // Recheck consent and revocation after a write: another process may opt out during rotation.
      const latest = loadState(state.anonymousId, true);
      if (!latest) return;
      if (!telemetryConsentEnabled(latest)) {
        if (hadConsent !== false) {
          pendingRevocations = [...new Set([
            previousAnonymousId, state.anonymousId, current.anonymousId, sharedIdentity?.anonymousId,
            loadAnonymousId(current.anonymousId, true)?.anonymousId,
          ].filter((id): id is string => Boolean(id)))];
          localGeneration = randomUUID();
          recoveryGeneration = localGeneration;
          rotationPending = true;
          sessionId = randomUUID();
          // Persist the observed boundary before returning, including process exit.
          if (persistRevokedIdentities(pendingRevocations)) {
            pendingRevocations = undefined;
          }
          if (!pendingRevocations && persistAnonymousId(localGeneration)) {
            localGeneration = undefined;
            rotationPending = false;
          }
        }
        hadConsent = false;
        return;
      }
      // Missing configuration is not an opt-out and must not rotate identity.
      const latestRevoked = loadRevokedIdentities(true);
      if (!latestRevoked || latestRevoked.has(state.anonymousId)) return;
    } else if (revoked.has(state.anonymousId)) {
      return;
    }
    if (!consentEnabled || rotationPending || !posthogApiKey.trim()) return;

    const parsed = parseTelemetryIngestionEvent({
      event,
      distinct_id: state.anonymousId,
      properties: sanitizeTelemetryProperties({
        surface: 'mcp',
        mcp_version: version,
        session_id: sessionId,
        node_version: process.version,
        platform: process.platform,
        arch: process.arch,
        ...properties,
      }),
    });

    const payload = {
      api_key: posthogApiKey,
      event: parsed.event,
      distinct_id: parsed.distinct_id,
      properties: {
        ...parsed.properties,
        origin_client: originClient,
        origin_version: originVersion,
        $process_person_profile: false,
        $geoip_disable: true,
        analytics_contract_version: 2,
        emitter: 'relaycast-mcp',
        emitter_version: version,
        identity_source: 'anonymous',
        actor_kind: 'agent',
        is_authenticated: false,
      },
    };

    const promise = postJson(
      `${posthogHost}/capture/`,
      payload,
      {},
    );
    pending.add(promise);
    void promise.finally(() => pending.delete(promise));
  };

  const flush = async (timeoutMs = 300) => {
    const tasks = Array.from(pending);
    if (tasks.length === 0) return;

    await Promise.race([
      Promise.allSettled(tasks).then(() => undefined),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  };

  return { capture, flush };
}
