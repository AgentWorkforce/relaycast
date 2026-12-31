import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

type SdkName = 'typescript' | 'rust' | 'swift';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const OPENAPI_PATH = path.join(REPO_ROOT, 'openapi.yaml');

const SDK_SOURCE_ROOTS: Record<SdkName, string> = {
  typescript: path.join(REPO_ROOT, 'packages/sdk-typescript/src'),
  rust: path.join(REPO_ROOT, 'packages/sdk-rust/src'),
  swift: path.join(REPO_ROOT, 'packages/sdk-swift/Sources'),
};

const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.rs', '.swift']);
const IGNORED_SEGMENTS = new Set([
  '__tests__',
  '.build',
  'dist',
  'node_modules',
  'target',
]);

const NON_SDK_OPENAPI_PATHS = new Set([
  '/v1/health',
  // Orchestrator readiness/liveness probes, not an agent-SDK surface.
  '/v1/health/ready',
  '/v1/health/live',
  '/v1/.well-known/agent-card.json',
  // Path-scoped form of the same unauthenticated A2A discovery endpoint. Served
  // for counterparties that name the workspace explicitly; like the bare form
  // it is not an agent-SDK surface.
  '/v1/{param}/.well-known/agent-card.json',
  '/v1/a2a/rpc',
  '/v1/a2a/webhook/{param}/{param}',
  // Provider integration endpoints are provisioned/called by relayfile-cloud,
  // not by the agent SDKs.
  '/v1/integrations/relayfile/inbound-target',
  '/v1/integrations/relayfile/inbound/{param}/{param}',
  // Observer-plane backfill: consumed by observer clients (agent-relay SDK
  // observer mode, pear) with observer tokens, not by the agent SDKs.
  '/v1/workspace/events',
  // Caller-only leader membership is consumed by hosted Relay MCP clients
  // with the caller's agent token, rather than by the public agent SDKs.
  '/v1/workspace/leaders/self',
  // Opt-in credential runtime proof transport: Core/Gate consume enrollment
  // and recovery, and the purpose-scoped Control verifier reads provenance.
  // These protected adapters are not the general agent SDK surface.
  '/v1/agent/sender-incarnation/challenge',
  '/v1/agent/sender-incarnation/enroll',
  '/v1/agent/sender-incarnation/outcome',
  '/v1/agent/sender-incarnations/{param}',
  '/v1/messages/{param}/sender-incarnation',
  // Desktop uses the workspace key to restore a verified historical owner.
  '/v1/agents/{param}/desktop-owner-recovery',
  // Node provider control: node-addressed invoke and provider removal. The
  // node-provider client that consumes these lands with the SDK step of the
  // node-providers work; the engine surface ships first.
  '/v1/nodes/{param}/actions/{param}/invoke',
  '/v1/nodes/{param}/providers/{param}',
  // Service-caller spawn transport: consumed by Relay's node/core bridge for
  // exact-node invocation and receipt recovery, not by the public agent SDKs.
  '/v1/actions/spawn/strict-invoke',
  '/v1/actions/spawn/replay',
  // Operator-only, one-time recovery for legacy registrations. Agent SDKs do
  // not expose it because normal registration establishes the verifier.
  '/v1/agents/{param}/legacy-identity',
  // Workspace-admin maintenance is exposed by scripts/retain-agents.mts,
  // not by the agent SDKs.
  '/v1/agents/retention',
  // Service-owned operator restore coordinator; never an agent SDK operation.
  '/v1/agents/hosted-restore/plan',
  '/v1/agents/hosted-restore/prepare',
  '/v1/agents/hosted-restore/activate',
  '/v1/agents/hosted-restore/cancel',
  '/v1/agents/hosted-restore/{param}',
  // Workspace-owner subscription provisioning, called by the Relay integration CLI.
  '/v1/agents/{param}/subscription-channel',
  // Node-token self lookup: a service handed a node token (Cloud's node claim)
  // proves which node it is for. Agents never call it.
  '/v1/node/me',
  // Pending-delivery proof: Cloud's owner-authority check calls it with the
  // receiving agent's token (relayed by Agent Relay Desktop) to learn who
  // really sent a message. Agent SDKs never need it.
  '/v1/deliveries/by-message/{param}',
  // Mobile push (docs/mobile-push.md): the iOS app registers its own device, and the control plane sends hints.
  '/v1/mobile/push-device',
  '/v1/notifications/owner-inbox',
  // Self-host control-plane admin API (root /internal/*, internal-secret
  // bearer), called by a control plane, never by the agent SDKs.
  '/v1/internal/capabilities',
  '/v1/internal/workspaces',
  '/v1/internal/workspaces/{param}',
  '/v1/internal/workspaces/{param}/api-key',
  '/v1/internal/workspaces/{param}/owner-approval-decisions',
  '/v1/internal/workspaces/{param}/expiry',
  '/v1/internal/workspaces/{param}/import',
  '/v1/internal/workspaces/{param}/messaging-policy',
  '/v1/internal/workspaces/{param}/agents',
  // Per-device person tokens: minted and revoked by the host that owns the person's sign-ins (Cloud).
  '/v1/agents/{param}/device-tokens',
  '/v1/agents/{param}/device-tokens/{param}',
]);

