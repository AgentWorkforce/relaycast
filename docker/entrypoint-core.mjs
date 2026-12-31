import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { hostname as osHostname } from 'node:os';

const CONFIG_EXIT_CODE = 64;

const HELP = `relaycast container — run a self-hosted Relaycast server

Usage:
  docker run <image> --base-url <https-origin> [--db <path>] [--port <n>] [--env <name>]
  docker run <image> migrate      Apply PostgreSQL migrations (owner identity)
  docker run <image> verify-db    Check PostgreSQL runtime identity and migrations
  docker run <image> migration-preflight [...]   Counts before a move to durable-actors (read-only)
  docker run <image> export-for-actors --out <dir> --run-id <id> [...]
                                  Export workspaces for relaycast-migrate import
  docker run <image> migrate-files-to-s3 [--from <dir>]
                                  Copy local files to the RELAYCAST_FILE_S3_* bucket (idempotent)

Options:
  --base-url <url>   Required public HTTPS origin (http on loopback/private
                     hosts only with RELAYCAST_ALLOW_INSECURE_BASE_URL=true)
  --db <path>        SQLite database file (default: $RELAYCAST_DB_PATH or ./relaycast.db)
  --port <n>         HTTP port inside the container (default: $PORT or 8787)
  --env <name>       Environment label (default: production)
  -h, --help         Show this help

Environment:
  RELAYCAST_DATABASE_URL(_FILE)         Selects PostgreSQL (with RELAYCAST_DATABASE_CA_FILE or
                                        NODE_EXTRA_CA_CERTS); --db is then ignored
  RELAYCAST_WORKSPACE_BOOTSTRAP_SECRET(_FILE)  Stable secret for anonymous keyed workspace retries
  RELAYCAST_WORKSPACE_BOOTSTRAP_PROOF_REQUIRED  Set true to require bootstrap-secret proof for anonymous keyed creates
  RELAYCAST_DISABLE_LEGACY_OWNER_RECOVERY  Set true to disable workspace-key owner repair
  RELAYCAST_NOTICE_SENDERS(_FILE)       JSON list of workspace-scoped private notice senders
  RELAYCAST_INTERNAL_SECRET(_FILE)      Enable the /internal admin API for a trusted control plane
                                        (at least 32 characters)
  RELAYCAST_PUBLIC_WORKSPACE_CREATE     Set false to 404 the public POST /v1/workspaces
  RELAYCAST_CREDENTIAL_KEYRING(_FILE)   {"current":"a","keys":{"a":"<secret>"}}: signs ar_ credential
                                        tags, enabling POST /v1/credentials/upgrade
  RELAYCAST_CREDENTIAL_FORMAT           legacy (default) or ar (needs RELAYCAST_CREDENTIAL_KEYRING)
  RELAYCAST_APNS_PRIVATE_KEY_BASE64(_FILE), RELAYCAST_APNS_KEY_ID(_FILE), RELAYCAST_APNS_TEAM_ID(_FILE)
                                        Apple push key (.p8, base64), its key ID and team ID: all three
                                        enable owner-inbox push alerts (docs/mobile-push.md)
  RELAYCAST_LEGACY_CREDENTIAL_GRACE_SECONDS  Grace of an upgraded legacy credential (default 30 days, at most 10 years)
  RELAYCAST_LEGACY_CREDENTIAL_SUNSET    ISO-8601 date sent as Sunset on legacy-authenticated responses
  RELAYCAST_ALLOW_INSECURE_BASE_URL     Set true to accept http:// (or IP-literal / single-label)
                                        base URLs whose host is loopback or private (RFC 1918,
                                        ULA, link-local, *.local, *.internal, *.lan, *.home.arpa,
                                        *.svc, *.svc.cluster.local, single-label service names).
                                        Public hosts stay HTTPS-only.
  RELAYCAST_PRIVATE_DNS_SUFFIXES        Extra private suffixes (comma list, e.g. .svc.corp for a
                                        custom clusterDomain); needs ALLOW_INSECURE_BASE_URL
  RELAYCAST_INSECURE_BASE_URL_HOSTS     Exact private hosts (comma list, e.g. relaycast.relaycast
                                        for <svc>.<ns>); needs ALLOW_INSECURE_BASE_URL
  RELAYCAST_TELEMETRY_DESTINATION       Analytics destination: none or collector. collector requires
                                        RELAYCAST_TELEMETRY_COLLECTOR_URL; none disables export even if
                                        the URL is set; any other value (e.g. posthog) exits 64.
                                        Unset: the URL alone selects the collector
  RELAYCAST_TELEMETRY_COLLECTOR_URL      Opt in to analytics export: POST batches to this in-installation
                                        collector (https, or http to localhost / *.svc / single-label host).
                                        The complete endpoint, including /v1/events (no path is appended);
                                        no credentials, query or fragment. Unset: no analytics leave the process
  RELAYCAST_TELEMETRY_COLLECTOR_TOKEN(_FILE)  Collector bearer token; REQUIRED when the URL is set
                                        (visible ASCII, no whitespace; never logged)
  RELAYCAST_TELEMETRY_DEPLOYMENT_ID     Stable installation/deployment id on exported events; REQUIRED
                                        when the URL is set (no hostname default). 1-128 chars of
                                        [A-Za-z0-9._:-], starting with a letter or digit; must not
                                        equal this replica's hostname / $HOSTNAME
  RELAYCAST_TELEMETRY_QUEUE_MAX         Most queued events before dropping the newest (default 1000)
  RELAYCAST_TELEMETRY_QUEUE_MAX_BYTES   Queue byte budget, serialized UTF-8 (default 1048576)
  RELAYCAST_TELEMETRY_BATCH_MAX         Most events per POST (default 50)
  RELAYCAST_TELEMETRY_BATCH_MAX_BYTES   Largest POST body, serialized UTF-8 (default 262144)
  RELAYCAST_TELEMETRY_EVENT_MAX_BYTES   Largest single event; larger ones are dropped (default 8192)
  RELAYCAST_TELEMETRY_FLUSH_MS          Longest wait before a partial batch is sent (default 2000)
  RELAYCAST_TELEMETRY_MAX_ATTEMPTS      POST attempts per batch, first included (default 3)
  RELAYCAST_TELEMETRY_BACKOFF_MS        Local retry backoff; retry n waits n * this (default 500)
  RELAYCAST_TELEMETRY_RETRY_AFTER_MAX_MS  Longest honored Retry-After, 0-30000; 0 ignores it (default 30000)
  RELAYCAST_TELEMETRY_REQUEST_TIMEOUT_MS  Per-attempt request timeout (default 5000)
  RELAYCAST_TELEMETRY_DELIVERY_DEADLINE_MS  Total per-event delivery deadline from enqueue (default 60000)
  RELAYCAST_TELEMETRY_SHUTDOWN_TIMEOUT_MS  Longest shutdown drain (default 5000)
  A directly set variable wins over its _FILE variant; an unreadable _FILE exits 64.
`;

