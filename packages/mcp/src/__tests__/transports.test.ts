import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const createdServers = vi.hoisted(() => [] as Array<{
  close: ReturnType<typeof vi.fn>;
  connect: ReturnType<typeof vi.fn>;
  transport?: { onclose?: () => void; close: ReturnType<typeof vi.fn>; sessionId?: string };
}>);

const createTelemetryMock = vi.hoisted(() =>
  vi.fn(() => ({
    capture: vi.fn(),
    flush: vi.fn().mockResolvedValue(undefined),
  })),
);

vi.mock('../telemetry.js', () => ({
  createMcpTelemetry: createTelemetryMock,
}));

vi.mock('@relaycast/sdk/internal', () => ({
  createInternalRelayCast: vi.fn(() => ({
    workspace: { info: vi.fn().mockResolvedValue({ name: 'test-ws' }) },
    agents: { register: vi.fn().mockResolvedValue({ token: 'at_test' }) },
    as: vi.fn(() => ({ inbox: vi.fn().mockResolvedValue({}) })),
  })),
  createInternalWsClient: vi.fn(() => ({
    on: vi.fn().mockReturnValue(() => {}),
    connect: vi.fn(),
    disconnect: vi.fn(),
  })),
}));

import { createHttpHandler } from '../transports.js';
import * as serverModule from '../server.js';

interface MockResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

async function sendMockRequest(
  handler: ReturnType<typeof createHttpHandler>,
  method: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<MockResponse> {
  const payload = body === undefined ? '' : JSON.stringify(body);
  const req = Readable.from(payload ? [Buffer.from(payload)] : []) as unknown as IncomingMessage;
  req.method = method;
  req.url = '/mcp';
  req.httpVersion = '1.1';
  req.headers = {
    host: '127.0.0.1',
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    ...(payload ? { 'content-length': String(Buffer.byteLength(payload)) } : {}),
    ...Object.fromEntries(
      Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
    ),
  };
  req.rawHeaders = Object.entries(req.headers).flat() as string[];

  let status = 200;
  const responseHeaders: Record<string, string> = {};
  const chunks: Buffer[] = [];
  const emitter = new EventEmitter();

  const res = Object.assign(emitter, {
    headersSent: false,
    writableEnded: false,
    statusCode: 200,
    setHeader(name: string, value: string | number | readonly string[]) {
      responseHeaders[name.toLowerCase()] = Array.isArray(value)
        ? value.join(', ')
        : String(value);
      return res;
    },
    getHeader(name: string) {
      return responseHeaders[name.toLowerCase()];
    },
    getHeaderNames() {
      return Object.keys(responseHeaders);
    },
    hasHeader(name: string) {
      return name.toLowerCase() in responseHeaders;
    },
    removeHeader(name: string) {
      delete responseHeaders[name.toLowerCase()];
    },
    writeHead(code: number, hdrs?: Record<string, string | number | readonly string[]>) {
      status = code;
      res.statusCode = code;
      res.headersSent = true;
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) {
          res.setHeader(k, v);
        }
      }
      return res;
    },
    flushHeaders() {
      res.headersSent = true;
    },
    write(chunk: unknown) {
      if (chunk !== undefined) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      }
      return true;
    },
    end(chunk?: unknown) {
      if (chunk !== undefined && typeof chunk !== 'function') {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      }
      res.headersSent = true;
      res.writableEnded = true;
      emitter.emit('finish');
      emitter.emit('close');
      return res;
    },
  }) as unknown as ServerResponse;

  await handler.handleRequest(req, res);

  return {
    status,
    headers: responseHeaders,
    body: Buffer.concat(chunks).toString('utf8'),
  };
}

const initPayload = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'http-test', version: '1.0.0' },
  },
};

