import { z } from 'zod';

export const WORKLOAD_MESSAGE_SCOPE = 'relay:message:send';

export type WorkloadPrincipal = {
  issuer: string;
  subject: string;
  workspaceId: string;
  agentId: string;
  scopes: readonly string[];
  expiresAt: number;
};

/** Resolves a token for this deployment's configured resource URI. An outage rejects the promise. */
export type WorkloadIntrospector = (token: string) => Promise<WorkloadPrincipal | null>;

export function hasWorkloadTokenPrefix(token: string | null | undefined): token is string {
  return token?.startsWith('relay_wat_') === true;
}

const accessPrincipal = z.object({
  active: z.literal(true),
  principal_type: z.literal('relay_workload'),
  iss: z.url({ protocol: /^https$/ }),
  sub: z.string().min(1),
  relaycast_workspace: z.string().min(1),
  relaycast_agent: z.string().min(1),
  scopes: z.array(z.string()).max(64),
  aud: z.string(),
  exp: z.number().int().positive(),
});

export function createWorkloadIntrospector(options: {
  controlOrigin: string;
  resource: string;
  introspectSecret: string;
  fetch?: typeof globalThis.fetch;
}): WorkloadIntrospector {
  const target = new URL(options.controlOrigin);
  if (target.protocol !== 'https:' || target.origin !== options.controlOrigin ||
      new URL(options.resource).protocol !== 'https:' || options.introspectSecret.length < 32) {
    throw new Error('Invalid workload introspection configuration');
  }
  const url = new URL('/internal/v1/auth/introspect', target);

  return async token => {
    if (!/^relay_wat_[A-Za-z0-9_-]{43}$/.test(token)) return null;
    const request = options.fetch ?? globalThis.fetch;
    const response = await request(url, {
      method: 'POST',
      redirect: 'error',
      headers: { authorization: `Bearer ${options.introspectSecret}`, 'content-type': 'application/json' },
      body: JSON.stringify({ token, aud: options.resource }),
      signal: AbortSignal.timeout(2500),
      cache: 'no-store',
    });
    if (!response.ok) throw new Error('Workload introspection unavailable');
    const body: unknown = await response.json();
    if (body && typeof body === 'object' && 'active' in body && body.active === false) return null;
    const parsed = accessPrincipal.safeParse(body);
    if (!parsed.success || parsed.data.aud !== options.resource) throw new Error('Invalid workload introspection response');
    const data = parsed.data;
    if (data.exp * 1000 <= Date.now()) return null;
    return {
      issuer: data.iss, subject: data.sub,
      workspaceId: data.relaycast_workspace, agentId: data.relaycast_agent,
      scopes: data.scopes, expiresAt: data.exp,
    };
  };
}
