import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import {
  BaseUrlError,
  baseUrlPolicy,
  buildEngineConfig,
  containerApnsConfig,
  containerEngineConfig,
  installPublicAuthorityMarker,
  isHelpRequest,
  isPrivateHostname,
  telemetryCollectorFromEnv,
  validateBaseUrl,
  validatedEngineArgs,
} from '../docker/entrypoint-core.mjs';

const entrypoint = fileURLToPath(
  new URL('../docker/entrypoint.mjs', import.meta.url),
);
const acceptedArgs = ['--base-url', 'https://relay.ratifyprotocol.com'];

function runAt(executable, args) {
  return spawnSync(process.execPath, [executable, ...args], {
    encoding: 'utf8',
  });
}

function run(args) {
  return runAt(entrypoint, args);
}

function assertAccepted(args = acceptedArgs) {
  const normalized = validatedEngineArgs(args);
  assert.deepEqual(normalized, acceptedArgs);
}

function assertRefused(args, message) {
  const result = run(args);
  assert.equal(result.status, 64, result.stderr);
  assert.match(result.stderr, message);
  assert.match(result.stderr, /refused to start/);
}

test('refuses a missing --base-url before engine handoff', () => {
  assertRefused([], /--base-url is required/);
  assertAccepted(); // Control: adding the required production origin succeeds.
});

test('refuses a non-HTTPS --base-url', () => {
  assertRefused(
    ['--base-url', 'http://relay.ratifyprotocol.com'],
    /must use https/,
  );
  assertAccepted(); // Control: the same public authority over HTTPS succeeds.
});

test('refuses a single-label --base-url hostname', () => {
  assertRefused(['--base-url', 'https://relay'], /at least two DNS labels/);
  assertAccepted(); // Control: a multi-label hostname succeeds.
});

test('refuses a loopback --base-url', () => {
  assertRefused(
    ['--base-url', 'https://relay.localhost'],
    /must not use localhost/,
  );
  assertRefused(['--base-url', 'https://127.0.0.1'], /loopback IP address/);
  assertRefused(
    ['--base-url', 'https://[::ffff:127.0.0.1]'],
    /loopback IP address/,
  );
  assertAccepted(); // Control: a non-loopback hostname succeeds.
});

test('refuses disguised loopback IPv4 spellings that node:net.isIP does not recognize', () => {
  // node:net's isIP() only recognizes the strict 4-decimal-octet form, so a
  // short, octal, or hex spelling would otherwise pass through DNS-hostname
  // validation looking like an ordinary label -- curl, browsers, and glibc's
  // resolver all still parse each of these as 127.0.0.1.
  for (const baseUrl of [
    'https://127.1', // short form: last part absorbs the remaining bits
    'https://127.0.1',
    'https://0177.0.0.1', // octal first octet (0177 = 127)
    'https://0x7f.0.0.1', // hex first octet (0x7f = 127)
  ]) {
    assertRefused(['--base-url', baseUrl], /loopback IP address/);
  }
  assertAccepted(); // Control: a non-loopback hostname succeeds.
});

test('refuses disguised non-loopback IPv4 spellings as IP literals', () => {
  for (const baseUrl of [
    'https://10.1', // short form for 10.0.0.1
    'https://0x0a000001', // single hex integer for 10.0.0.1
  ]) {
    assertRefused(['--base-url', baseUrl], /DNS name; IP literals are forbidden/);
  }
  assertAccepted(); // Control: an ordinary DNS authority succeeds.
});

test('refuses the special-use .local namespace', () => {
  assertRefused(
    ['--base-url', 'https://relay.local'],
    /special-use \.local namespace/,
  );
  assertAccepted(); // Control: a public DNS authority succeeds.
});

test('refuses IPv4 and IPv6 literal authorities', () => {
  assertRefused(
    ['--base-url', 'https://203.0.113.5'],
    /DNS name; IP literals are forbidden/,
  );
  assertRefused(
    ['--base-url', 'https://[2001:db8::1]'],
    /DNS name; IP literals are forbidden/,
  );
  assertAccepted(); // Control: a DNS authority succeeds.
});

test('refuses malformed DNS labels', () => {
  for (const baseUrl of [
    'https://a..example',
    'https://-relay.example',
    'https://relay-.example',
    `https://${'a'.repeat(64)}.example`,
  ]) {
    assertRefused(['--base-url', baseUrl], /must contain valid DNS labels/);
  }
  assertAccepted(); // Control: valid, bounded DNS labels succeed.
});

test('refuses an invalid authority when invoked through a symlink', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'relaycast-entrypoint-'));
  const symlink = join(directory, 'entrypoint.mjs');
  symlinkSync(entrypoint, symlink);
  t.after(() => rmSync(directory, { force: true, recursive: true }));

  const refused = runAt(symlink, [
    '--base-url',
    'http://relay.ratifyprotocol.com',
  ]);
  assert.equal(refused.status, 64, refused.stderr);
  assert.match(refused.stderr, /refused to start/);
  assert.match(refused.stderr, /must use https/);

  // Control: the same symlink runs the executable's successful help path.
  const accepted = runAt(symlink, ['--help']);
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.match(accepted.stdout, /Required public HTTPS origin/);
});

test("accepts Ratify's HTTPS deployment authority", () => {
  assertAccepted();
  // Negative control: changing only the scheme makes the same authority fail.
  assertRefused(
    ['--base-url', 'http://relay.ratifyprotocol.com'],
    /must use https/,
  );
});

test('refuses duplicate --base-url options', () => {
  assertRefused(
    [
      '--base-url',
      'https://relay.ratifyprotocol.com',
      '--base-url=http://localhost:8787',
    ],
    /provided exactly once/,
  );
  assertAccepted(); // Control: the same production origin supplied once succeeds.
});

test('refuses an authority token consumed by another option', () => {
  for (const option of ['--db', '--port', '--env']) {
    assertRefused(
      [option, '--base-url', 'https://relay.ratifyprotocol.com'],
      new RegExp(`${option} requires a value`),
    );
  }
  assertAccepted(); // Control: the authority remains valid when it is not consumed.
});

test('shows help without requiring a deployment authority', () => {
  const result = run(['--help']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Required public HTTPS origin/);
  assert.match(
    result.stdout,
    /RELAYCAST_WORKSPACE_BOOTSTRAP_PROOF_REQUIRED\s+Set true to require bootstrap-secret proof for anonymous keyed creates/,
  );
  assertRefused([], /--base-url is required/); // Control: an actual start still refuses it.
});