export class BaseUrlError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'BaseUrlError';
    this.code = code;
  }
}

function refusal(code, message) {
  throw new BaseUrlError(
    code,
    `relaycast container refused to start: ${message}`,
  );
}

function unbracket(hostname) {
  return hostname.startsWith('[') && hostname.endsWith(']')
    ? hostname.slice(1, -1)
    : hostname;
}

function isValidDnsHostname(hostname) {
  if (hostname.length > 253) return false;
  return hostname
    .split('.')
    .every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label));
}

function expandedIpv6(hostname) {
  const halves = hostname.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves[1] ? halves[1].split(':') : [];
  const missing = 8 - left.length - right.length;
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return null;
  const parts = [...left, ...Array(missing).fill('0'), ...right];
  if (
    parts.length !== 8 ||
    parts.some((part) => !/^[0-9a-f]{1,4}$/i.test(part))
  ) {
    return null;
  }
  return parts.map((part) => Number.parseInt(part, 16));
}

// WHATWG URL "IPv4 number parser": each dot-separated part may be decimal,
// 0x/0X-prefixed hex, or 0-prefixed octal. https://url.spec.whatwg.org/#concept-ipv4-parser
function parseIPv4Number(part) {
  if (part === '') return null;
  let radix = 10;
  let digits = part;
  if (/^0x/i.test(digits)) {
    radix = 16;
    digits = digits.slice(2);
  } else if (digits.length > 1 && digits.startsWith('0')) {
    radix = 8;
    digits = digits.slice(1);
  }
  if (digits === '') return 0;
  const validDigits =
    radix === 16 ? /^[0-9a-f]+$/i : radix === 8 ? /^[0-7]+$/ : /^[0-9]+$/;
  if (!validDigits.test(digits)) return null;
  const value = Number.parseInt(digits, radix);
  return Number.isSafeInteger(value) ? value : null;
}

// Folds a WHATWG-style dotted IPv4 authority (1 to 4 parts, each decimal,
// octal, or hex, with the last part absorbing the remaining bits) into its
// 32-bit address, or returns null if hostname is not entirely numeric in
// that shape. node:net's isIP() only recognizes the strict 4-decimal-octet
// form, so a numeric authority in any other shape it accepts (127.1,
// 0x7f000001, 017700000001, a bare decimal integer, ...) would otherwise
// pass through DNS-hostname validation looking like an ordinary label, while
// curl, browsers, and glibc's resolver all still parse it as an IP address.
function parseIPv4Like(hostname) {
  const parts = hostname.split('.');
  if (parts.length === 0 || parts.length > 4 || parts.some((part) => part === '')) {
    return null;
  }

  const numbers = [];
  for (const part of parts) {
    const value = parseIPv4Number(part);
    if (value === null) return null;
    numbers.push(value);
  }

  for (let index = 0; index < numbers.length - 1; index += 1) {
    if (numbers[index] > 255) return null;
  }
  const last = numbers[numbers.length - 1];
  const maxLast = 256 ** (5 - numbers.length) - 1;
  if (last > maxLast) return null;

  let ipv4 = last;
  for (let index = 0; index < numbers.length - 1; index += 1) {
    ipv4 += numbers[index] * 256 ** (3 - index);
  }
  return ipv4 >>> 0;
}

