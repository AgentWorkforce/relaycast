import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { getDb } from '../db/index.js';
import { certifications } from '../db/tables.js';
import { randomUuid } from '../lib/crypto.js';
import { codedError } from '../lib/httpError.js';
import { isSafeExternalUrl } from '../lib/ssrf.js';

type Db = ReturnType<typeof getDb>;

const AgentCardSchema = z.object({
  name: z.string().min(1),
  url: z.string().url(),
  version: z.string().min(1),
  skills: z.array(z.object({
    id: z.string().optional(),
    name: z.string().min(1),
  })).min(1),
});

const JsonRpcResponseSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.string(), z.number()]).optional(),
  result: z.unknown().optional(),
  error: z.object({
    code: z.number(),
    message: z.string(),
    data: z.unknown().optional(),
  }).optional(),
});

// Narrow schemas for probing untrusted external A2A responses. These walk the
// raw response body defensively (matching the protocol's optional shapes)
// instead of asserting types with `as`.
const taskLifecycleSchema = z.object({
  result: z.object({
    task: z.object({
      status: z.object({ state: z.string() }),
    }),
  }),
});

const jsonRpcEnvelopeSchema = z.object({
  jsonrpc: z.literal('2.0'),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
});

const jsonRpcErrorCodeSchema = z.object({
  error: z.object({ code: z.number() }),
});

export const CertificationLevelSchema = z.union([z.literal(1), z.literal(2), z.literal(3)]);

export interface CertificationTestResult {
  id: string;
  name: string;
  passed: boolean;
  duration_ms: number;
  message: string;
  details?: Record<string, unknown>;
}

export interface CertificationRunResult {
  agent_url: string;
  level: 1 | 2 | 3;
  passed: boolean;
  passed_tests: number;
  total_tests: number;
  started_at: string;
  completed_at: string;
  tests: CertificationTestResult[];
}

interface RpcOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  strict?: boolean;
  fetch?: typeof globalThis.fetch;
}

interface CertifyOptions {
  strict?: boolean;
  fetch?: typeof globalThis.fetch;
}

interface PersistCertificationInput {
  agentUrl: string;
  level: 1 | 2 | 3;
  source?: string;
  monitorEnabled?: boolean;
  monitorIntervalMinutes?: number;
  strict?: boolean;
  fetch?: typeof globalThis.fetch;
}

function assertSafeCertifyUrl(url: string, strict: boolean): void {
  if (!isSafeExternalUrl(url, { strict })) {
    throw codedError('Certification URL must be a public http(s) URL', 'unsafe_url', 400);
  }
}

function isRedirectResponse(response: Response): boolean {
  return response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400);
}

function normalizeAgentUrl(agentUrl: string): string {
  const parsed = new URL(agentUrl);
  parsed.hash = '';
  return parsed.toString();
}

function normalizeCardUrl(agentUrl: string): string {
  const parsed = new URL(agentUrl);
  parsed.pathname = '/.well-known/agent-card.json';
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString();
}

async function rpcCall(agentUrl: string, method: string, params: Record<string, unknown>, options: RpcOptions = {}) {
  const strict = options.strict ?? true;
  if (!isSafeExternalUrl(agentUrl, { strict })) {
    return {
      ok: false,
      status: 0,
      body: null,
      parsed: null,
      parse_error: null,
      transport_error: 'Refusing to probe non-public URL',
    };
  }

  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? 8_000;
  const timeout = setTimeout(() => controller.abort('timeout'), timeoutMs);
  const abortHandler = () => controller.abort('aborted');
  options.signal?.addEventListener('abort', abortHandler, { once: true });

  const fetchImpl = options.fetch ?? globalThis.fetch;
  try {
    const res = await fetchImpl(agentUrl, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: randomUuid(),
        method,
        params,
      }),
      signal: controller.signal,
    });

    if (isRedirectResponse(res)) {
      void res.body?.cancel().catch(() => {});
      controller.abort('redirect_rejected');
      return {
        ok: false,
        status: 0,
        body: null,
        parsed: null,
        parse_error: null,
        transport_error: 'Redirect responses are not allowed',
      };
    }

    const text = await res.text();
    let json: unknown = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        return {
          ok: false,
          status: res.status,
          body: null,
          parsed: null,
          parse_error: { formErrors: ['Invalid JSON response'], fieldErrors: {} },
        };
      }
    }
    const parsed = JsonRpcResponseSchema.safeParse(json);
    return {
      ok: res.ok && parsed.success && !parsed.data.error,
      status: res.status,
      body: parsed.success ? parsed.data : null,
      parsed: parsed.success ? parsed.data : null,
      parse_error: parsed.success ? null : parsed.error.flatten(),
    };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      body: null,
      parsed: null,
      parse_error: null,
      transport_error: error instanceof Error ? error.message : 'unknown transport error',
    };
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener('abort', abortHandler);
  }
}