test('recognizes help only when it is an option', () => {
  assert.equal(isHelpRequest(['--help']), true);
  // Negative control: -h is a legitimate value position, not a help option.
  assert.equal(isHelpRequest(['--db', '-h']), false);
  assert.equal(isHelpRequest(['--env', '-h', '--help']), true);
});

test('forwards the bootstrap secret without exposing it in container output', () => {
  const secret = 'stable-container-secret-379';
  const config = buildEngineConfig({
    RELAYCAST_ENV: 'production',
    RELAYCAST_WORKSPACE_BOOTSTRAP_SECRET: secret,
  });
  assert.deepEqual(config, {
    environment: 'production',
    workspaceBootstrapSecret: secret,
  });
});

test('makes bootstrap-secret proof enforcement an explicit opt-in', () => {
  assert.deepEqual(buildEngineConfig({
    RELAYCAST_ENV: 'production',
    RELAYCAST_WORKSPACE_BOOTSTRAP_SECRET: 'stable-container-secret-407',
  }), {
    environment: 'production',
    workspaceBootstrapSecret: 'stable-container-secret-407',
  });
  assert.deepEqual(buildEngineConfig({
    RELAYCAST_ENV: 'production',
    RELAYCAST_WORKSPACE_BOOTSTRAP_SECRET: 'stable-container-secret-407',
    RELAYCAST_WORKSPACE_BOOTSTRAP_PROOF_REQUIRED: 'true',
  }), {
    environment: 'production',
    workspaceBootstrapSecret: 'stable-container-secret-407',
    workspaceBootstrapProofRequired: true,
  });
});

test('never writes the bootstrap secret to stdout or stderr on the real entrypoint path', async () => {
  // A shallow assertion on buildEngineConfig's return value (above) proves
  // the secret reaches the engine config object, but not that it is kept
  // out of anything actually written to the container's captured output.
  // This drives the real main() -> launchPinnedEngine() -> buildEngineConfig
  // path end to end (an unopenable --db forces a fast, deterministic startup
  // failure instead of binding a real server) and inspects every byte
  // written to stdout/stderr for the secret.
  const secret = 'super-secret-container-value-xyz-379';
  const previousSecret = process.env.RELAYCAST_WORKSPACE_BOOTSTRAP_SECRET;
  process.env.RELAYCAST_WORKSPACE_BOOTSTRAP_SECRET = secret;

  const originalStdoutWrite = process.stdout.write.bind(process.stdout);
  const originalStderrWrite = process.stderr.write.bind(process.stderr);
  const captured = [];
  process.stdout.write = (chunk, ...rest) => {
    captured.push(String(chunk));
    return true;
  };
  process.stderr.write = (chunk, ...rest) => {
    captured.push(String(chunk));
    return true;
  };

  try {
    const { main } = await import('../docker/entrypoint-core.mjs');
    await main([
      '--base-url', 'https://relay.ratifyprotocol.com',
      '--db', '/relaycast-entrypoint-test-nonexistent-dir/relaycast.db',
    ]);
  } finally {
    process.stdout.write = originalStdoutWrite;
    process.stderr.write = originalStderrWrite;
    if (previousSecret === undefined) delete process.env.RELAYCAST_WORKSPACE_BOOTSTRAP_SECRET;
    else process.env.RELAYCAST_WORKSPACE_BOOTSTRAP_SECRET = previousSecret;
    process.exitCode = 0;
  }

  const output = captured.join('');
  assert.doesNotMatch(output, new RegExp(secret));
  // Control: the failure path actually ran and produced output to inspect --
  // an empty capture would make the assertion above vacuous.
  assert.match(output, /failed to start/);
});