function isLoopbackHostname(hostname) {
  const host = unbracket(hostname).replace(/\.$/, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost')) return true;

  const ipVersion = isIP(host);
  if (ipVersion === 4) return Number(host.split('.')[0]) === 127;
  if (ipVersion === 6) {
    const parts = expandedIpv6(host);
    if (!parts) return false;
    if (parts.slice(0, 7).every((part) => part === 0) && parts[7] === 1) {
      return true;
    }

    // IPv4-mapped IPv6: ::ffff:127.0.0.0/104. WHATWG URL parsing
    // canonicalizes the dotted suffix to the final two hexadecimal groups.
    const isMapped =
      parts.slice(0, 5).every((part) => part === 0) && parts[5] === 0xffff;
    return isMapped && parts[6] >> 8 === 127;
  }

  // Not a strict dotted-quad or colon-hex literal that isIP() recognizes;
  // check the disguised numeric forms a real HTTP client would still resolve
  // as an IPv4 address.
  const ipv4 = parseIPv4Like(host);
  return ipv4 !== null && ipv4 >>> 24 === 127;
}

// Private-use / cluster-internal DNS suffixes. `.svc` and `.svc.cluster.local`
// cover Kubernetes Service names (<svc>.<ns>.svc[.cluster.local]).
const PRIVATE_DNS_SUFFIXES = [
  '.local',
  '.internal',
  '.lan',
  '.home.arpa',
  '.svc',
  '.svc.cluster.local',
];

// Private zones an operator allowlist entry may extend. A configured suffix or
// a multi-label exact host must sit under one of these, so a public domain
// (under any TLD, listed or not) can never be declared private.
const PRIVATE_ZONES = ['local', 'internal', 'lan', 'home.arpa', 'svc', 'cluster.local'];

function inPrivateZone(name) {
  return PRIVATE_ZONES.some((zone) => name === zone || name.endsWith(`.${zone}`));
}

// The two shapes an allowlist entry cannot express as "under a private zone":
// a custom Kubernetes clusterDomain (`svc.<domain>`) and a `<svc>.<ns>` short
// name. Both end in an arbitrary label, so they keep a fixed public-TLD guard
// against typos (not the full public-suffix list; list only names you control).
const PUBLIC_TLDS = new Set([
  'com', 'net', 'org', 'io', 'dev', 'app', 'ai', 'co', 'cloud', 'xyz', 'info',
  'biz', 'me', 'tech', 'sh', 'gg', 'edu', 'gov', 'mil', 'int', 'us', 'uk',
  'de', 'fr', 'eu', 'ca', 'au', 'jp', 'cn', 'in', 'nl', 'se', 'ch', 'es',
  'it', 'br', 'ru', 'tv', 'site', 'online', 'page', 'run', 'so', 'to',
  'shop', 'store', 'top', 'club', 'live', 'pro', 'link', 'click', 'blog',
  'space', 'website', 'world', 'news', 'email', 'systems', 'network', 'host',
  'digital', 'services', 'solutions', 'one', 'fun', 'icu', 'vip', 'work',
]);

function hasPublicTld(host) {
  return PUBLIC_TLDS.has(host.slice(host.lastIndexOf('.') + 1));
}

/** `svc.<domain>`: a custom clusterDomain's Service zone. */
function isCustomClusterSvcZone(suffix) {
  return suffix.startsWith('svc.') && !hasPublicTld(suffix);
}

/** `<svc>.<ns>`: a Kubernetes Service short name (exactly two labels). */
function isServiceShortName(host) {
  return host.split('.').length === 2 && !hasPublicTld(host);
}

function normalizeHost(value) {
  return value.trim().replace(/\.$/, '').toLowerCase();
}

/**
 * Extra private DNS suffixes from RELAYCAST_PRIVATE_DNS_SUFFIXES (comma list,
 * e.g. `.svc.corp` for a cluster with a custom clusterDomain). Each entry
 * must be a valid DNS suffix of at least two labels that either sits under a
 * private zone (.local, .internal, .lan, .home.arpa, .svc, .cluster.local) or
 * is a `svc.<domain>` clusterDomain zone not ending in a common public TLD,
 * so a public zone can never be declared private.
 */
export function privateDnsSuffixesFromEnv(env = process.env) {
  const raw = env.RELAYCAST_PRIVATE_DNS_SUFFIXES;
  if (!raw || raw.trim() === '') return [];
  return raw.split(',').map((entry) => entry.trim()).filter(Boolean).map((entry) => {
    const suffix = normalizeHost(entry.startsWith('.') ? entry.slice(1) : entry);
    if (
      !isValidDnsHostname(suffix) ||
      !suffix.includes('.') ||
      !(inPrivateZone(suffix) || isCustomClusterSvcZone(suffix))
    ) {
      refusal(
        'invalid_private_dns_suffix',
        `RELAYCAST_PRIVATE_DNS_SUFFIXES entry "${entry}" must be a private DNS suffix of at least two labels under .local, .internal, .lan, .home.arpa, .svc or .cluster.local, or a custom clusterDomain zone .svc.<domain> (for example .svc.corp).`,
      );
    }
    return `.${suffix}`;
  });
}

/**
 * Exact hosts from RELAYCAST_INSECURE_BASE_URL_HOSTS (comma list) that are
 * treated as private, e.g. `relaycast.relaycast` for a Kubernetes
 * `<svc>.<ns>` short name. Entries must be DNS names, not IP literals, and
 * either a two-label `<svc>.<ns>` name not ending in a common public TLD or a
 * name under a private zone. Anything longer (e.g. relay.example.shop) is
 * refused whatever its TLD.
 */
export function insecureBaseUrlHostsFromEnv(env = process.env) {
  const raw = env.RELAYCAST_INSECURE_BASE_URL_HOSTS;
  if (!raw || raw.trim() === '') return [];
  return raw.split(',').map((entry) => entry.trim()).filter(Boolean).map((entry) => {
    const host = normalizeHost(entry);
    if (
      !isValidDnsHostname(host) ||
      isIP(host) !== 0 ||
      parseIPv4Like(host) !== null ||
      !(isServiceShortName(host) || inPrivateZone(host))
    ) {
      refusal(
        'invalid_insecure_base_url_host',
        `RELAYCAST_INSECURE_BASE_URL_HOSTS entry "${entry}" must be a <svc>.<ns> short name or a host under a private zone (not an IP literal or a public name).`,
      );
    }
    return host;
  });
}

function isPrivateIPv4(ipv4) {
  const a = ipv4 >>> 24;
  const b = (ipv4 >>> 16) & 0xff;
  return (
    a === 10 ||
    a === 127 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254)
  );
}

