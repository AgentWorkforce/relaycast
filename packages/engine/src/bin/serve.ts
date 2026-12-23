#!/usr/bin/env node
import { once } from 'node:events';
import { parseArgs as parseNodeArgs } from 'node:util';
import { startPostgresServer, startServer } from '../entrypoints/node.js';
import { credentialConfigFromEnv } from '../config/credentialEnv.js';
import { ConfigError, secretFromEnv } from './secretEnv.js';
import { postgresServeRequested } from './postgresServeGuard.js';
import { serveUrls } from './serveUrls.js';
import { engineLicense, engineVersion } from './version.js';
import { MIN_INTERNAL_SECRET_LENGTH } from '../engine/internalAdmin.js';

const HELP = `relaycast-engine — run a self-hosted Relaycast server (Node + SQLite)

Usage:
  relaycast-engine [--db <path>] [--port <n>] [--host <addr>] [--base-url <url>] [--env <name>]
  relaycast-engine migrate      Apply PostgreSQL migrations (owner identity)
  relaycast-engine verify-db    Check PostgreSQL runtime identity and migrations
  relaycast-engine migration-preflight [--workspace <id>]... [--file-dir <dir>] [--ar-since <epoch s>]
                                Per-workspace counts before a move to durable-actors (read-only)
  relaycast-engine export-for-actors --out <dir> --run-id <id> [--workspace <id>]... [--block-rows <n>]
  relaycast-engine migrate-files-to-s3 [--from <dir>]   Copy local files into the RELAYCAST_FILE_S3_* bucket
                                Export workspaces from one snapshot for relaycast-migrate import

Options:
  --db <path>        SQLite database file (default: $RELAYCAST_DB_PATH or ./relaycast.db)
  --port <n>         HTTP port (default: $PORT or 8787)
  --host <addr>      Interface to bind, e.g. 127.0.0.1 (default: $RELAYCAST_HOST or every interface)
  --base-url <url>   Public origin for signed file URLs (default: http://localhost:<port>)
  --env <name>       Environment label (default: production)
      --license      Print the engine license
  -v, --version      Print the engine version
  -h, --help         Show this help

Environment:
  RELAYCAST_INTERNAL_SECRET(_FILE)  Enable the /internal admin API for a trusted
                                    control plane (Authorization: Bearer <secret>;
                                    at least 32 characters)
  RELAYCAST_WORKSPACE_BOOTSTRAP_SECRET(_FILE)
                                    Stable secret for anonymous keyed workspace retries
  RELAYCAST_PUBLIC_WORKSPACE_CREATE Set false to 404 the public POST /v1/workspaces
                                    (workspaces then come from /internal/workspaces)
  RELAYCAST_CREDENTIAL_KEYRING(_FILE)
                                    {"current":"a","keys":{"a":"<secret>"}}: signs ar_ credential
                                    tags, enabling POST /v1/credentials/upgrade
  RELAYCAST_CREDENTIAL_FORMAT       legacy (default) or ar (needs RELAYCAST_CREDENTIAL_KEYRING)
  RELAYCAST_LEGACY_CREDENTIAL_GRACE_SECONDS
                                    How long an upgraded legacy credential keeps working (default 30 days, at most 10 years)
  RELAYCAST_LEGACY_CREDENTIAL_SUNSET
                                    ISO-8601 date sent as Sunset on legacy-authenticated responses
  A directly set variable wins over its _FILE variant.

PostgreSQL (any RELAYCAST_DATABASE_* variable selects it; the server then
verifies the runtime role and migrations before listening and never touches
SQLite, and migrate / verify-db use the same variables):
  RELAYCAST_DATABASE_URL(_FILE)     postgres://user:password@host:port/database
                                    (only sslmode=verify-full may appear in the query)
  RELAYCAST_DATABASE_CA_FILE        PEM CA bundle; TLS is always verify-full
                                    (NODE_EXTRA_CA_CERTS is the fallback)
  RELAYCAST_DATABASE_SCHEMA         Engine schema (default public)
  RELAYCAST_DATABASE_OWNER_ROLE     Role migrate must run as (default relaycast_owner)
  RELAYCAST_DATABASE_RUNTIME_ROLE   Role verify-db must run as (default relaycast_runtime)
  RELAYCAST_DATABASE_POOL_MAX       Optional pool size (1-100)
  RELAYCAST_DATABASE_STATEMENT_TIMEOUT_MS
                                    Optional statement timeout
  Exit codes: 0 ok, 64 configuration refused, 65 identity refused, 1 failure
  (the server uses the same codes when it refuses to start).

After start, create a workspace:
  curl -XPOST http://localhost:<port>/v1/workspaces -H 'content-type: application/json' -d '{"name":"my-team"}'
`;