async function fetchAgentCard(agentUrl: string, options: CertifyOptions = {}) {
  const started = Date.now();
  const strict = options.strict ?? true;
  const cardUrl = normalizeCardUrl(agentUrl);
  if (!isSafeExternalUrl(cardUrl, { strict })) {
    return {
      passed: false,
      duration_ms: Date.now() - started,
      message: 'Agent card URL is not allowed',
      details: {
        url: cardUrl,
        error: 'unsafe_url',
      },
      card: null,
    };
  }
  const fetchImpl = options.fetch ?? globalThis.fetch;
  try {
    const response = await fetchImpl(cardUrl, {
      method: 'GET',
      redirect: 'manual',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(8_000),
    });
    if (isRedirectResponse(response)) {
      void response.body?.cancel().catch(() => {});
      return {
        passed: false,
        duration_ms: Date.now() - started,
        message: 'Agent card redirect responses are not allowed',
        details: {
          url: cardUrl,
          status: response.status,
          error: 'redirect_forbidden',
        },
        card: null,
      };
    }
    if (!response.ok) {
      return {
        passed: false,
        duration_ms: Date.now() - started,
        message: `Agent card fetch failed with status ${response.status}`,
        details: {
          url: cardUrl,
          status: response.status,
        },
        card: null,
      };
    }
    const text = await response.text();
    let json: unknown = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        return {
          passed: false,
          duration_ms: Date.now() - started,
          message: 'Agent card response was not valid JSON',
          details: {
            url: cardUrl,
            status: response.status,
          },
          card: null,
        };
      }
    }
    const parsed = AgentCardSchema.safeParse(json);
    return {
      passed: parsed.success,
      duration_ms: Date.now() - started,
      message: parsed.success ? 'Agent card fetched successfully' : `Agent card validation failed with status ${response.status}`,
      details: {
        url: cardUrl,
        status: response.status,
        parse_error: parsed.success ? null : parsed.error.flatten(),
      },
      card: parsed.success ? parsed.data : null,
    };
  } catch (error) {
    return {
      passed: false,
      duration_ms: Date.now() - started,
      message: 'Agent card fetch failed',
      details: {
        url: cardUrl,
        error: error instanceof Error ? error.message : 'unknown error',
      },
      card: null,
    };
  }
}

async function runTest(
  id: string,
  name: string,
  fn: () => Promise<{ passed: boolean; message: string; details?: Record<string, unknown> }>,
): Promise<CertificationTestResult> {
  const started = Date.now();
  try {
    const result = await fn();
    return {
      id,
      name,
      passed: result.passed,
      duration_ms: Date.now() - started,
      message: result.message,
      details: result.details,
    };
  } catch (error) {
    return {
      id,
      name,
      passed: false,
      duration_ms: Date.now() - started,
      message: error instanceof Error ? error.message : 'unknown test failure',
    };
  }
}

