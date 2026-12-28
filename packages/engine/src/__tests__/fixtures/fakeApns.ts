import { generateKeyPairSync } from 'node:crypto';
import { createServer, type Http2Server, type ServerHttp2Session } from 'node:http2';
import type { AddressInfo } from 'node:net';
import type { ApnsConfig } from '../../adapters/node/apns.js';

export interface ApnsRequest {
  deviceToken: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

/** A throwaway P-256 key, never a real APNs one. */
export const testApnsKey = generateKeyPairSync('ec', { namedCurve: 'P-256' });
export const testApnsPem = testApnsKey.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;

/** An HTTP/2 server that answers like APNs; `respond` picks each answer (default 200), or 'hang'. */
export class FakeApns {
  readonly requests: ApnsRequest[] = [];
  respond: (request: ApnsRequest) => { status: number; reason?: string } | 'hang' | Promise<{ status: number; reason?: string }> = () => ({ status: 200 });
  connections = 0;
  private readonly sessions = new Set<ServerHttp2Session>();
  private constructor(private readonly server: Http2Server) {}

  static async start(): Promise<FakeApns> {
    const server = createServer();
    const apns = new FakeApns(server);
    server.on('session', (session) => {
      apns.connections += 1;
      apns.sessions.add(session);
      session.on('close', () => apns.sessions.delete(session));
    });
    server.on('stream', (stream, headers) => {
      let text = '';
      stream.setEncoding('utf8');
      stream.on('error', () => {});
      stream.on('data', (chunk: string) => { text += chunk; });
      stream.on('end', () => {
        void (async () => {
          const request = {
            deviceToken: String(headers[':path']).replace('/3/device/', ''),
            headers: headers as Record<string, string>,
            body: JSON.parse(text) as Record<string, unknown>,
          };
          apns.requests.push(request);
          const answer = await apns.respond(request);
          if (answer === 'hang' || stream.destroyed) return;
          stream.respond({ ':status': answer.status });
          stream.end(answer.reason ? JSON.stringify({ reason: answer.reason }) : '');
        })();
      });
    });
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    return apns;
  }

  get origin(): string {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  config(overrides: Partial<ApnsConfig> = {}): ApnsConfig {
    return {
      privateKey: testApnsPem, keyId: 'TESTKEY001', teamId: 'TESTTEAM01',
      origins: { production: this.origin, sandbox: this.origin },
      ...overrides,
    };
  }

  goaway(): void {
    for (const session of this.sessions) session.goaway();
  }

  async close(): Promise<void> {
    for (const session of this.sessions) session.destroy();
    await new Promise<void>((resolve) => { this.server.close(() => resolve()); });
  }
}