/**
 * True for hosts that cannot be a public internet authority: loopback,
 * RFC 1918 / link-local IPv4, ULA / link-local IPv6, single-label names
 * (container or Kubernetes service names) and private-use DNS suffixes.
 */
export function isPrivateHostname(hostname, { extraSuffixes = [], exactHosts = [] } = {}) {
  const host = unbracket(hostname).replace(/\.$/, '').toLowerCase();
  if (isLoopbackHostname(host)) return true;
  const ipVersion = isIP(host);
  if (ipVersion === 6) {
    const parts = expandedIpv6(host);
    if (!parts) return false;
    if ((parts[0] & 0xfe00) === 0xfc00) return true; // fc00::/7
    if ((parts[0] & 0xffc0) === 0xfe80) return true; // fe80::/10
    const isMapped =
      parts.slice(0, 5).every((part) => part === 0) && parts[5] === 0xffff;
    return isMapped && isPrivateIPv4(((parts[6] << 16) | parts[7]) >>> 0);
  }
  const ipv4 = parseIPv4Like(host);
  if (ipv4 !== null) return isPrivateIPv4(ipv4);
  if (!isValidDnsHostname(host)) return false;
  if (!host.includes('.')) return true;
  if (exactHosts.includes(host)) return true;
  return [...PRIVATE_DNS_SUFFIXES, ...extraSuffixes].some((suffix) => host.endsWith(suffix));
}

export function insecureBaseUrlAllowed(env = process.env) {
  return env.RELAYCAST_ALLOW_INSECURE_BASE_URL === 'true';
}

/** Base-URL policy from the environment (extras only apply with allowInsecure). */
export function baseUrlPolicy(env = process.env) {
  return {
    allowInsecure: insecureBaseUrlAllowed(env),
    extraSuffixes: privateDnsSuffixesFromEnv(env),
    exactHosts: insecureBaseUrlHostsFromEnv(env),
  };
}

function validatePrivateBaseUrl(url) {
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    refusal('invalid_base_url', '--base-url must use http or https.');
  }
  if (
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    refusal(
      'non_origin_base_url',
      '--base-url must be an origin only, without credentials, a path, query, or fragment.',
    );
  }
  return url.origin;
}

export function validateBaseUrl(
  value,
  {
    allowInsecure = insecureBaseUrlAllowed(),
    extraSuffixes = [],
    exactHosts = [],
  } = {},
) {
  let url;
  try {
    url = new URL(value);
  } catch {
    refusal(
      'invalid_base_url',
      '--base-url must be a valid absolute URL (example: https://relay.example.com).',
    );
  }

  // Opt-in lab/private-network mode: a host that cannot be a public internet
  // authority may use http (and IP literals / single-label names). A public
  // host is still held to every rule below.
  if (allowInsecure && isPrivateHostname(url.hostname, { extraSuffixes, exactHosts })) {
    return validatePrivateBaseUrl(url);
  }

  if (url.protocol !== 'https:') {
    refusal(
      'non_https_base_url',
      allowInsecure
        ? '--base-url must use https; RELAYCAST_ALLOW_INSECURE_BASE_URL only relaxes this for loopback/private hosts.'
        : '--base-url must use https; plaintext deployment authorities are forbidden.',
    );
  }

  const hostname = unbracket(url.hostname).replace(/\.$/, '');
  if (isLoopbackHostname(hostname)) {
    refusal(
      'loopback_base_url',
      '--base-url must not use localhost or a loopback IP address.',
    );
  }

  if (isIP(hostname) !== 0 || parseIPv4Like(hostname) !== null) {
    refusal(
      'ip_literal_base_url',
      '--base-url authority must be a DNS name; IP literals are forbidden.',
    );
  }

  if (hostname.toLowerCase().endsWith('.local')) {
    refusal(
      'local_base_url',
      '--base-url must not use the special-use .local namespace.',
    );
  }

  if (!hostname.includes('.')) {
    refusal(
      'single_label_base_url',
      '--base-url hostname must contain at least two DNS labels (for example, relay.example.com).',
    );
  }

  if (!isValidDnsHostname(hostname)) {
    refusal(
      'invalid_dns_base_url',
      '--base-url hostname must contain valid DNS labels (letters, digits, and non-edge hyphens; 63 characters maximum per label).',
    );
  }

  if (
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    refusal(
      'non_origin_base_url',
      '--base-url must be an origin only, without credentials, a path, query, or fragment.',
    );
  }

  return url.origin;
}

export function validatedEngineArgs(argv, env = process.env) {
  const args = [];
  let baseUrlIndex = -1;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--base-url') {
      if (baseUrlIndex !== -1) {
        refusal(
          'duplicate_base_url',
          '--base-url must be provided exactly once.',
        );
      }
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) {
        refusal(
          'missing_base_url',
          '--base-url is required (example: --base-url https://relay.example.com).',
        );
      }
      args.push('--base-url', value);
      baseUrlIndex = args.length - 1;
      index += 1;
      continue;
    }

    if (arg.startsWith('--base-url=')) {
      if (baseUrlIndex !== -1) {
        refusal(
          'duplicate_base_url',
          '--base-url must be provided exactly once.',
        );
      }
      args.push('--base-url', arg.slice('--base-url='.length));
      baseUrlIndex = args.length - 1;
      continue;
    }

    args.push(arg);
  }

  if (baseUrlIndex === -1) {
    refusal(
      'missing_base_url',
      '--base-url is required because the engine default would mint deployment identifiers under localhost.',
    );
  }

  args[baseUrlIndex] = validateBaseUrl(args[baseUrlIndex], baseUrlPolicy(env));
  return args;
}