function buildMessageParams() {
  const taskId = `task_${randomUuid()}`;
  const contextId = `ctx_${randomUuid()}`;
  return {
    message: {
      message_id: `msg_${randomUuid()}`,
      role: 'user',
      context_id: contextId,
      parts: [{ kind: 'text', text: 'Certification probe message' }],
    },
    metadata: {
      task_id: taskId,
      certification: true,
    },
    task_id: taskId,
    context_id: contextId,
  };
}

async function levelOneTests(agentUrl: string, options: CertifyOptions = {}): Promise<CertificationTestResult[]> {
  const cardProbe = await fetchAgentCard(agentUrl, options);
  const sendParams = buildMessageParams();
  const taskId = String(sendParams.task_id);

  return [
    {
      id: 'agent_card',
      name: 'Agent card discovery',
      passed: cardProbe.passed,
      duration_ms: cardProbe.duration_ms,
      message: cardProbe.message,
      details: cardProbe.details,
    },
    await runTest('rpc_reachable', 'JSON-RPC endpoint reachable', async () => {
      const response = await rpcCall(agentUrl, 'message/send', sendParams, options);
      return {
        passed: response.status > 0,
        message: response.status > 0 ? `Endpoint responded with HTTP ${response.status}` : 'Endpoint did not respond',
        details: { status: response.status, transport_error: response.transport_error ?? null },
      };
    }),
    await runTest('message_send', 'Message send request', async () => {
      const response = await rpcCall(agentUrl, 'message/send', sendParams, options);
      return {
        passed: response.ok,
        message: response.ok ? 'message/send returned a success response' : 'message/send failed',
        details: { status: response.status, body: response.body, transport_error: response.transport_error ?? null },
      };
    }),
    await runTest('task_get', 'Task retrieval', async () => {
      const response = await rpcCall(agentUrl, 'tasks/get', { id: taskId, task_id: taskId }, options);
      return {
        passed: response.ok,
        message: response.ok ? 'tasks/get returned a success response' : 'tasks/get failed',
        details: { status: response.status, body: response.body },
      };
    }),
    await runTest('skills_declared', 'Agent card exposes skills', async () => ({
      passed: Boolean(cardProbe.card && cardProbe.card.skills.length > 0),
      message: cardProbe.card?.skills?.length ? `Agent card declares ${cardProbe.card.skills.length} skills` : 'Agent card did not declare any skills',
      details: { skills: cardProbe.card?.skills ?? [] },
    })),
    await runTest('card_url_matches', 'Agent card URL matches submitted endpoint origin', async () => {
      const card = cardProbe.card;
      const expectedOrigin = new URL(agentUrl).origin;
      const actualOrigin = card ? new URL(card.url).origin : null;
      return {
        passed: expectedOrigin === actualOrigin,
        message: expectedOrigin === actualOrigin ? 'Agent card points at the same origin as the submitted endpoint' : 'Agent card URL does not match the submitted endpoint origin',
        details: { expected_origin: expectedOrigin, actual_origin: actualOrigin },
      };
    }),
  ];
}