describe('createHttpHandler', () => {
  const handlers: ReturnType<typeof createHttpHandler>[] = [];
  let createServerSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    createdServers.length = 0;
    const realCreate = serverModule.createRelayMcpServer;
    createServerSpy = vi.spyOn(serverModule, 'createRelayMcpServer').mockImplementation((opts) => {
      const mcpServer = realCreate(opts);
      const origClose = mcpServer.close.bind(mcpServer);
      const origConnect = mcpServer.connect.bind(mcpServer);
      const record: (typeof createdServers)[number] = {
        close: vi.fn(async () => origClose()),
        connect: vi.fn(async (transport) => {
          record.transport = transport as unknown as (typeof createdServers)[number]['transport'];
          return origConnect(transport);
        }),
      };
      mcpServer.close = record.close;
      mcpServer.connect = record.connect;
      createdServers.push(record);
      return mcpServer;
    });
  });

  afterEach(async () => {
    createServerSpy.mockRestore();
    await Promise.allSettled(handlers.splice(0).map((h) => h.close()));
  });

  it('returns 404 JSON-RPC error immediately for unknown mcp-session-id without allocating a session', async () => {
    const handler = createHttpHandler({});
    handlers.push(handler);

    const res = await sendMockRequest(
      handler,
      'POST',
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { 'mcp-session-id': 'does-not-exist' },
    );

    expect(res.status).toBe(404);
    expect(JSON.parse(res.body)).toEqual({
      jsonrpc: '2.0',
      error: { code: -32001, message: 'Session not found' },
      id: null,
    });
    expect(createServerSpy).not.toHaveBeenCalled();
    expect(createTelemetryMock).not.toHaveBeenCalled();
  });

  it('returns 404 JSON-RPC error for an empty mcp-session-id header', async () => {
    const handler = createHttpHandler({});
    handlers.push(handler);

    const res = await sendMockRequest(handler, 'POST', initPayload, { 'mcp-session-id': '' });
    expect(res.status).toBe(404);
    expect(JSON.parse(res.body)).toMatchObject({
      jsonrpc: '2.0',
      error: { code: -32001, message: 'Session not found' },
    });
    expect(createServerSpy).not.toHaveBeenCalled();
  });

  it('isolates sessions per handler instance', async () => {
    const handlerA = createHttpHandler({});
    const handlerB = createHttpHandler({});
    handlers.push(handlerA, handlerB);

    const init = await sendMockRequest(handlerA, 'POST', initPayload);
    expect(init.status).toBe(200);
    const sessionId = init.headers['mcp-session-id'];
    expect(sessionId).toBeTruthy();

    expect(handlerA.hasSession(sessionId)).toBe(true);
    expect(handlerB.hasSession(sessionId)).toBe(false);

    const crossRes = await sendMockRequest(
      handlerB,
      'POST',
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { 'mcp-session-id': sessionId },
    );
    expect(crossRes.status).toBe(404);
  });

  it('closes mcpServer once when transport closes via HTTP DELETE (no double-close recursion)', async () => {
    const onCreated = vi.fn();
    const onClosed = vi.fn();
    const handler = createHttpHandler({}, { onCreated, onClosed });
    handlers.push(handler);

    const init = await sendMockRequest(handler, 'POST', initPayload);
    expect(init.status).toBe(200);
    const sessionId = init.headers['mcp-session-id'];
    expect(onCreated).toHaveBeenCalledWith(sessionId);
    expect(createdServers).toHaveLength(1);
    const closeSpy = createdServers[0]!.close;

    const del = await sendMockRequest(handler, 'DELETE', undefined, {
      'mcp-session-id': sessionId,
    });
    expect(del.status).toBe(200);
    await new Promise((r) => setTimeout(r, 10));

    expect(handler.hasSession(sessionId)).toBe(false);
    expect(onClosed).toHaveBeenCalledTimes(1);
    expect(onClosed).toHaveBeenCalledWith(sessionId);
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it('triggers mcpServer.close() when transport.onclose fires directly without recursion', async () => {
    const onClosed = vi.fn();
    const handler = createHttpHandler({}, { onClosed });
    handlers.push(handler);

    const init = await sendMockRequest(handler, 'POST', initPayload);
    const sessionId = init.headers['mcp-session-id'];
    const record = createdServers[0]!;

    record.transport!.onclose?.();
    await new Promise((r) => setTimeout(r, 10));

    expect(handler.hasSession(sessionId)).toBe(false);
    expect(onClosed).toHaveBeenCalledTimes(1);
    expect(onClosed).toHaveBeenCalledWith(sessionId);
    expect(record.close).toHaveBeenCalledTimes(1);
  });

  it('evicts idle sessions past sessionTtlMs and closes their servers', async () => {
    let nowMs = 1_000;
    const onClosed = vi.fn();
    const handler = createHttpHandler({}, { onClosed }, {
      sessionTtlMs: 5_000,
      now: () => nowMs,
    });
    handlers.push(handler);

    const init = await sendMockRequest(handler, 'POST', initPayload);
    const sessionId = init.headers['mcp-session-id'];
    const closeSpy = createdServers[0]!.close;

    // Activity refreshes TTL.
    nowMs = 4_000;
    const ping = await sendMockRequest(
      handler,
      'POST',
      { jsonrpc: '2.0', id: 2, method: 'ping' },
      { 'mcp-session-id': sessionId },
    );
    expect(ping.status).toBe(200);

    // Not yet expired relative to last activity at 4_000.
    nowMs = 8_999;
    expect(handler.hasSession(sessionId)).toBe(true);
    expect(closeSpy).not.toHaveBeenCalled();

    // Now idle for 5_000ms.
    nowMs = 9_000;
    expect(handler.hasSession(sessionId)).toBe(false);
    await new Promise((r) => setTimeout(r, 10));
    expect(onClosed).toHaveBeenCalledTimes(1);
    expect(onClosed).toHaveBeenCalledWith(sessionId);
    expect(closeSpy).toHaveBeenCalledTimes(1);

    const after = await sendMockRequest(
      handler,
      'POST',
      { jsonrpc: '2.0', id: 3, method: 'ping' },
      { 'mcp-session-id': sessionId },
    );
    expect(after.status).toBe(404);
  });

  it('evicts the least-recently-used session when maxSessions is exceeded', async () => {
    let nowMs = 1_000;
    const onClosed = vi.fn();
    const handler = createHttpHandler({}, { onClosed }, {
      maxSessions: 2,
      sessionTtlMs: 60_000,
      now: () => nowMs,
    });
    handlers.push(handler);

    const init1 = await sendMockRequest(handler, 'POST', initPayload);
    const id1 = init1.headers['mcp-session-id'];
    const close1 = createdServers[0]!.close;

    nowMs = 2_000;
    const init2 = await sendMockRequest(handler, 'POST', initPayload);
    const id2 = init2.headers['mcp-session-id'];
    const close2 = createdServers[1]!.close;

    // Touch session 1 so session 2 becomes LRU.
    nowMs = 3_000;
    const touch1 = await sendMockRequest(
      handler,
      'POST',
      { jsonrpc: '2.0', id: 2, method: 'ping' },
      { 'mcp-session-id': id1 },
    );
    expect(touch1.status).toBe(200);

    // Creating session 3 should evict session 2 (LRU), keeping 1 and 3.
    nowMs = 4_000;
    const init3 = await sendMockRequest(handler, 'POST', initPayload);
    const id3 = init3.headers['mcp-session-id'];
    await new Promise((r) => setTimeout(r, 10));

    expect(handler.hasSession(id1)).toBe(true);
    expect(handler.hasSession(id2)).toBe(false);
    expect(handler.hasSession(id3)).toBe(true);
    expect(close1).not.toHaveBeenCalled();
    expect(close2).toHaveBeenCalledTimes(1);
    expect(onClosed).toHaveBeenCalledTimes(1);
    expect(onClosed).toHaveBeenCalledWith(id2);
  });

  it('closes temporary mcpServer if a non-initialize request establishes no session', async () => {
    const handler = createHttpHandler({});
    handlers.push(handler);

    const res = await sendMockRequest(handler, 'POST', {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
    });
    expect(res.status).toBe(400);
    expect(createdServers).toHaveLength(1);
    expect(createdServers[0]!.close).toHaveBeenCalledTimes(1);
  });

  it('skips idle TTL eviction and prefers idle victims on LRU while an SSE stream is open', async () => {
    let nowMs = 1_000;
    const onClosed = vi.fn();
    const handler = createHttpHandler({}, { onClosed }, {
      maxSessions: 2,
      sessionTtlMs: 5_000,
      now: () => nowMs,
    });
    handlers.push(handler);

    const init1 = await sendMockRequest(handler, 'POST', initPayload);
    const id1 = init1.headers['mcp-session-id'];
    const close1 = createdServers[0]!.close;

    // Open a long-lived SSE GET stream on session 1 (response remains open).
    const sseReq = Readable.from([]) as unknown as IncomingMessage;
    sseReq.method = 'GET';
    sseReq.url = '/mcp';
    sseReq.httpVersion = '1.1';
    sseReq.headers = {
      host: '127.0.0.1',
      accept: 'text/event-stream',
      'mcp-session-id': id1,
    };
    sseReq.rawHeaders = Object.entries(sseReq.headers).flat() as string[];
    const sseEmitter = new EventEmitter();
    const sseHdrs: Record<string, string> = {};
    let headersReady!: () => void;
    const sseReady = new Promise<void>((resolve) => { headersReady = resolve; });
    const sseRes = Object.assign(sseEmitter, {
      headersSent: false,
      writableEnded: false,
      destroyed: false,
      statusCode: 200,
      setHeader(name: string, value: string | number | readonly string[]) {
        sseHdrs[name.toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value);
        return sseRes;
      },
      getHeader(name: string) { return sseHdrs[name.toLowerCase()]; },
      getHeaderNames() { return Object.keys(sseHdrs); },
      hasHeader(name: string) { return name.toLowerCase() in sseHdrs; },
      removeHeader(name: string) { delete sseHdrs[name.toLowerCase()]; },
      writeHead(code: number, hdrs?: Record<string, string | number | readonly string[]>) {
        sseRes.statusCode = code;
        sseRes.headersSent = true;
        if (hdrs) for (const [k, v] of Object.entries(hdrs)) sseRes.setHeader(k, v);
        headersReady();
        return sseRes;
      },
      flushHeaders() {
        sseRes.headersSent = true;
        headersReady();
      },
      write() { return true; },
      end() {
        sseRes.headersSent = true;
        sseRes.writableEnded = true;
        headersReady();
        sseEmitter.emit('finish');
        sseEmitter.emit('close');
        return sseRes;
      },
    }) as unknown as ServerResponse;

    const ssePromise = handler.handleRequest(sseReq, sseRes);
    await sseReady;
    expect(sseRes.statusCode).toBe(200);

    // Session 2 is created later and has no active stream.
    nowMs = 2_000;
    const init2 = await sendMockRequest(handler, 'POST', initPayload);
    const id2 = init2.headers['mcp-session-id'];
    const close2 = createdServers[1]!.close;

    // Advance past sessionTtlMs relative to session 1, but NOT past session 2.
    nowMs = 6_500;
    expect(handler.hasSession(id1)).toBe(true); // spared because SSE stream is open
    expect(handler.hasSession(id2)).toBe(true);
    expect(close1).not.toHaveBeenCalled();

    // Creating session 3 hits maxSessions=2; session 2 (idle) is evicted instead of session 1 (active SSE).
    const init3 = await sendMockRequest(handler, 'POST', initPayload);
    const id3 = init3.headers['mcp-session-id'];
    expect(handler.hasSession(id1)).toBe(true);
    expect(handler.hasSession(id2)).toBe(false);
    expect(handler.hasSession(id3)).toBe(true);
    expect(close1).not.toHaveBeenCalled();
    expect(close2).toHaveBeenCalledTimes(1);

    // Closing the SSE stream allows idle TTL eviction to collect session 1 afterward.
    sseEmitter.emit('close');
    await ssePromise;
    nowMs = 12_000;
    expect(handler.hasSession(id1)).toBe(false);
    expect(close1).toHaveBeenCalledTimes(1);
    expect(onClosed).toHaveBeenCalledWith(id1);
  });
});