/** Parse flags before applying environment defaults so a missing host cannot broaden the bind. */
function parseArgs(argv: string[], env: NodeJS.ProcessEnv) {
  try {
    const { values } = parseNodeArgs({
      args: argv,
      options: {
        db: { type: 'string' },
        port: { type: 'string' },
        host: { type: 'string', multiple: true },
        'base-url': { type: 'string' },
        env: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
        license: { type: 'boolean' },
        version: { type: 'boolean', short: 'v' },
      },
    });
    if (values.host && values.host.length > 1) throw new ConfigError('Specify --host only once');
    return {
      db: values.db ?? env.RELAYCAST_DB_PATH ?? './relaycast.db',
      port: Number(values.port ?? (env.PORT || 8787)),
      hostname: values.host?.[0] ?? env.RELAYCAST_HOST,
      baseUrl: values['base-url'],
      environment: values.env ?? env.RELAYCAST_ENV ?? 'production',
      help: values.help,
      license: values.license,
      version: values.version,
    };
  } catch (err) {
    throw new ConfigError(err instanceof Error ? err.message : String(err));
  }
}

/** Exit code for a configuration the server refuses to run with (EX_USAGE). */
const CONFIG_EXIT_CODE = 64;
/** Exit code for a database identity the server refuses (EX_DATAERR). */
const IDENTITY_EXIT_CODE = 65;