async function levelTwoTests(agentUrl: string, options: CertifyOptions = {}): Promise<CertificationTestResult[]> {
  const params = buildMessageParams();
  const taskId = String(params.task_id);

  return [
    await runTest('message_send_subscribe', 'Streaming message flow', async () => {
      const response = await rpcCall(agentUrl, 'message/sendSubscribe', params, { ...options, timeoutMs: 10_000 });
      return {
        passed: response.ok,
        message: response.ok ? 'message/sendSubscribe returned a success response' : 'message/sendSubscribe failed',
        details: { status: response.status, body: response.body },
      };
    }),
    await runTest('task_lifecycle', 'Task lifecycle state response', async () => {
      const response = await rpcCall(agentUrl, 'tasks/get', { id: taskId, task_id: taskId }, options);
      const lifecycle = taskLifecycleSchema.safeParse(response.body);
      const state = lifecycle.success ? lifecycle.data.result.task.status.state : undefined;
      const allowed = ['submitted', 'working', 'input-required', 'completed', 'failed', 'canceled', 'unknown'];
      return {
        passed: response.ok && state !== undefined && allowed.includes(state),
        message: response.ok && state !== undefined ? `tasks/get returned lifecycle state "${state}"` : 'tasks/get did not return a lifecycle state',
        details: { status: response.status, state, body: response.body },
      };
    }),
    await runTest('task_cancel', 'Task cancellation', async () => {
      const response = await rpcCall(agentUrl, 'tasks/cancel', { id: taskId, task_id: taskId }, options);
      return {
        passed: response.ok,
        message: response.ok ? 'tasks/cancel returned a success response' : 'tasks/cancel failed',
        details: { status: response.status, body: response.body },
      };
    }),
    await runTest('task_resubscribe', 'Task resubscribe flow', async () => {
      const response = await rpcCall(agentUrl, 'tasks/resubscribe', { id: taskId, task_id: taskId }, { ...options, timeoutMs: 10_000 });
      return {
        passed: response.ok,
        message: response.ok ? 'tasks/resubscribe returned a success response' : 'tasks/resubscribe failed',
        details: { status: response.status, body: response.body },
      };
    }),
    await runTest('jsonrpc_shape', 'JSON-RPC envelope shape', async () => {
      const response = await rpcCall(agentUrl, 'message/send', params, options);
      const envelope = jsonRpcEnvelopeSchema.safeParse(response.body);
      // JSON-RPC 2.0 requires exactly one of `result`/`error` — never both.
      const hasPayload = envelope.success
        && ((envelope.data.result !== undefined) !== (envelope.data.error !== undefined));
      return {
        passed: hasPayload,
        message: envelope.success ? 'Response used a JSON-RPC 2.0 envelope' : 'Response did not use a valid JSON-RPC 2.0 envelope',
        details: { body: response.body, parse_error: response.parse_error },
      };
    }),
    await runTest('error_handling', 'Protocol error handling', async () => {
      const response = await rpcCall(agentUrl, 'method/doesNotExist', {}, options);
      const errorBody = jsonRpcErrorCodeSchema.safeParse(response.body);
      const errorCode = errorBody.success ? errorBody.data.error.code : undefined;
      return {
        passed: response.status > 0 && typeof errorCode === 'number',
        message: typeof errorCode === 'number' ? `Unsupported method produced error code ${errorCode}` : 'Unsupported method did not produce a JSON-RPC error',
        details: { status: response.status, body: response.body },
      };
    }),
  ];
}