export function isHelpRequest(argv) {
  const optionsWithValues = new Set(['--db', '--port', '--base-url', '--env']);
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (optionsWithValues.has(arg)) {
      index += 1;
    } else if (arg === '--help' || arg === '-h') {
      return true;
    }
  }
  return false;
}

function parseEngineOptions(argv, env) {
  const options = {
    db: env.RELAYCAST_DB_PATH ?? './relaycast.db',
    port: env.PORT ? Number(env.PORT) : 8787,
    baseUrl: undefined,
    environment: env.RELAYCAST_ENV ?? 'production',
  };

  const valueAfter = (index, option) => {
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) {
      refusal('missing_option_value', `${option} requires a value.`);
    }
    return value;
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--db') {
      options.db = valueAfter(index, '--db');
      index += 1;
    } else if (arg === '--port') {
      options.port = Number(valueAfter(index, '--port'));
      index += 1;
    } else if (arg === '--base-url') {
      options.baseUrl = valueAfter(index, '--base-url');
      index += 1;
    } else if (arg === '--env') {
      options.environment = valueAfter(index, '--env');
      index += 1;
    }
  }

  if (!options.baseUrl) {
    refusal(
      'missing_base_url',
      '--base-url is required and must not be consumed as another option value.',
    );
  }
  options.baseUrl = validateBaseUrl(options.baseUrl, baseUrlPolicy(env));
  return options;
}

function optionalNumber(value) {
  if (value == null || value.trim() === '') return undefined;
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

/** Minimum RELAYCAST_INTERNAL_SECRET length (matches the engine). */
export const MIN_INTERNAL_SECRET_LENGTH = 32;

/**
 * `NAME`, or the contents of the file named by `NAME_FILE`; empty →
 * undefined. A directly set (non-empty) variable wins over its `_FILE`
 * variant, matching RelayAuth. An unreadable `_FILE` is a configuration
 * refusal (exit 64), never a silent fallback.
 *
 * By default both sources are whitespace-trimmed. With `exact: true` (secrets
 * whose bytes feed a derivation, like the workspace bootstrap secret) a
 * directly set value is used verbatim — exactly as before `_FILE` support —
 * and a file loses only one trailing newline (`\n` or `\r\n`).
 */
export function secretFromEnv(env, name, { exact = false } = {}) {
  const rawDirect = env[name];
  const direct = exact ? rawDirect : rawDirect?.trim();
  if (direct) return direct;
  const file = env[`${name}_FILE`]?.trim();
  if (!file) return undefined;
  let value;
  try {
    value = readFileSync(file, 'utf8');
  } catch (error) {
    refusal(
      'unreadable_secret_file',
      `${name}_FILE points at an unreadable file (${error?.code ?? 'read error'}).`,
    );
  }
  const cleaned = exact ? value.replace(/\r?\n$/, '') : value.trim();
  return cleaned ? cleaned : undefined;
}

/**
 * Build engine configuration from container environment without logging
 * secrets. An omitted or empty secret remains unset so the engine fails closed
 * for keyed anonymous creates while preserving unkeyed and authenticated-owner
 * creation. Throws a refusal (exit 64) for an unreadable secret file, a short
 * internal secret, or an invalid RELAYCAST_PUBLIC_WORKSPACE_CREATE.
 */
export function buildEngineConfig(env, mailbox = {}) {
  const internalSecret = secretFromEnv(env, 'RELAYCAST_INTERNAL_SECRET');
  if (internalSecret !== undefined && internalSecret.length < MIN_INTERNAL_SECRET_LENGTH) {
    refusal(
      'weak_internal_secret',
      `RELAYCAST_INTERNAL_SECRET must be at least ${MIN_INTERNAL_SECRET_LENGTH} characters (openssl rand -hex 32).`,
    );
  }
  // Verbatim: the bootstrap secret's exact bytes derive keyed-create replay
  // keys, so trimming would break retries of workspaces created before.
  const workspaceBootstrapSecret = secretFromEnv(env, 'RELAYCAST_WORKSPACE_BOOTSTRAP_SECRET', { exact: true });
  const disableRecovery = env.RELAYCAST_DISABLE_LEGACY_OWNER_RECOVERY;
  if (disableRecovery !== undefined && disableRecovery !== 'true' && disableRecovery !== 'false') {
    refusal('invalid_legacy_owner_recovery', 'RELAYCAST_DISABLE_LEGACY_OWNER_RECOVERY must be "true" or "false".');
  }
  const publicCreate = env.RELAYCAST_PUBLIC_WORKSPACE_CREATE?.trim();
  if (publicCreate && publicCreate !== 'true' && publicCreate !== 'false') {
    refusal(
      'invalid_public_workspace_create',
      'RELAYCAST_PUBLIC_WORKSPACE_CREATE must be "true" or "false".',
    );
  }
  return {
    environment: env.RELAYCAST_ENV ?? 'production',
    ...(workspaceBootstrapSecret ? { workspaceBootstrapSecret } : {}),
    ...(env.RELAYCAST_WORKSPACE_BOOTSTRAP_PROOF_REQUIRED === 'true'
      ? { workspaceBootstrapProofRequired: true }
      : {}),
    ...(internalSecret ? { internalSecret } : {}),
    ...(disableRecovery === 'true' ? { disableLegacyOwnerRecovery: true } : {}),
    ...(publicCreate === 'false' ? { publicWorkspaceCreate: false } : {}),
    ...(Object.keys(mailbox).length > 0 ? { mailbox } : {}),
  };
}

/**
 * The full engine configuration: {@link buildEngineConfig} plus the credential
 * settings, which the engine itself reads from the environment
 * (`credentialConfigFromEnv`, shared with the `relaycast-engine` binary). A
 * credential setting the engine refuses is a configuration refusal (exit 64).
 */
export function containerEngineConfig(env, mailbox, engine) {
  let credentials;
  try {
    credentials = engine.credentialConfigFromEnv(env);
    if (env.RELAYCAST_NOTICE_SENDERS || env.RELAYCAST_NOTICE_SENDERS_FILE) {
      credentials.noticeSenders = engine.noticeSendersFromEnv(env);
    }
  } catch (error) {
    if (error instanceof engine.ConfigError) refusal('invalid_credential_config', `${error.message}.`);
    throw error;
  }
  return { ...buildEngineConfig(env, mailbox), ...credentials };
}

/** The APNs signing key for mobile push, or undefined when none is set; refused (exit 64) when incomplete or unusable. */
export function containerApnsConfig(env, engine) {
  try {
    return engine.apnsConfigFromEnv(env);
  } catch (error) {
    if (error instanceof engine.ConfigError) refusal('invalid_apns_config', `${error.message}.`);
    throw error;
  }
}

/** Plaintext collector hosts: loopback, Kubernetes Services, single-label names. */
function isPlaintextCollectorHost(hostname) {
  const host = unbracket(hostname).replace(/\.$/, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === '127.0.0.1' || host === '::1') return true;
  if (host.endsWith('.svc') || host.endsWith('.svc.cluster.local')) {
    return isValidDnsHostname(host);
  }
  return !host.includes('.') && isValidDnsHostname(host) && !/^[0-9]+$/.test(host);
}

/** Opaque deployment id (matches the engine's DEPLOYMENT_ID_PATTERN). */
const TELEMETRY_DEPLOYMENT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
/** Bytes of `{"schema":"agent-relay.analytics.batch/v1","events":[]}` (the engine's WIRE_BATCH_FRAME_BYTES). */
const TELEMETRY_BATCH_FRAME_BYTES = 55;
/** Opaque bearer token: visible ASCII only (the engine's BEARER_TOKEN_PATTERN). */
const TELEMETRY_BEARER_TOKEN = /^[\x21-\x7E]+$/;
/** The contract's ceiling on an honored Retry-After. */
const TELEMETRY_RETRY_AFTER_CEILING_MS = 30000;
const TELEMETRY_DESTINATIONS = new Set(['none', 'collector']);

function telemetryNonNegativeInteger(env, name, fallback, max) {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!/^[0-9]+$/.test(raw) || !Number.isSafeInteger(value) || value > max) {
    refusal('invalid_telemetry_config', `${name} must be an integer from 0 to ${max}.`);
  }
  return value;
}

