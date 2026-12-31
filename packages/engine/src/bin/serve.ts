#!/usr/bin/env node
import { startPostgresServer, startServer } from '../entrypoints/node.js';
import { noticeSendersFromEnv } from '../config/noticeEnv.js';
import { apnsConfigFromEnv } from '../config/apnsEnv.js';
import { credentialConfigFromEnv } from '../config/credentialEnv.js';
import { ConfigError, secretFromEnv } from './secretEnv.js';
import { postgresServeRequested } from './postgresServeGuard.js';
import { engineLicense, engineVersion } from './version.js';
import { MIN_INTERNAL_SECRET_LENGTH } from '../engine/internalAdmin.js';

const HELP = `relaycast-engine — run a self-hosted Relaycast server (Node + SQLite)

Usage:
  relaycast-engine [--db <path>] [--port <n>] [--base-url <url>] [--env <name>]
  relaycast-engine migrate      Apply PostgreSQL migrations (owner identity)
  relaycast-engine verify-db    Check PostgreSQL runtime identity and migrations
  relaycast-engine verify-apns  Check APNs settings without opening a database or sending a push
  relaycast-engine migration-preflight [--workspace <id>]... [--file-dir <dir>] [--ar-since <epoch s>]
                                Per-workspace counts before a move to durable-actors (read-only)
  relaycast-engine export-for-actors --out <dir> --run-id <id> [--workspace <id>]... [--block-rows <n>]
  relaycast-engine migrate-files-to-s3 [--from <dir>]   Copy local files into the RELAYCAST_FILE_S3_* bucket
                                Export workspaces from one snapshot for relaycast-migrate import

Options:
  --db <path>        SQLite database file (default: $RELAYCAST_DB_PATH or ./relaycast.db)
  --port <n>         HTTP port (default: $PORT or 8787)
  --base-url <url>   Public origin for signed file URLs (default: http://localhost:<port>)
  --env <name>       Environment label (default: production)
      --license      Print the engine license
  -v, --version      Print the engine version
  -h, --help         Show this help

Environment:
  RELAYCAST_DISABLE_LEGACY_OWNER_RECOVERY
                                    Set true to disable workspace-key owner repair
  RELAYCAST_NOTICE_SENDERS(_FILE)   JSON list of workspace-scoped private notice senders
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
  RELAYCAST_APNS_PRIVATE_KEY_BASE64(_FILE), RELAYCAST_APNS_KEY_ID(_FILE), RELAYCAST_APNS_TEAM_ID(_FILE)
                                    Apple push key (.p8, base64), its key ID and team ID: all three
                                    enable owner-inbox push alerts (docs/mobile-push.md)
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

interface ServeArgs {
  db: string;
  port: number;
  baseUrl?: string;
  environment: string;
  help: boolean;
  license: boolean;
  version: boolean;
}

function parseArgs(argv: string[], env: NodeJS.ProcessEnv): ServeArgs {
  const out: ServeArgs = {
    db: env.RELAYCAST_DB_PATH ?? './relaycast.db',
    port: env.PORT ? Number(env.PORT) : 8787,
    baseUrl: undefined,
    environment: env.RELAYCAST_ENV ?? 'production',
    help: false,
    license: false,
    version: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg === '--license') out.license = true;
    else if (arg === '--version' || arg === '-v') out.version = true;
    else if (arg === '--db') out.db = argv[++i] ?? out.db;
    else if (arg === '--port') out.port = Number(argv[++i] ?? out.port);
    else if (arg === '--base-url') out.baseUrl = argv[++i];
    else if (arg === '--env') out.environment = argv[++i] ?? out.environment;
  }
  return out;
}

/** Exit code for a configuration the server refuses to run with (EX_USAGE). */
const CONFIG_EXIT_CODE = 64;
/** Exit code for a database identity the server refuses (EX_DATAERR). */
const IDENTITY_EXIT_CODE = 65;

async function main(): Promise<void> {
  const command = process.argv[2];
  if (command === 'verify-apns') {
    try {
      if (!apnsConfigFromEnv(process.env)) throw new ConfigError('APNs push settings are not set');
      process.stdout.write('ok\n');
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      process.stderr.write(`${error.message}\n`);
      process.exitCode = CONFIG_EXIT_CODE;
    }
    return;
  }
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

  const disableLegacyOwnerRecovery = process.env.RELAYCAST_DISABLE_LEGACY_OWNER_RECOVERY;
  if (disableLegacyOwnerRecovery !== undefined && disableLegacyOwnerRecovery !== 'true' && disableLegacyOwnerRecovery !== 'false') {
    throw new ConfigError('RELAYCAST_DISABLE_LEGACY_OWNER_RECOVERY must be "true" or "false"');
  }
  const noticeSenders = noticeSendersFromEnv(process.env);
  const credentials = credentialConfigFromEnv(process.env);
  const apns = apnsConfigFromEnv(process.env);

  const serverOptions = {
    port: opts.port,
    baseUrl,
    config: {
      environment: opts.environment,
      ...credentials,
      ...(noticeSenders ? { noticeSenders } : {}),
      ...(workspaceBootstrapSecret ? { workspaceBootstrapSecret } : {}),
      ...(process.env.RELAYCAST_WORKSPACE_BOOTSTRAP_PROOF_REQUIRED === 'true'
        ? { workspaceBootstrapProofRequired: true }
        : {}),
      ...(internalSecret ? { internalSecret } : {}),
      ...(disableLegacyOwnerRecovery === 'true' ? { disableLegacyOwnerRecovery: true } : {}),
      ...(publicWorkspaceCreate === 'false' ? { publicWorkspaceCreate: false } : {}),
      ...(Object.keys(mailbox).length > 0 ? { mailbox } : {}),
    },
    ...(eventQueue ? { eventQueue } : {}),
    ...(apns ? { apns } : {}),
  };
  const usePostgres = postgresServeRequested(process.env);
  const running = usePostgres
    ? await startPostgresServer({ ...serverOptions, log: (line) => process.stdout.write(`${line}\n`) })
    : startServer({ ...serverOptions, dbPath: opts.db });

  process.stdout.write(`Relaycast self-host listening on ${baseUrl} (db: ${usePostgres ? 'postgres' : opts.db})\n`);
  process.stdout.write(
    `Create a workspace:\n  curl -XPOST ${baseUrl}/v1/workspaces -H 'content-type: application/json' -d '{"name":"my-team"}'\n`,
  );

  await new Promise<void>((resolve) => {
    const shutdown = () => {
      process.stdout.write('\nShutting down…\n');
      void running.stop().then(resolve);
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  });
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