test('the container config path reads the credential keyring and format through the engine', async () => {
  const engine = await import('@relaycast/engine/node');
  const keyring = JSON.stringify({ current: 'a', keys: { a: 'container-credential-tag-secret' } });
  const config = containerEngineConfig({
    RELAYCAST_ENV: 'production',
    RELAYCAST_CREDENTIAL_KEYRING: keyring,
    RELAYCAST_CREDENTIAL_FORMAT: 'ar',
    RELAYCAST_LEGACY_CREDENTIAL_GRACE_SECONDS: '86400',
    RELAYCAST_LEGACY_CREDENTIAL_SUNSET: '2027-01-31T00:00:00Z',
  }, {}, engine);
  assert.equal(config.environment, 'production');
  assert.equal(config.credentialFormat, 'ar');
  assert.match(await config.credentialTagger.tag('241764880589606912'), /^a[0-9A-Za-z]{10}$/);
  assert.equal(config.legacyCredentialGraceSeconds, 86400);
  assert.equal(config.legacyCredentialSunset.toISOString(), '2027-01-31T00:00:00.000Z');

  // Unset, the container mints legacy credentials and has no tagger.
  const plain = containerEngineConfig({ RELAYCAST_ENV: 'production' }, {}, engine);
  assert.equal(plain.credentialFormat, 'legacy');
  assert.equal(plain.credentialTagger, undefined);

  // A setting the engine refuses is a configuration refusal, without echoing the keyring.
  for (const env of [
    { RELAYCAST_CREDENTIAL_FORMAT: 'ar' },
    { RELAYCAST_CREDENTIAL_FORMAT: 'self_routing' },
    { RELAYCAST_CREDENTIAL_KEYRING: '{"current":"a","keys":{"a":"short"}}' },
    { RELAYCAST_LEGACY_CREDENTIAL_GRACE_SECONDS: '315360001' },
  ]) {
    assert.throws(() => containerEngineConfig(env, {}, engine), (error) =>
      error instanceof BaseUrlError && error.code === 'invalid_credential_config' && !/short"/.test(error.message));
  }
});

test('the container can disable legacy owner recovery and rejects invalid opt-outs', async () => {
  const engine = await import('@relaycast/engine/node');
  const config = (value) => containerEngineConfig({ RELAYCAST_DISABLE_LEGACY_OWNER_RECOVERY: value }, {}, engine);
  assert.equal(containerEngineConfig({}, {}, engine).disableLegacyOwnerRecovery, undefined);
  assert.equal(config('false').disableLegacyOwnerRecovery, undefined);
  assert.equal(config('true').disableLegacyOwnerRecovery, true);
  for (const raw of ['', '1', 'yes', ' true ']) {
    assert.throws(() => config(raw), (error) =>
      error instanceof BaseUrlError && error.code === 'invalid_legacy_owner_recovery');
  }
});

test('the container reads the APNs key from env or files and refuses an incomplete or malformed one', async (t) => {
  const engine = await import('@relaycast/engine/node');
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const dir = mkdtempSync(join(tmpdir(), 'relaycast-apns-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const keyFile = join(dir, 'key');
  writeFileSync(keyFile, `${Buffer.from(pem).toString('base64')}\n`);
  const complete = {
    RELAYCAST_APNS_PRIVATE_KEY_BASE64_FILE: keyFile,
    RELAYCAST_APNS_KEY_ID: 'ABCDE12345',
    RELAYCAST_APNS_TEAM_ID: 'TEAM123456',
  };

  assert.equal(containerApnsConfig({}, engine), undefined);
  assert.deepEqual(containerApnsConfig(complete, engine), { privateKey: pem, keyId: 'ABCDE12345', teamId: 'TEAM123456' });
  const notAKey = Buffer.from('not-a-signing-key').toString('base64');
  for (const env of [
    { ...complete, RELAYCAST_APNS_TEAM_ID: '' },
    { ...complete, RELAYCAST_APNS_KEY_ID: 'short' },
    { ...complete, RELAYCAST_APNS_PRIVATE_KEY_BASE64_FILE: undefined, RELAYCAST_APNS_PRIVATE_KEY_BASE64: notAKey },
  ]) {
    assert.throws(() => containerApnsConfig(env, engine), (error) =>
      error instanceof BaseUrlError && error.code === 'invalid_apns_config'
        && !error.message.includes(notAKey) && !error.message.includes('not-a-signing-key'));
  }
});

test('omits an unset bootstrap secret so the engine can fail closed', () => {
  const config = buildEngineConfig({ RELAYCAST_ENV: 'production' });
  assert.deepEqual(config, { environment: 'production' });
});

test('normalizes tunnel requests to the validated public HTTPS authority', () => {
  const observedOrigin = (installMarker) => {
    const server = new EventEmitter();
    let origin;
    server.on('request', (request) => {
      const scheme = request.socket.encrypted ? 'https' : 'http';
      const hostIndex = request.rawHeaders.findIndex(
        (header) => header.toLowerCase() === 'host',
      );
      origin = `${scheme}://${request.rawHeaders[hostIndex + 1]}`;
    });
    if (installMarker) {
      installPublicAuthorityMarker(server, 'https://relay.ratifyprotocol.com');
    }
    server.emit('request', {
      headers: { host: 'container:8787' },
      rawHeaders: ['Host', 'container:8787'],
      socket: { encrypted: false },
    });
    return origin;
  };

  // Negative control: the upstream Node adapter sees tunnel loopback as HTTP.
  assert.equal(observedOrigin(false), 'http://container:8787');
  assert.equal(observedOrigin(true), 'https://relay.ratifyprotocol.com');
});

test('keeps http and private authorities refused unless explicitly opted in', () => {
  for (const url of ['http://127.0.0.1:19487', 'http://relaycast:8787', 'http://10.0.0.5']) {
    assert.throws(() => validateBaseUrl(url, { allowInsecure: false }), /refused to start/);
  }
  assert.throws(
    () => validatedEngineArgs(['--base-url', 'http://127.0.0.1:19487'], {}),
    /must use https/,
  );
});

test('accepts http base URLs on loopback/private hosts when RELAYCAST_ALLOW_INSECURE_BASE_URL=true', () => {
  const env = { RELAYCAST_ALLOW_INSECURE_BASE_URL: 'true' };
  for (const [input, origin] of [
    ['http://127.0.0.1:19487', 'http://127.0.0.1:19487'],
    ['http://localhost:8787', 'http://localhost:8787'],
    ['http://[::1]:8787', 'http://[::1]:8787'],
    ['http://10.1.2.3', 'http://10.1.2.3'],
    ['http://172.20.0.4:8787', 'http://172.20.0.4:8787'],
    ['http://192.168.1.10', 'http://192.168.1.10'],
    ['http://[fd00::1]', 'http://[fd00::1]'],
    ['http://relaycast:8787', 'http://relaycast:8787'],
    ['http://relaycast.relay.svc.cluster.local:8787', 'http://relaycast.relay.svc.cluster.local:8787'],
    ['http://cast.corp.internal', 'http://cast.corp.internal'],
  ]) {
    assert.deepEqual(validatedEngineArgs(['--base-url', input], env), ['--base-url', origin], input);
  }
  // The usual HTTPS public authority still works with the flag set.
  assert.deepEqual(validatedEngineArgs(acceptedArgs, env), acceptedArgs);
});

test('the insecure opt-in never relaxes public hosts or origin-only rules', () => {
  const env = { RELAYCAST_ALLOW_INSECURE_BASE_URL: 'true' };
  for (const url of [
    'http://relay.ratifyprotocol.com',
    'http://8.8.8.8',
    'http://172.32.0.1',
    'http://[2001:db8::1]',
  ]) {
    assert.throws(() => validatedEngineArgs(['--base-url', url], env), /must use https|IP literals/, url);
  }
  assert.throws(
    () => validatedEngineArgs(['--base-url', 'http://127.0.0.1:19487/path'], env),
    /origin only/,
  );
  assert.throws(
    () => validatedEngineArgs(['--base-url', 'ftp://127.0.0.1'], env),
    /http or https/,
  );
  // Only the exact string "true" opts in.
  assert.throws(
    () => validatedEngineArgs(['--base-url', 'http://127.0.0.1'], { RELAYCAST_ALLOW_INSECURE_BASE_URL: '1' }),
    /must use https/,
  );
  assert.equal(isPrivateHostname('relay.ratifyprotocol.com'), false);
});

const INLINE_SECRET = 'inline-secret-0123456789abcdef0123456789';
const FILE_SECRET = 'file-secret-0123456789abcdef0123456789ab';

test('reads secrets from env or a mounted file; a directly set variable wins (as in RelayAuth)', (t) => {
  assert.deepEqual(
    buildEngineConfig({ RELAYCAST_ENV: 'production', RELAYCAST_INTERNAL_SECRET: INLINE_SECRET }),
    { environment: 'production', internalSecret: INLINE_SECRET },
  );
  const dir = mkdtempSync(join(tmpdir(), 'relaycast-internal-secret-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'secret');
  writeFileSync(file, `${FILE_SECRET}\n`, { mode: 0o600 });
  assert.deepEqual(
    buildEngineConfig({ RELAYCAST_ENV: 'production', RELAYCAST_INTERNAL_SECRET_FILE: file }),
    { environment: 'production', internalSecret: FILE_SECRET },
  );
  assert.deepEqual(
    buildEngineConfig({
      RELAYCAST_ENV: 'production',
      RELAYCAST_INTERNAL_SECRET: INLINE_SECRET,
      RELAYCAST_INTERNAL_SECRET_FILE: file,
    }),
    { environment: 'production', internalSecret: INLINE_SECRET },
  );
  // A blank direct value falls through to the file.
  assert.deepEqual(
    buildEngineConfig({
      RELAYCAST_ENV: 'production',
      RELAYCAST_INTERNAL_SECRET: ' ',
      RELAYCAST_INTERNAL_SECRET_FILE: file,
    }),
    { environment: 'production', internalSecret: FILE_SECRET },
  );
  // The bootstrap secret has the same _FILE support.
  const bootstrapFile = join(dir, 'bootstrap');
  writeFileSync(bootstrapFile, 'stable-bootstrap-from-file\n', { mode: 0o600 });
  assert.deepEqual(
    buildEngineConfig({ RELAYCAST_ENV: 'production', RELAYCAST_WORKSPACE_BOOTSTRAP_SECRET_FILE: bootstrapFile }),
    { environment: 'production', workspaceBootstrapSecret: 'stable-bootstrap-from-file' },
  );
  // Unset or blank leaves the admin API disabled.
  assert.deepEqual(buildEngineConfig({ RELAYCAST_ENV: 'production', RELAYCAST_INTERNAL_SECRET: '  ' }), {
    environment: 'production',
  });
});

test('keeps a directly set bootstrap secret verbatim; a _FILE loses one trailing newline', (t) => {
  // The bootstrap secret's exact bytes derive keyed-create replay keys, so a
  // value with surrounding whitespace must keep deriving the same keys it did
  // before _FILE support (when it was passed through unchanged).
  for (const secret of ['abc ', ' stable-bootstrap', 'tab\tsecret\t']) {
    assert.deepEqual(
      buildEngineConfig({ RELAYCAST_ENV: 'production', RELAYCAST_WORKSPACE_BOOTSTRAP_SECRET: secret }),
      { environment: 'production', workspaceBootstrapSecret: secret },
      JSON.stringify(secret),
    );
  }
  const dir = mkdtempSync(join(tmpdir(), 'relaycast-bootstrap-secret-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cases = [
    ['stable-bootstrap\n', 'stable-bootstrap'],
    ['stable-bootstrap\r\n', 'stable-bootstrap'],
    ['stable-bootstrap', 'stable-bootstrap'],
    [' padded \n', ' padded '],
  ];
  for (const [index, [content, expected]] of cases.entries()) {
    const file = join(dir, `bootstrap-${index}`);
    writeFileSync(file, content, { mode: 0o600 });
    assert.deepEqual(
      buildEngineConfig({ RELAYCAST_ENV: 'production', RELAYCAST_WORKSPACE_BOOTSTRAP_SECRET_FILE: file }),
      { environment: 'production', workspaceBootstrapSecret: expected },
      JSON.stringify(content),
    );
  }
  const newlineOnly = join(dir, 'bootstrap-empty');
  writeFileSync(newlineOnly, '\n', { mode: 0o600 });
  assert.deepEqual(
    buildEngineConfig({ RELAYCAST_ENV: 'production', RELAYCAST_WORKSPACE_BOOTSTRAP_SECRET_FILE: newlineOnly }),
    { environment: 'production' },
  );
});

test('refuses (exit 64) a missing secret file and a short internal secret', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'relaycast-secret-refusal-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of ['RELAYCAST_INTERNAL_SECRET', 'RELAYCAST_WORKSPACE_BOOTSTRAP_SECRET']) {
    assert.throws(
      () => buildEngineConfig({ [`${name}_FILE`]: join(dir, 'missing') }),
      (error) => error.code === 'unreadable_secret_file' && error.message.includes(`${name}_FILE`),
    );
  }
  assert.throws(
    () => buildEngineConfig({ RELAYCAST_INTERNAL_SECRET: 'too-short-secret' }),
    /at least 32 characters/,
  );

  const env = { ...process.env, RELAYCAST_INTERNAL_SECRET: '', RELAYCAST_INTERNAL_SECRET_FILE: join(dir, 'missing') };
  const missing = spawnSync(process.execPath, [entrypoint, ...acceptedArgs], { encoding: 'utf8', env });
  assert.equal(missing.status, 64, missing.stderr);
  assert.match(missing.stderr, /RELAYCAST_INTERNAL_SECRET_FILE points at an unreadable file/);
  const weak = spawnSync(process.execPath, [entrypoint, ...acceptedArgs], {
    encoding: 'utf8',
    env: { ...process.env, RELAYCAST_INTERNAL_SECRET: 'short' },
  });
  assert.equal(weak.status, 64, weak.stderr);
  assert.doesNotMatch(weak.stderr + weak.stdout, /\bshort\b/);
});

test('RELAYCAST_PUBLIC_WORKSPACE_CREATE=false disables public creates; other values are refused', () => {
  assert.deepEqual(buildEngineConfig({ RELAYCAST_ENV: 'production', RELAYCAST_PUBLIC_WORKSPACE_CREATE: 'false' }), {
    environment: 'production',
    publicWorkspaceCreate: false,
  });
  assert.deepEqual(buildEngineConfig({ RELAYCAST_ENV: 'production', RELAYCAST_PUBLIC_WORKSPACE_CREATE: 'true' }), {
    environment: 'production',
  });
  assert.throws(
    () => buildEngineConfig({ RELAYCAST_PUBLIC_WORKSPACE_CREATE: 'no' }),
    (error) => error.code === 'invalid_public_workspace_create',
  );
});

test('Kubernetes service names (.svc, .svc.cluster.local) are private with the insecure opt-in', () => {
  const env = { RELAYCAST_ALLOW_INSECURE_BASE_URL: 'true' };
  for (const url of [
    'http://relaycast.relaycast.svc:8787',
    'http://relaycast.relaycast.svc.cluster.local:8787',
  ]) {
    assert.deepEqual(validatedEngineArgs(['--base-url', url], env), ['--base-url', url], url);
    assert.throws(() => validatedEngineArgs(['--base-url', url], {}), /must use https/, url);
  }
  // <svc>.<ns> without .svc is not private by default...
  assert.throws(
    () => validatedEngineArgs(['--base-url', 'http://relaycast.relaycast:8787'], env),
    /must use https/,
  );
  // ...but can be allowlisted exactly.
  const hostsEnv = { ...env, RELAYCAST_INSECURE_BASE_URL_HOSTS: 'relaycast.relaycast, other.ns' };
  assert.deepEqual(
    validatedEngineArgs(['--base-url', 'http://relaycast.relaycast:8787'], hostsEnv),
    ['--base-url', 'http://relaycast.relaycast:8787'],
  );
  // Exact means exact: a different host under the same "namespace" stays refused.
  assert.throws(
    () => validatedEngineArgs(['--base-url', 'http://evil.relaycast:8787'], hostsEnv),
    /must use https/,
  );
  // Allowlists have no effect without the opt-in.
  assert.throws(
    () => validatedEngineArgs(['--base-url', 'http://relaycast.relaycast:8787'], {
      RELAYCAST_INSECURE_BASE_URL_HOSTS: 'relaycast.relaycast',
    }),
    /must use https/,
  );
});

test('custom clusterDomain suffixes via RELAYCAST_PRIVATE_DNS_SUFFIXES', () => {
  const env = {
    RELAYCAST_ALLOW_INSECURE_BASE_URL: 'true',
    RELAYCAST_PRIVATE_DNS_SUFFIXES: '.svc.corp, svc.k8s.lab',
  };
  for (const url of ['http://relaycast.ns.svc.corp:8787', 'http://relaycast.ns.svc.k8s.lab']) {
    assert.deepEqual(validatedEngineArgs(['--base-url', url], env), ['--base-url', url], url);
  }
  assert.deepEqual(baseUrlPolicy(env).extraSuffixes, ['.svc.corp', '.svc.k8s.lab']);
  // A suffix only matches on a label boundary.
  assert.throws(
    () => validatedEngineArgs(['--base-url', 'http://relaycast.svccorp:8787'], env),
    /must use https/,
  );
});

test('allowlists never accept public names, single labels, or IP literals', () => {
  const base = { RELAYCAST_ALLOW_INSECURE_BASE_URL: 'true' };
  for (const suffix of [
    '.com', 'example.com', '.co.uk', '.corp', 'bad_suffix.x',
    // Public zones under TLDs missing from any fixed list are refused too:
    // a suffix must sit under a private zone or be a .svc.<domain> zone.
    '.example.shop', 'corp.example.museum', '.example.zone', '.svc.example.shop',
  ]) {
    assert.throws(
      () => validatedEngineArgs(['--base-url', 'http://relaycast.svc:8787'], {
        ...base,
        RELAYCAST_PRIVATE_DNS_SUFFIXES: suffix,
      }),
      (error) => error.code === 'invalid_private_dns_suffix',
      suffix,
    );
  }
  for (const host of [
    'relay.example.com', 'relay.ratifyprotocol.com', '8.8.8.8', '0x08080808', 'bad host',
    // Longer than <svc>.<ns> and not under a private zone: refused whatever the TLD.
    'relay.example.shop', 'relay.example.museum', 'a.b.c',
    'relay.shop',
  ]) {
    assert.throws(
      () => validatedEngineArgs(['--base-url', 'http://relaycast.svc:8787'], {
        ...base,
        RELAYCAST_INSECURE_BASE_URL_HOSTS: host,
      }),
      (error) => error.code === 'invalid_insecure_base_url_host',
      host,
    );
  }
  // The real entrypoint maps these refusals to exit 64.
  const result = spawnSync(process.execPath, [entrypoint, '--base-url', 'http://relaycast.svc:8787'], {
    encoding: 'utf8',
    env: { ...process.env, ...base, RELAYCAST_INSECURE_BASE_URL_HOSTS: 'relay.example.com' },
  });
  assert.equal(result.status, 64, result.stderr);
});

test('allowlists accept private-zone names and <svc>.<ns> short names', () => {
  const env = {
    RELAYCAST_ALLOW_INSECURE_BASE_URL: 'true',
    RELAYCAST_PRIVATE_DNS_SUFFIXES: '.corp.internal, lab.home.arpa, .svc.k8s.lab',
    RELAYCAST_INSECURE_BASE_URL_HOSTS: 'relaycast.relaycast, relay.ns.svc.k8s.internal, relay.lab.lan',
  };
  const policy = baseUrlPolicy(env);
  assert.deepEqual(policy.extraSuffixes, ['.corp.internal', '.lab.home.arpa', '.svc.k8s.lab']);
  assert.deepEqual(policy.exactHosts, ['relaycast.relaycast', 'relay.ns.svc.k8s.internal', 'relay.lab.lan']);
});

test('keeps plaintext private base URLs unmarked as TLS', () => {
  const server = new EventEmitter();
  let encrypted;
  server.on('request', (request) => { encrypted = request.socket.encrypted; });
  installPublicAuthorityMarker(server, 'http://127.0.0.1:19487');
  server.emit('request', {
    headers: { host: 'container:8787' },
    rawHeaders: ['Host', 'container:8787'],
    socket: { encrypted: false },
  });
  assert.equal(encrypted, false);
});

test('telemetry collector stays off without RELAYCAST_TELEMETRY_COLLECTOR_URL', () => {
  assert.equal(telemetryCollectorFromEnv({}), undefined);
  assert.equal(telemetryCollectorFromEnv({ RELAYCAST_TELEMETRY_COLLECTOR_URL: '  ', RELAYCAST_TELEMETRY_QUEUE_MAX: 'junk' }), undefined);
});

const TELEMETRY_DEFAULTS = {
  queueMax: 1000,
  batchMax: 50,
  flushIntervalMs: 2000,
  maxAttempts: 3,
  backoffMs: 500,
  retryAfterMaxMs: 30000,
  requestTimeoutMs: 5000,
  deliveryDeadlineMs: 60000,
  shutdownTimeoutMs: 5000,
  eventMaxBytes: 8192,
  batchMaxBytes: 262144,
  queueMaxBytes: 1048576,
};
const TELEMETRY_MINIMAL = {
  RELAYCAST_TELEMETRY_COLLECTOR_URL: 'http://collector:8080/v1/events',
  RELAYCAST_TELEMETRY_COLLECTOR_TOKEN: 'collector-token',
  RELAYCAST_TELEMETRY_DEPLOYMENT_ID: 'acme-prod',
};

test('telemetry collector options come from the environment', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relaycast-telemetry-'));
  try {
    const tokenFile = join(dir, 'token');
    writeFileSync(tokenFile, 'file-token\n');
    assert.deepEqual(
      telemetryCollectorFromEnv({
        RELAYCAST_TELEMETRY_COLLECTOR_URL: 'http://collector.analytics.svc:8080/v1/events',
        RELAYCAST_TELEMETRY_COLLECTOR_TOKEN: '  inline-token  ',
        RELAYCAST_TELEMETRY_DEPLOYMENT_ID: ' relaycast-install-1 ',
      }),
      { url: 'http://collector.analytics.svc:8080/v1/events', bearerToken: 'inline-token', deployment: 'relaycast-install-1', ...TELEMETRY_DEFAULTS },
    );
    const full = telemetryCollectorFromEnv({
      RELAYCAST_TELEMETRY_COLLECTOR_URL: 'https://collector.example.com/v1/events',
      RELAYCAST_TELEMETRY_COLLECTOR_TOKEN_FILE: tokenFile,
      RELAYCAST_TELEMETRY_DEPLOYMENT_ID: 'acme-prod',
      RELAYCAST_TELEMETRY_QUEUE_MAX: '200',
      RELAYCAST_TELEMETRY_BATCH_MAX: '20',
      RELAYCAST_TELEMETRY_FLUSH_MS: '500',
      RELAYCAST_TELEMETRY_MAX_ATTEMPTS: '5',
      RELAYCAST_TELEMETRY_BACKOFF_MS: '250',
      RELAYCAST_TELEMETRY_RETRY_AFTER_MAX_MS: '10000',
      RELAYCAST_TELEMETRY_REQUEST_TIMEOUT_MS: '1500',
      RELAYCAST_TELEMETRY_DELIVERY_DEADLINE_MS: '30000',
      RELAYCAST_TELEMETRY_SHUTDOWN_TIMEOUT_MS: '2500',
      RELAYCAST_TELEMETRY_EVENT_MAX_BYTES: '4096',
      RELAYCAST_TELEMETRY_BATCH_MAX_BYTES: '65536',
      RELAYCAST_TELEMETRY_QUEUE_MAX_BYTES: '131072',
    });
    assert.deepEqual(full, {
      url: 'https://collector.example.com/v1/events',
      bearerToken: 'file-token',
      deployment: 'acme-prod',
      queueMax: 200,
      batchMax: 20,
      flushIntervalMs: 500,
      maxAttempts: 5,
      backoffMs: 250,
      retryAfterMaxMs: 10000,
      requestTimeoutMs: 1500,
      deliveryDeadlineMs: 30000,
      shutdownTimeoutMs: 2500,
      eventMaxBytes: 4096,
      batchMaxBytes: 65536,
      queueMaxBytes: 131072,
    });
    assert.equal('instance' in full, false);
    // A directly set token wins over its _FILE variant.
    assert.equal(
      telemetryCollectorFromEnv({ ...TELEMETRY_MINIMAL, RELAYCAST_TELEMETRY_COLLECTOR_TOKEN_FILE: tokenFile }).bearerToken,
      'collector-token',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('telemetry collector requires a token and an explicit deployment id', () => {
  const { RELAYCAST_TELEMETRY_COLLECTOR_TOKEN: _token, ...noToken } = TELEMETRY_MINIMAL;
  for (const env of [noToken, { ...noToken, RELAYCAST_TELEMETRY_COLLECTOR_TOKEN: '   ' }]) {
    assert.throws(
      () => telemetryCollectorFromEnv(env),
      (error) => error instanceof BaseUrlError && error.code === 'missing_telemetry_collector_token' && /RELAYCAST_TELEMETRY_COLLECTOR_TOKEN/.test(error.message),
    );
  }
  const dir = mkdtempSync(join(tmpdir(), 'relaycast-telemetry-'));
  try {
    const emptyFile = join(dir, 'empty');
    writeFileSync(emptyFile, '\n');
    assert.throws(
      () => telemetryCollectorFromEnv({ ...noToken, RELAYCAST_TELEMETRY_COLLECTOR_TOKEN_FILE: emptyFile }),
      (error) => error instanceof BaseUrlError && error.code === 'missing_telemetry_collector_token',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const { RELAYCAST_TELEMETRY_DEPLOYMENT_ID: _deployment, ...noDeployment } = TELEMETRY_MINIMAL;
  for (const env of [
    noDeployment,
    { ...noDeployment, RELAYCAST_TELEMETRY_DEPLOYMENT_ID: '  ' },
    // The pre-review variable name and HOSTNAME are not fallbacks.
    { ...noDeployment, RELAYCAST_TELEMETRY_DEPLOYMENT: 'acme-prod', HOSTNAME: 'relaycast-0' },
  ]) {
    assert.throws(
      () => telemetryCollectorFromEnv(env),
      (error) => error instanceof BaseUrlError && error.code === 'missing_telemetry_collector_deployment_id' && /no hostname default/.test(error.message),
    );
  }
  for (const bad of ['-leading-dash', 'has space', 'slash/inside', 'x'.repeat(129), 'é-unicode']) {
    assert.throws(
      () => telemetryCollectorFromEnv({ ...TELEMETRY_MINIMAL, RELAYCAST_TELEMETRY_DEPLOYMENT_ID: bad }),
      (error) => error instanceof BaseUrlError && error.code === 'invalid_telemetry_config' && error.message.includes('RELAYCAST_TELEMETRY_DEPLOYMENT_ID'),
      bad,
    );
  }
  assert.equal(telemetryCollectorFromEnv({ ...TELEMETRY_MINIMAL, RELAYCAST_TELEMETRY_DEPLOYMENT_ID: 'x'.repeat(128) }).deployment, 'x'.repeat(128));
});

test('telemetry collector refuses malformed values', () => {
  const url = 'http://collector:8080/v1/events';
  const names = [
    'RELAYCAST_TELEMETRY_QUEUE_MAX',
    'RELAYCAST_TELEMETRY_BATCH_MAX',
    'RELAYCAST_TELEMETRY_FLUSH_MS',
    'RELAYCAST_TELEMETRY_MAX_ATTEMPTS',
    'RELAYCAST_TELEMETRY_BACKOFF_MS',
    'RELAYCAST_TELEMETRY_REQUEST_TIMEOUT_MS',
    'RELAYCAST_TELEMETRY_DELIVERY_DEADLINE_MS',
    'RELAYCAST_TELEMETRY_SHUTDOWN_TIMEOUT_MS',
    'RELAYCAST_TELEMETRY_EVENT_MAX_BYTES',
    'RELAYCAST_TELEMETRY_BATCH_MAX_BYTES',
    'RELAYCAST_TELEMETRY_QUEUE_MAX_BYTES',
  ];
  for (const name of names) {
    for (const value of ['0', '-1', '1.5', 'soon', '1e3', '9007199254740993']) {
      assert.throws(
        () => telemetryCollectorFromEnv({ ...TELEMETRY_MINIMAL, [name]: value }),
        (error) => error instanceof BaseUrlError && error.code === 'invalid_telemetry_config' && /refused to start/.test(error.message) && error.message.includes(name),
        `${name}=${value}`,
      );
    }
  }
  // Byte relations: a batch must hold one maximal event plus the 55-byte frame;
  // the queue must hold one maximal event.
  assert.equal(
    telemetryCollectorFromEnv({ ...TELEMETRY_MINIMAL, RELAYCAST_TELEMETRY_EVENT_MAX_BYTES: '1000', RELAYCAST_TELEMETRY_BATCH_MAX_BYTES: '1055', RELAYCAST_TELEMETRY_QUEUE_MAX_BYTES: '1000' }).batchMaxBytes,
    1055,
  );
  assert.throws(
    () => telemetryCollectorFromEnv({ ...TELEMETRY_MINIMAL, RELAYCAST_TELEMETRY_EVENT_MAX_BYTES: '1000', RELAYCAST_TELEMETRY_BATCH_MAX_BYTES: '1054' }),
    (error) => error instanceof BaseUrlError && error.code === 'invalid_telemetry_config' && error.message.includes('RELAYCAST_TELEMETRY_BATCH_MAX_BYTES must be at least RELAYCAST_TELEMETRY_EVENT_MAX_BYTES + 55'),
  );
  assert.throws(
    () => telemetryCollectorFromEnv({ ...TELEMETRY_MINIMAL, RELAYCAST_TELEMETRY_EVENT_MAX_BYTES: '1000', RELAYCAST_TELEMETRY_QUEUE_MAX_BYTES: '999' }),
    (error) => error instanceof BaseUrlError && error.code === 'invalid_telemetry_config' && error.message.includes('RELAYCAST_TELEMETRY_QUEUE_MAX_BYTES must be at least RELAYCAST_TELEMETRY_EVENT_MAX_BYTES'),
  );
  for (const bad of [
    'not a url',
    'http://collector.example.com/',
    'https://user:pw@collector.example.com/',
    'ftp://collector/',
    'http://collector:8080/v1/events?token=x',
    'http://collector:8080/v1/events?',
    'http://collector:8080/v1/events#frag',
    'http://collector:8080/v1/events#',
  ]) {
    assert.throws(
      () => telemetryCollectorFromEnv({ ...TELEMETRY_MINIMAL, RELAYCAST_TELEMETRY_COLLECTOR_URL: bad }),
      (error) => error instanceof BaseUrlError && error.code === 'invalid_telemetry_collector_url',
      bad,
    );
  }
  const { RELAYCAST_TELEMETRY_COLLECTOR_TOKEN: _token, ...noToken } = TELEMETRY_MINIMAL;
  assert.throws(
    () => telemetryCollectorFromEnv({ ...noToken, RELAYCAST_TELEMETRY_COLLECTOR_URL: url, RELAYCAST_TELEMETRY_COLLECTOR_TOKEN_FILE: '/nonexistent/relaycast-token' }),
    (error) => error instanceof BaseUrlError && error.code === 'unreadable_secret_file',
  );
});

test('a malformed telemetry setting exits 64 before engine handoff', () => {
  const result = spawnSync(process.execPath, [entrypoint, ...acceptedArgs], {
    encoding: 'utf8',
    env: { ...process.env, RELAYCAST_TELEMETRY_COLLECTOR_URL: 'http://collector.example.com/' },
  });
  assert.equal(result.status, 64, result.stderr);
  assert.match(result.stderr, /RELAYCAST_TELEMETRY_COLLECTOR_URL must use https/);
});

test('a collector URL without a token or deployment id exits 64 before engine handoff', () => {
  const base = { ...process.env };
  for (const key of Object.keys(base)) if (key.startsWith('RELAYCAST_TELEMETRY_')) delete base[key];
  const noToken = spawnSync(process.execPath, [entrypoint, ...acceptedArgs], {
    encoding: 'utf8',
    env: { ...base, RELAYCAST_TELEMETRY_COLLECTOR_URL: 'http://collector:8080/v1/events', RELAYCAST_TELEMETRY_DEPLOYMENT_ID: 'acme-prod' },
  });
  assert.equal(noToken.status, 64, noToken.stderr);
  assert.match(noToken.stderr, /missing_telemetry_collector_token|RELAYCAST_TELEMETRY_COLLECTOR_TOKEN\(_FILE\) is not/);
  const noDeployment = spawnSync(process.execPath, [entrypoint, ...acceptedArgs], {
    encoding: 'utf8',
    env: { ...base, RELAYCAST_TELEMETRY_COLLECTOR_URL: 'http://collector:8080/v1/events', RELAYCAST_TELEMETRY_COLLECTOR_TOKEN: 'collector-token', HOSTNAME: 'relaycast-0' },
  });
  assert.equal(noDeployment.status, 64, noDeployment.stderr);
  assert.match(noDeployment.stderr, /missing_telemetry_collector_deployment_id|RELAYCAST_TELEMETRY_DEPLOYMENT_ID is not/);
  assert.doesNotMatch(noToken.stderr + noDeployment.stderr, /collector-token/);
});

// Review repairs (#636): explicit destination, token charset, replica hostname, retry knobs.

const isRefusal = (code) => (error) => error instanceof BaseUrlError && error.code === code && /refused to start/.test(error.message);

test('F5: RELAYCAST_TELEMETRY_DESTINATION=collector without a collector URL is a hard error (missing_telemetry_collector_url)', () => {
  const { RELAYCAST_TELEMETRY_COLLECTOR_URL: _url, ...noUrl } = TELEMETRY_MINIMAL;
  for (const env of [{ ...noUrl, RELAYCAST_TELEMETRY_DESTINATION: 'collector' }, { RELAYCAST_TELEMETRY_DESTINATION: 'collector', RELAYCAST_TELEMETRY_COLLECTOR_URL: '  ' }]) {
    assert.throws(() => telemetryCollectorFromEnv(env), isRefusal('missing_telemetry_collector_url'));
  }
  assert.throws(
    () => telemetryCollectorFromEnv({ RELAYCAST_TELEMETRY_DESTINATION: 'collector', RELAYCAST_TELEMETRY_COLLECTOR_URL: 'http://collector:8080/v1/events', RELAYCAST_TELEMETRY_DEPLOYMENT_ID: 'acme-prod' }),
    isRefusal('missing_telemetry_collector_token'),
  );
  assert.equal(telemetryCollectorFromEnv({ ...TELEMETRY_MINIMAL, RELAYCAST_TELEMETRY_DESTINATION: 'collector' }).deployment, 'acme-prod');
});

test('F5: an unsupported RELAYCAST_TELEMETRY_DESTINATION (posthog, typos) is refused, never silently ignored', () => {
  for (const destination of ['posthog', 'Collector', 'file', 'off']) {
    assert.throws(
      () => telemetryCollectorFromEnv({ ...TELEMETRY_MINIMAL, RELAYCAST_TELEMETRY_DESTINATION: destination }),
      isRefusal('invalid_telemetry_destination'),
      destination,
    );
  }
});

test('F5: RELAYCAST_TELEMETRY_DESTINATION=none disables export even with a collector URL set', () => {
  assert.equal(telemetryCollectorFromEnv({ ...TELEMETRY_MINIMAL, RELAYCAST_TELEMETRY_DESTINATION: 'none' }), undefined);
});

test('F5: a collector token with whitespace or control characters is refused without echoing it (invalid_telemetry_collector_token)', () => {
  for (const token of ['tok SECRET_VALUE', 'tok\tSECRET_VALUE', 'tok\u0001SECRET_VALUE', 'tok-SECRET_VALUE-é']) {
    assert.throws(
      () => telemetryCollectorFromEnv({ ...TELEMETRY_MINIMAL, RELAYCAST_TELEMETRY_COLLECTOR_TOKEN: token }),
      (error) => isRefusal('invalid_telemetry_collector_token')(error) && !error.message.includes('SECRET_VALUE'),
      JSON.stringify(token.length),
    );
  }
});

test('F6: a deployment id equal to the replica hostname is refused (invalid_telemetry_collector_deployment_id)', () => {
  assert.throws(
    () => telemetryCollectorFromEnv({ ...TELEMETRY_MINIMAL, RELAYCAST_TELEMETRY_DEPLOYMENT_ID: 'relaycast-0' }, { replicaHostnames: ['relaycast-0'] }),
    isRefusal('invalid_telemetry_collector_deployment_id'),
  );
  assert.throws(
    () => telemetryCollectorFromEnv({ ...TELEMETRY_MINIMAL, RELAYCAST_TELEMETRY_DEPLOYMENT_ID: 'Relaycast-7d9f-abcde' }, { replicaHostnames: ['relaycast-7d9f-abcde'] }),
    isRefusal('invalid_telemetry_collector_deployment_id'),
  );
  // By default env.HOSTNAME is one of the replica hostnames.
  assert.throws(
    () => telemetryCollectorFromEnv({ ...TELEMETRY_MINIMAL, RELAYCAST_TELEMETRY_DEPLOYMENT_ID: 'relaycast-pod-xyz12', HOSTNAME: 'relaycast-pod-xyz12' }),
    isRefusal('invalid_telemetry_collector_deployment_id'),
  );
  assert.equal(
    telemetryCollectorFromEnv({ ...TELEMETRY_MINIMAL, HOSTNAME: 'relaycast-0' }, { replicaHostnames: ['relaycast-0', undefined, ''] }).deployment,
    'acme-prod',
  );
});

test('F6: a deployment id equal to HOSTNAME exits 64 before engine handoff', () => {
  const base = { ...process.env };
  for (const key of Object.keys(base)) if (key.startsWith('RELAYCAST_TELEMETRY_')) delete base[key];
  const result = spawnSync(process.execPath, [entrypoint, ...acceptedArgs], {
    encoding: 'utf8',
    env: { ...base, ...TELEMETRY_MINIMAL, RELAYCAST_TELEMETRY_DEPLOYMENT_ID: 'relaycast-pod-xyz12', HOSTNAME: 'relaycast-pod-xyz12' },
  });
  assert.equal(result.status, 64, result.stderr);
  assert.match(result.stderr, /not this replica's hostname/);
  assert.doesNotMatch(result.stderr, /collector-token/);
});

test('F7/F8: RELAYCAST_TELEMETRY_BACKOFF_MS and RELAYCAST_TELEMETRY_RETRY_AFTER_MAX_MS are knobs with defaults; Retry-After is capped at 30000', () => {
  assert.deepEqual(
    (({ backoffMs, retryAfterMaxMs }) => ({ backoffMs, retryAfterMaxMs }))(telemetryCollectorFromEnv(TELEMETRY_MINIMAL)),
    { backoffMs: 500, retryAfterMaxMs: 30000 },
  );
  assert.equal(telemetryCollectorFromEnv({ ...TELEMETRY_MINIMAL, RELAYCAST_TELEMETRY_RETRY_AFTER_MAX_MS: '0' }).retryAfterMaxMs, 0);
  assert.equal(telemetryCollectorFromEnv({ ...TELEMETRY_MINIMAL, RELAYCAST_TELEMETRY_RETRY_AFTER_MAX_MS: '30000' }).retryAfterMaxMs, 30000);
  for (const value of ['30001', '60000', '-1', '1.5', 'soon']) {
    assert.throws(
      () => telemetryCollectorFromEnv({ ...TELEMETRY_MINIMAL, RELAYCAST_TELEMETRY_RETRY_AFTER_MAX_MS: value }),
      (error) => isRefusal('invalid_telemetry_config')(error) && error.message.includes('RELAYCAST_TELEMETRY_RETRY_AFTER_MAX_MS'),
      value,
    );
  }
});

test('F5/F7/F8: help documents the destination, token charset, hostname rule and retry knobs', () => {
  const result = run(['--help']);
  assert.equal(result.status, 0, result.stderr);
  for (const name of ['RELAYCAST_TELEMETRY_DESTINATION', 'RELAYCAST_TELEMETRY_BACKOFF_MS', 'RELAYCAST_TELEMETRY_RETRY_AFTER_MAX_MS']) {
    assert.match(result.stdout, new RegExp(name));
  }
});