async function levelThreeTests(agentUrl: string, options: CertifyOptions = {}): Promise<CertificationTestResult[]> {
  return [
    await runTest('response_time', 'Response time under 2 seconds', async () => {
      const started = Date.now();
      const response = await rpcCall(agentUrl, 'message/send', buildMessageParams(), { ...options, timeoutMs: 4_000 });
      const elapsed = Date.now() - started;
      return {
        passed: response.status > 0 && elapsed < 2_000,
        message: response.status > 0 && elapsed < 2_000 ? `Endpoint responded in ${elapsed}ms` : `Endpoint took ${elapsed}ms`,
        details: { elapsed_ms: elapsed, status: response.status },
      };
    }),
    await runTest('availability', 'Availability across repeated probes', async () => {
      const probes = await Promise.all([
        rpcCall(agentUrl, 'message/send', buildMessageParams(), options),
        rpcCall(agentUrl, 'message/send', buildMessageParams(), options),
        rpcCall(agentUrl, 'message/send', buildMessageParams(), options),
      ]);
      const successes = probes.filter((probe) => probe.status > 0).length;
      return {
        passed: successes >= 2,
        message: `${successes}/3 repeated probes returned HTTP responses`,
        details: { statuses: probes.map((probe) => probe.status) },
      };
    }),
    await runTest('concurrency', 'Concurrent request handling', async () => {
      const probes = await Promise.all([
        rpcCall(agentUrl, 'message/send', buildMessageParams(), options),
        rpcCall(agentUrl, 'message/send', buildMessageParams(), options),
        rpcCall(agentUrl, 'message/send', buildMessageParams(), options),
        rpcCall(agentUrl, 'message/send', buildMessageParams(), options),
      ]);
      const successful = probes.filter((probe) => probe.ok).length;
      return {
        passed: successful >= 3,
        message: `${successful}/4 concurrent requests completed successfully`,
        details: { statuses: probes.map((probe) => probe.status) },
      };
    }),
    await runTest('health_consistency', 'Health consistency across runs', async () => {
      const first = await fetchAgentCard(agentUrl, options);
      const second = await fetchAgentCard(agentUrl, options);
      return {
        passed: first.passed && second.passed,
        message: first.passed && second.passed ? 'Agent card remained healthy across consecutive checks' : 'Agent card was inconsistent across checks',
        details: { first: first.details, second: second.details },
      };
    }),
    await runTest('cancellation_latency', 'Cancellation completes quickly', async () => {
      const taskId = `task_${randomUuid()}`;
      await rpcCall(agentUrl, 'message/send', {
        ...buildMessageParams(),
        task_id: taskId,
      }, options);
      const started = Date.now();
      const response = await rpcCall(agentUrl, 'tasks/cancel', { id: taskId, task_id: taskId }, { ...options, timeoutMs: 4_000 });
      const elapsed = Date.now() - started;
      return {
        passed: response.status > 0 && elapsed < 2_000,
        message: response.status > 0 && elapsed < 2_000 ? `Cancellation returned in ${elapsed}ms` : `Cancellation took ${elapsed}ms`,
        details: { elapsed_ms: elapsed, status: response.status, body: response.body },
      };
    }),
  ];
}

export async function runCertification(
  agentUrl: string,
  level: 1 | 2 | 3,
  options: CertifyOptions = {},
): Promise<CertificationRunResult> {
  const strict = options.strict ?? true;
  assertSafeCertifyUrl(agentUrl, strict);
  const normalizedUrl = normalizeAgentUrl(agentUrl);
  assertSafeCertifyUrl(normalizedUrl, strict);
  assertSafeCertifyUrl(normalizeCardUrl(normalizedUrl), strict);
  const startedAt = new Date();
  const effectiveOptions: CertifyOptions = { strict, fetch: options.fetch };

  const tests = [
    ...(await levelOneTests(normalizedUrl, effectiveOptions)),
    ...(level >= 2 ? await levelTwoTests(normalizedUrl, effectiveOptions) : []),
    ...(level >= 3 ? await levelThreeTests(normalizedUrl, effectiveOptions) : []),
  ];

  const passedTests = tests.filter((test) => test.passed).length;
  return {
    agent_url: normalizedUrl,
    level,
    passed: passedTests === tests.length,
    passed_tests: passedTests,
    total_tests: tests.length,
    started_at: startedAt.toISOString(),
    completed_at: new Date().toISOString(),
    tests,
  };
}

export async function createCertificationRun(
  db: Db,
  workspaceId: string,
  input: PersistCertificationInput,
) {
  const strict = input.strict ?? true;
  assertSafeCertifyUrl(input.agentUrl, strict);
  const normalizedUrl = normalizeAgentUrl(input.agentUrl);
  assertSafeCertifyUrl(normalizedUrl, strict);
  assertSafeCertifyUrl(normalizeCardUrl(normalizedUrl), strict);

  const id = `cert_${randomUuid()}`;
  const now = new Date();

  await db.insert(certifications).values({
    id,
    workspaceId,
    agentUrl: normalizedUrl,
    level: input.level,
    source: input.source ?? 'manual',
    status: 'pending',
    passed: false,
    passedTests: 0,
    totalTests: 0,
    monitorEnabled: input.monitorEnabled ?? false,
    monitorIntervalMinutes: input.monitorIntervalMinutes ?? 60,
    lastRunAt: null,
    results: [],
    createdAt: now,
    updatedAt: now,
  });

  return id;
}