function telemetryPositiveInteger(env, name, fallback) {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!/^[0-9]+$/.test(raw) || !Number.isSafeInteger(value) || value <= 0) {
    refusal('invalid_telemetry_config', `${name} must be a positive integer.`);
  }
  return value;
}

/**
 * The opt-in analytics collector settings, or undefined when
 * RELAYCAST_TELEMETRY_COLLECTOR_URL is unset (the default no-op sink then
 * stays in place, unchanged). The URL must be https, or http to a loopback,
 * `*.svc` / `*.svc.cluster.local` or single-label host, without credentials,
 * a query string or a fragment. It is the complete endpoint, including
 * `/v1/events`; no path is appended.
 * The token is read from RELAYCAST_TELEMETRY_COLLECTOR_TOKEN(_FILE) and never
 * logged. RELAYCAST_TELEMETRY_DESTINATION may select `none` (no export) or
 * `collector` (the URL is then required); any other value is refused.
 * Once the URL is set, both the token and an explicit
 * RELAYCAST_TELEMETRY_DEPLOYMENT_ID are required (no hostname default, and a
 * value equal to this replica's hostname / $HOSTNAME is refused):
 * missing ones refuse with `missing_telemetry_collector_token` /
 * `missing_telemetry_collector_deployment_id`. Throws a refusal (exit 64) on
 * any missing or malformed value.
 */