const CORE_SDK_PATHS = new Set([
  '/v1/agent',
  '/v1/agent/recovery-credential',
  '/v1/agents',
  '/v1/agents/{param}',
  '/v1/agents/{param}/recover',
  '/v1/agents/{param}/revoke-token',
  '/v1/agents/{param}/rotate-token',
  '/v1/agents/{param}/takeover',
  '/v1/agents/heartbeat',
  '/v1/agents/disconnect',
  '/v1/channels',
  '/v1/channels/{param}',
  '/v1/channels/{param}/join',
  '/v1/channels/{param}/messages',
  '/v1/dm',
  '/v1/dm/conversations',
  '/v1/dm/{param}/messages',
  '/v1/files',
  '/v1/files/{param}',
  '/v1/files/upload',
  '/v1/inbox',
  '/v1/messages/{param}',
  '/v1/messages/{param}/replies',
  '/v1/search',
  '/v1/workspace',
  '/v1/ws',
]);

function readOpenApiPaths(): Set<string> {
  const lines = fs.readFileSync(OPENAPI_PATH, 'utf8').split(/\r?\n/);
  const paths = new Set<string>();
  let inPaths = false;

  for (const line of lines) {
    if (line.startsWith('paths:')) {
      inPaths = true;
      continue;
    }
    if (!inPaths) continue;
    if (/^[A-Za-z][^:]*:/.test(line)) break;

    const match = line.match(/^  (\/[^:]+):\s*$/);
    if (match) {
      paths.add(normalizeRoutePath(`/v1${match[1]}`));
    }
  }

  return paths;
}

function walkSourceFiles(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  const files: string[] = [];

  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (IGNORED_SEGMENTS.has(entry.name)) continue;
    const fullPath = path.join(root, entry.name);
    if (entry.isDirectory()) {
      files.push(...walkSourceFiles(fullPath));
      continue;
    }
    if (entry.isFile() && SOURCE_EXTENSIONS.has(path.extname(entry.name))) {
      files.push(fullPath);
    }
  }

  return files;
}

function readSdkRoutes(root: string): Set<string> {
  const routes = new Set<string>();
  const stringWithRoute = /(["'`])([^"'`\n]*\/v1[^"'`\n]*)\1/g;

  for (const file of walkSourceFiles(root)) {
    const source = fs.readFileSync(file, 'utf8');
    let match: RegExpExecArray | null;
    while ((match = stringWithRoute.exec(source)) !== null) {
      const route = normalizeRoutePath(match[2]);
      if (route.startsWith('/v1/')) {
        routes.add(route);
      }
    }
  }

  return routes;
}

function normalizeRoutePath(raw: string): string {
  const start = raw.indexOf('/v1');
  if (start < 0) return raw;

  return raw
    .slice(start)
    .replace(/\\\([^)]*\)[)]?/g, '{param}')
    .replace(/\$\{[^}]+}/g, '{param}')
    .replace(/\{[^}]*}/g, '{param}')
    .split(/[?#]/)[0]
    .replace(/\{param}\)+/g, '{param}')
    .replace(/\/+$/g, '');
}

describe('SDK/OpenAPI route sync', () => {
  const openApiPaths = readOpenApiPaths();
  const sdkRoutes = Object.fromEntries(
    Object.entries(SDK_SOURCE_ROOTS).map(([name, root]) => [name, readSdkRoutes(root)]),
  ) as Record<SdkName, Set<string>>;

  it('does not let SDKs call routes missing from openapi.yaml', () => {
    const failures: string[] = [];

    for (const [sdk, routes] of Object.entries(sdkRoutes) as Array<[SdkName, Set<string>]>) {
      for (const route of routes) {
        if (!openApiPaths.has(route)) {
          failures.push(`${sdk}: ${route}`);
        }
      }
    }

    expect(failures).toEqual([]);
  });

  it('classifies every OpenAPI route as SDK-covered or intentionally non-SDK', () => {
    const allSdkRoutes = new Set(Object.values(sdkRoutes).flatMap((routes) => [...routes]));
    const unclassified = [...openApiPaths]
      .filter((route) => !allSdkRoutes.has(route))
      .filter((route) => !NON_SDK_OPENAPI_PATHS.has(route))
      .sort();

    expect(unclassified).toEqual([]);
  });

  it('keeps core agent messaging routes present in every SDK', () => {
    const missing: string[] = [];

    for (const [sdk, routes] of Object.entries(sdkRoutes) as Array<[SdkName, Set<string>]>) {
      for (const route of CORE_SDK_PATHS) {
        if (!routes.has(route)) {
          missing.push(`${sdk}: ${route}`);
        }
      }
    }

    expect(missing).toEqual([]);
  });
});