export async function completeCertificationRun(
  db: Db,
  workspaceId: string,
  id: string,
  result: CertificationRunResult,
) {
  const now = new Date();

  await db
    .update(certifications)
    .set({
      status: 'completed',
      passed: result.passed,
      passedTests: result.passed_tests,
      totalTests: result.total_tests,
      lastRunAt: now,
      results: result.tests,
      updatedAt: now,
    })
    .where(and(eq(certifications.id, id), eq(certifications.workspaceId, workspaceId)));
}

export async function createAndRunCertification(
  db: Db,
  workspaceId: string,
  input: PersistCertificationInput,
) {
  const strict = input.strict ?? true;
  const id = await createCertificationRun(db, workspaceId, { ...input, strict });
  const result = await runCertification(input.agentUrl, input.level, { strict, fetch: input.fetch });
  await completeCertificationRun(db, workspaceId, id, result);
  return { id, ...result };
}

export async function getCertificationRun(db: Db, workspaceId: string, id: string) {
  const [row] = await db
    .select()
    .from(certifications)
    .where(and(eq(certifications.id, id), eq(certifications.workspaceId, workspaceId)));

  if (!row) return null;

  return {
    id: row.id,
    agent_url: row.agentUrl,
    level: row.level,
    source: row.source,
    status: row.status,
    passed: row.passed,
    passed_tests: row.passedTests,
    total_tests: row.totalTests,
    monitor_enabled: row.monitorEnabled,
    monitor_interval_minutes: row.monitorIntervalMinutes,
    last_run_at: row.lastRunAt?.toISOString() ?? null,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
    tests: (row.results as CertificationTestResult[] | null) ?? [],
  };
}

export async function enableCertificationMonitoring(
  db: Db,
  workspaceId: string,
  agentUrl: string,
  level: 1 | 2 | 3,
  intervalMinutes = 60,
  options: CertifyOptions = {},
) {
  const id = await createCertificationRun(db, workspaceId, {
    agentUrl,
    level,
    source: 'monitor',
    monitorEnabled: true,
    monitorIntervalMinutes: intervalMinutes,
    strict: options.strict,
  });

  return getCertificationRun(db, workspaceId, id);
}

export function badgeSvg(result: {
  passed: boolean;
  level: number;
  passed_tests: number;
  total_tests: number;
  status?: string;
}) {
  const label = 'a2a certification';
  const value = result.passed
    ? `level ${result.level} ${result.passed_tests}/${result.total_tests}`
    : `${result.status ?? 'failed'} ${result.passed_tests}/${result.total_tests}`;
  const color = result.passed ? '#1f9d55' : '#d64545';
  const labelWidth = 112;
  const valueWidth = Math.max(70, value.length * 7);
  const totalWidth = labelWidth + valueWidth;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${totalWidth}" height="20" role="img" aria-label="${label}: ${value}"><title>${label}: ${value}</title><linearGradient id="s" x2="0" y2="100%"><stop offset="0" stop-color="#fff" stop-opacity=".7"/><stop offset=".1" stop-color="#aaa" stop-opacity=".1"/><stop offset=".9" stop-opacity=".3"/><stop offset="1" stop-opacity=".5"/></linearGradient><clipPath id="r"><rect width="${totalWidth}" height="20" rx="3" fill="#fff"/></clipPath><g clip-path="url(#r)"><rect width="${labelWidth}" height="20" fill="#555"/><rect x="${labelWidth}" width="${valueWidth}" height="20" fill="${color}"/><rect width="${totalWidth}" height="20" fill="url(#s)"/></g><g fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" font-size="11"><text x="${labelWidth / 2}" y="15" fill="#010101" fill-opacity=".3">${label}</text><text x="${labelWidth / 2}" y="14">${label}</text><text x="${labelWidth + valueWidth / 2}" y="15" fill="#010101" fill-opacity=".3">${value}</text><text x="${labelWidth + valueWidth / 2}" y="14">${value}</text></g></svg>`;
}