export function telemetryCollectorFromEnv(env = process.env, { replicaHostnames = [osHostname(), env.HOSTNAME] } = {}) {
  const destination = env.RELAYCAST_TELEMETRY_DESTINATION?.trim();
  if (destination && !TELEMETRY_DESTINATIONS.has(destination)) {
    refusal(
      'invalid_telemetry_destination',
      'RELAYCAST_TELEMETRY_DESTINATION must be none or collector.',
    );
  }
  if (destination === 'none') return undefined;
  const rawUrl = env.RELAYCAST_TELEMETRY_COLLECTOR_URL?.trim();
  if (!rawUrl) {
    if (destination === 'collector') {
      refusal(
        'missing_telemetry_collector_url',
        'RELAYCAST_TELEMETRY_DESTINATION is collector but RELAYCAST_TELEMETRY_COLLECTOR_URL is not set.',
      );
    }
    return undefined;
  }
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    refusal('invalid_telemetry_collector_url', 'RELAYCAST_TELEMETRY_COLLECTOR_URL must be a valid absolute URL.');
  }
  if (url.username || url.password) {
    refusal(
      'invalid_telemetry_collector_url',
      'RELAYCAST_TELEMETRY_COLLECTOR_URL must not contain credentials; use RELAYCAST_TELEMETRY_COLLECTOR_TOKEN_FILE.',
    );
  }
  // url.search / url.hash are empty for a bare '?' / '#', so check the raw value too.
  if (url.search || url.hash || rawUrl.includes('?') || rawUrl.includes('#')) {
    refusal(
      'invalid_telemetry_collector_url',
      'RELAYCAST_TELEMETRY_COLLECTOR_URL must not contain a query string or fragment; give the full endpoint URL, including /v1/events.',
    );
  }
  if (
    url.protocol !== 'https:' &&
    !(url.protocol === 'http:' && isPlaintextCollectorHost(url.hostname))
  ) {
    refusal(
      'invalid_telemetry_collector_url',
      'RELAYCAST_TELEMETRY_COLLECTOR_URL must use https unless the host is localhost, 127.0.0.1, [::1], a *.svc / *.svc.cluster.local Service or a single-label hostname.',
    );
  }
  const bearerToken = secretFromEnv(env, 'RELAYCAST_TELEMETRY_COLLECTOR_TOKEN');
  if (!bearerToken) {
    refusal(
      'missing_telemetry_collector_token',
      'RELAYCAST_TELEMETRY_COLLECTOR_URL is set but RELAYCAST_TELEMETRY_COLLECTOR_TOKEN(_FILE) is not; the collector requires a producer bearer token.',
    );
  }
  if (!TELEMETRY_BEARER_TOKEN.test(bearerToken)) {
    // Never echo the value.
    refusal(
      'invalid_telemetry_collector_token',
      'RELAYCAST_TELEMETRY_COLLECTOR_TOKEN(_FILE) must be visible ASCII without whitespace.',
    );
  }
  const deployment = env.RELAYCAST_TELEMETRY_DEPLOYMENT_ID?.trim();
  if (!deployment) {
    refusal(
      'missing_telemetry_collector_deployment_id',
      'RELAYCAST_TELEMETRY_COLLECTOR_URL is set but RELAYCAST_TELEMETRY_DEPLOYMENT_ID is not; set a stable installation/deployment id (there is no hostname default).',
    );
  }
  if (!TELEMETRY_DEPLOYMENT_ID.test(deployment)) {
    refusal(
      'invalid_telemetry_config',
      'RELAYCAST_TELEMETRY_DEPLOYMENT_ID must be 1-128 characters of [A-Za-z0-9._:-], starting with a letter or digit.',
    );
  }
  const lowerDeployment = deployment.toLowerCase();
  if (replicaHostnames.some((host) => typeof host === 'string' && host !== '' && host.toLowerCase() === lowerDeployment)) {
    refusal(
      'invalid_telemetry_collector_deployment_id',
      'RELAYCAST_TELEMETRY_DEPLOYMENT_ID must be a stable installation id, not this replica\'s hostname.',
    );
  }
  const eventMaxBytes = telemetryPositiveInteger(env, 'RELAYCAST_TELEMETRY_EVENT_MAX_BYTES', 8192);
  const batchMaxBytes = telemetryPositiveInteger(env, 'RELAYCAST_TELEMETRY_BATCH_MAX_BYTES', 262144);
  const queueMaxBytes = telemetryPositiveInteger(env, 'RELAYCAST_TELEMETRY_QUEUE_MAX_BYTES', 1048576);
  // A batch body must hold one maximal event plus the batch frame.
  if (eventMaxBytes + TELEMETRY_BATCH_FRAME_BYTES > batchMaxBytes) {
    refusal(
      'invalid_telemetry_config',
      `RELAYCAST_TELEMETRY_BATCH_MAX_BYTES must be at least RELAYCAST_TELEMETRY_EVENT_MAX_BYTES + ${TELEMETRY_BATCH_FRAME_BYTES}.`,
    );
  }
  if (eventMaxBytes > queueMaxBytes) {
    refusal(
      'invalid_telemetry_config',
      'RELAYCAST_TELEMETRY_QUEUE_MAX_BYTES must be at least RELAYCAST_TELEMETRY_EVENT_MAX_BYTES.',
    );
  }
  return {
    url: url.toString(),
    bearerToken,
    deployment,
    queueMax: telemetryPositiveInteger(env, 'RELAYCAST_TELEMETRY_QUEUE_MAX', 1000),
    batchMax: telemetryPositiveInteger(env, 'RELAYCAST_TELEMETRY_BATCH_MAX', 50),
    flushIntervalMs: telemetryPositiveInteger(env, 'RELAYCAST_TELEMETRY_FLUSH_MS', 2000),
    maxAttempts: telemetryPositiveInteger(env, 'RELAYCAST_TELEMETRY_MAX_ATTEMPTS', 3),
    backoffMs: telemetryPositiveInteger(env, 'RELAYCAST_TELEMETRY_BACKOFF_MS', 500),
    retryAfterMaxMs: telemetryNonNegativeInteger(
      env,
      'RELAYCAST_TELEMETRY_RETRY_AFTER_MAX_MS',
      TELEMETRY_RETRY_AFTER_CEILING_MS,
      TELEMETRY_RETRY_AFTER_CEILING_MS,
    ),
    requestTimeoutMs: telemetryPositiveInteger(env, 'RELAYCAST_TELEMETRY_REQUEST_TIMEOUT_MS', 5000),
    deliveryDeadlineMs: telemetryPositiveInteger(env, 'RELAYCAST_TELEMETRY_DELIVERY_DEADLINE_MS', 60000),
    shutdownTimeoutMs: telemetryPositiveInteger(env, 'RELAYCAST_TELEMETRY_SHUTDOWN_TIMEOUT_MS', 5000),
    eventMaxBytes,
    batchMaxBytes,
    queueMaxBytes,
  };
}

/**
 * The pinned Node adapter derives c.req.url from the local socket and ignores
 * X-Forwarded-Proto. A Cloudflare named tunnel terminates TLS before forwarding
 * HTTP over loopback, so without this marker the public A2A card advertises an
 * incorrect plaintext RPC URL. The mandatory validated base URL establishes
 * that every request to this container represents an HTTPS public authority.
 */