/** Run a maintenance command or start the selected server and wait for shutdown. */
async function main(): Promise<void> {
  const command = process.argv[2];
  if (command === 'migrate' || command === 'verify-db') {
    // Loaded lazily so the SQLite server path never imports pg.
    const cli = await import('../adapters/postgres/cli.js');
    process.exitCode = await (command === 'migrate' ? cli.runMigrateCommand() : cli.runVerifyDbCommand());
    return;
  }
  if (command === 'migrate-files-to-s3') {
    const { runMigrateFilesToS3Command } = await import('../entrypoints/node.js');
    process.exitCode = await runMigrateFilesToS3Command(process.argv.slice(3));
    return;
  }
  if (command === 'migration-preflight' || command === 'export-for-actors') {
    const cli = await import('../adapters/postgres/cli.js');
    const argv = process.argv.slice(3);
    process.exitCode = await (command === 'migration-preflight'
      ? cli.runMigrationPreflightCommand(argv)
      : cli.runMigrationExportCommand(argv));
    return;
  }
  const opts = parseArgs(process.argv.slice(2), process.env);
  if (opts.help) {
    process.stdout.write(HELP);
    return;
  }
  if (opts.license) {
    process.stdout.write(engineLicense());
    return;
  }
  if (opts.version) {
    process.stdout.write(`${engineVersion()}\n`);
    return;
  }
  if (!Number.isFinite(opts.port) || opts.port <= 0) {
    process.stderr.write('Invalid --port\n');
    process.exitCode = 1;
    return;
  }

  const baseUrl = opts.baseUrl ?? `http://localhost:${opts.port}`;
  // Optional self-host tuning via env: bounded mailbox TTL / depth cap. Lets
  // operators configure a short TTL / small depth cap without code changes.
  const num = (v: string | undefined): number | undefined => {
    if (v == null || v.trim() === '') return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  };
  const mailbox = {
    ...(num(process.env.RELAYCAST_MAILBOX_TTL_MS) !== undefined ? { deliveryTtlMs: num(process.env.RELAYCAST_MAILBOX_TTL_MS) } : {}),
    ...(num(process.env.RELAYCAST_MAILBOX_DEPTH_CAP) !== undefined ? { depthCap: num(process.env.RELAYCAST_MAILBOX_DEPTH_CAP) } : {}),
  };

  // Optional deployment-wide message retention TTL. Unset keeps message
  // history forever (the engine default — pruning is opt-in). A positive value
  // prunes messages after that many days; `0` or negative is an explicit
  // keep-forever (maps to `null`).
  const messageTtlDays = num(process.env.RELAYCAST_MESSAGE_TTL_DAYS);
  const eventQueue =
    messageTtlDays !== undefined
      ? { retention: { defaults: { messageTtlDays: messageTtlDays > 0 ? messageTtlDays : null } } }
      : undefined;

  const internalSecret = secretFromEnv(process.env, 'RELAYCAST_INTERNAL_SECRET');
  if (internalSecret !== undefined && internalSecret.length < MIN_INTERNAL_SECRET_LENGTH) {
    throw new ConfigError(
      `RELAYCAST_INTERNAL_SECRET must be at least ${MIN_INTERNAL_SECRET_LENGTH} characters`,
    );
  }
  // Verbatim: the bootstrap secret's exact bytes derive keyed-create replay
  // keys, so trimming would break retries of workspaces created before.
  const workspaceBootstrapSecret = secretFromEnv(process.env, 'RELAYCAST_WORKSPACE_BOOTSTRAP_SECRET', {
    exact: true,
  });
  const publicWorkspaceCreate = process.env.RELAYCAST_PUBLIC_WORKSPACE_CREATE?.trim();
  if (publicWorkspaceCreate && publicWorkspaceCreate !== 'true' && publicWorkspaceCreate !== 'false') {
    throw new ConfigError('RELAYCAST_PUBLIC_WORKSPACE_CREATE must be "true" or "false"');
  }

  const credentials = credentialConfigFromEnv(process.env);

  const serverOptions = {
    port: opts.port,
    hostname: opts.hostname,
    baseUrl,
    config: {
      environment: opts.environment,
      ...credentials,
      ...(workspaceBootstrapSecret ? { workspaceBootstrapSecret } : {}),
      ...(process.env.RELAYCAST_WORKSPACE_BOOTSTRAP_PROOF_REQUIRED === 'true'
        ? { workspaceBootstrapProofRequired: true }
        : {}),
      ...(internalSecret ? { internalSecret } : {}),
      ...(publicWorkspaceCreate === 'false' ? { publicWorkspaceCreate: false } : {}),
      ...(Object.keys(mailbox).length > 0 ? { mailbox } : {}),
    },
    ...(eventQueue ? { eventQueue } : {}),
  };
  const usePostgres = postgresServeRequested(process.env);
  const running = usePostgres
    ? await startPostgresServer({ ...serverOptions, log: (line) => process.stdout.write(`${line}\n`) })
    : startServer({ ...serverOptions, dbPath: opts.db });

  // Hostname binding and the example URL's localhost lookup can both wait on
  // DNS. Install shutdown before either wait and never announce a stopped server.
  const shutdown = new AbortController();
  const requested = once(shutdown.signal, 'abort').then(() => undefined);
  const requestShutdown = () => shutdown.abort();
  // Let a repeated signal force exit if running.stop() stalls.
  process.once('SIGINT', requestShutdown);
  process.once('SIGTERM', requestShutdown);
  try {
    if (!running.server.listening) {
      await once(running.server, 'listening', { signal: shutdown.signal });
    }
    if (shutdown.signal.aborted) return;
    const address = running.server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP listener');
    const urls = await Promise.race([serveUrls(address, opts), requested]);
    if (!urls || shutdown.signal.aborted) return;
    process.stdout.write(`Relaycast self-host listening on ${urls.listener} (db: ${usePostgres ? 'postgres' : opts.db})\n`);
    process.stdout.write(`Public URL: ${baseUrl}\n`);
    if (urls.warning) {
      process.stderr.write(`${urls.warning} Set --base-url to a client-reachable origin.\n`);
    }
    process.stdout.write(
      `Create a workspace:\n  curl -XPOST ${urls.workspace}/v1/workspaces -H 'content-type: application/json' -d '{"name":"my-team"}'\n`,
    );
    await requested;
  } catch (err) {
    if (!shutdown.signal.aborted || !(err instanceof Error && err.name === 'AbortError')) throw err;
  } finally {
    if (shutdown.signal.aborted) process.stdout.write('\nShutting down…\n');
    try {
      await running.stop();
    } finally {
      process.off('SIGINT', requestShutdown);
      process.off('SIGTERM', requestShutdown);
    }
  }
}

main().catch((err) => {
  process.stderr.write(`relaycast-engine failed to start: ${err instanceof Error ? err.message : String(err)}\n`);
  // By name: the postgres adapter loads lazily.
  process.exit(
    err instanceof ConfigError
      ? CONFIG_EXIT_CODE
      : err instanceof Error && err.name === 'PostgresIdentityError'
        ? IDENTITY_EXIT_CODE
        : 1,
  );
});