export function installPublicAuthorityMarker(server, baseUrl) {
  const { host: publicAuthority, protocol } = new URL(baseUrl);
  const encrypted = protocol === 'https:';
  server.prependListener('request', (request) => {
    request.headers.host = publicAuthority;
    let replacedHost = false;
    for (let index = 0; index < request.rawHeaders.length; index += 2) {
      if (request.rawHeaders[index].toLowerCase() === 'host') {
        request.rawHeaders[index + 1] = publicAuthority;
        replacedHost = true;
      }
    }
    if (!replacedHost) request.rawHeaders.push('Host', publicAuthority);
    // An opted-in plaintext private base URL is served as http end to end.
    if (encrypted) request.socket.encrypted = true;
  });
}

async function runPostgresCommand(command, args = []) {
  const engine = await import('@relaycast/engine/node');
  process.exitCode = await engine.runPostgresCommand(command, args);
}

/** Subcommands handed to the engine's PostgreSQL CLI with their arguments. */
const POSTGRES_COMMANDS = new Set(['migrate', 'verify-db', 'migration-preflight', 'export-for-actors', 'migrate-files-to-s3']);

/** True when any RELAYCAST_DATABASE_* variable selects the PostgreSQL backend. */
function postgresRequested(env) {
  return Object.keys(env).some((name) => name.startsWith('RELAYCAST_DATABASE_') && (env[name] ?? '').trim() !== '');
}

async function launchPinnedEngine(args) {
  const options = parseEngineOptions(args, process.env);
  if (
    !Number.isInteger(options.port) ||
    options.port <= 0 ||
    options.port > 65535
  ) {
    throw new Error('Invalid --port');
  }

  const telemetryCollector = telemetryCollectorFromEnv(process.env);
  const engine = await import('@relaycast/engine/node');
  if (telemetryCollector && typeof engine.createCollectorTelemetrySink !== 'function') {
    refusal(
      'unsupported_telemetry_collector',
      'RELAYCAST_TELEMETRY_COLLECTOR_URL is set but the bundled @relaycast/engine has no collector telemetry support.',
    );
  }

  const mailboxTtlMs = optionalNumber(process.env.RELAYCAST_MAILBOX_TTL_MS);
  const mailboxDepthCap = optionalNumber(
    process.env.RELAYCAST_MAILBOX_DEPTH_CAP,
  );
  const mailbox = {
    ...(mailboxTtlMs !== undefined ? { deliveryTtlMs: mailboxTtlMs } : {}),
    ...(mailboxDepthCap !== undefined ? { depthCap: mailboxDepthCap } : {}),
  };

  const messageTtlDays = optionalNumber(process.env.RELAYCAST_MESSAGE_TTL_DAYS);
  const eventQueue =
    messageTtlDays !== undefined
      ? {
          retention: {
            defaults: {
              messageTtlDays: messageTtlDays > 0 ? messageTtlDays : null,
            },
          },
        }
      : undefined;

  const apns = containerApnsConfig(process.env, engine);
  const serverOptions = {
    port: options.port,
    baseUrl: options.baseUrl,
    config: containerEngineConfig({
      ...process.env,
      RELAYCAST_ENV: options.environment,
    }, mailbox, engine),
    ...(eventQueue ? { eventQueue } : {}),
    ...(apns ? { apns } : {}),
    ...(telemetryCollector ? { telemetryCollector, telemetryDestination: 'collector' } : {}),
  };
  const usePostgres = postgresRequested(process.env);
  const running = usePostgres
    ? await engine.startPostgresServer({
        ...serverOptions,
        log: (line) => process.stdout.write(`${line}\n`),
      })
    : engine.startServer({ ...serverOptions, dbPath: options.db });

  installPublicAuthorityMarker(running.server, options.baseUrl);
  process.stdout.write(
    `Relaycast self-host listening for ${options.baseUrl} (db: ${usePostgres ? 'postgres' : options.db})\n`,
  );

  await new Promise((resolve) => {
    let stopping = false;
    const shutdown = () => {
      if (stopping) return;
      stopping = true;
      process.stdout.write('\nShutting down…\n');
      void running.stop().then(resolve);
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  });
}

// TODO(postgres): dispatch `migrate` and `verify-db` to the engine's
// adapters/postgres CLI once the pinned @relaycast/engine release ships it.
// This entrypoint only validates server flags and launches the pinned engine,
// so those subcommands are not reachable through the container image yet.
export async function main(argv = process.argv.slice(2)) {
  if (isHelpRequest(argv)) {
    process.stdout.write(HELP);
    return;
  }
  if (POSTGRES_COMMANDS.has(argv[0])) {
    await runPostgresCommand(argv[0], argv.slice(1));
    return;
  }

  let args;
  try {
    args = validatedEngineArgs(argv);
    // Fail fast (exit 64) on secret/config problems before importing the engine.
    buildEngineConfig(process.env);
    telemetryCollectorFromEnv(process.env);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message}\n`);
    process.exitCode = CONFIG_EXIT_CODE;
    return;
  }

  try {
    await launchPinnedEngine(args);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof BaseUrlError) {
      process.stderr.write(`${message}\n`);
      process.exitCode = CONFIG_EXIT_CODE;
    } else {
      process.stderr.write(`relaycast container failed to start: ${message}\n`);
      // The engine's start error classes, by name: they load with the engine.
      process.exitCode =
        error instanceof Error && error.name === 'ConfigError'
          ? CONFIG_EXIT_CODE
          : error instanceof Error && error.name === 'PostgresIdentityError'
            ? 65
            : 1;
    }
  }
}
