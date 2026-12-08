// Render startup coverage for Dockerfile.render. The self-host image test
// builds only Dockerfile, so it never exercises this entrypoint: taking the
// public origin from RENDER_EXTERNAL_URL, chowning a root-owned disk only
// when the mount root is not already `node`, and dropping to `node` before
// the engine starts.
//
// Requires a working `docker` CLI. Skips (not fails) the whole file if
// docker is unavailable, so this can still run on a machine without it.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test, { after, before, describe } from "node:test";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const RUN_ID = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const IMAGE_TAG = `relaycast-render-it:${RUN_ID}`;
const CONTAINER = `relaycast-render-it-${RUN_ID}`;
const VOLUME = `relaycast-render-it-${RUN_ID}`;
const PUBLIC_ORIGIN = "https://relay.example.onrender.com";
const ENGINE_PIN = JSON.parse(
  readFileSync(new URL("../docker/package.json", import.meta.url), "utf8"),
).dependencies["@relaycast/engine"];

function sh(cmd, args, options = {}) {
  return spawnSync(cmd, args, { encoding: "utf8", cwd: repoRoot, ...options });
}

function dockerAvailable() {
  return (
    sh("docker", ["version", "--format", "{{.Server.Version}}"]).status === 0
  );
}

function removeContainerQuiet(name) {
  sh("docker", ["rm", "--force", name]);
}

function publishedPort(name) {
  const published = sh("docker", ["port", name, "8787/tcp"]);
  assert.equal(
    published.status,
    0,
    `docker port failed for ${name}: ${published.stderr}`,
  );
  const match = published.stdout.trim().match(/127\.0\.0\.1:(\d+)$/);
  assert.ok(
    match,
    `docker returned an unexpected loopback port mapping for ${name}`,
  );
  return Number(match[1]);
}

function containerLogs(name) {
  return (
    sh("docker", ["logs", name]).stdout + sh("docker", ["logs", name]).stderr
  );
}

function containerState(name) {
  const result = sh("docker", ["inspect", "--format", "{{json .State}}", name]);
  if (result.status !== 0) return undefined;
  try {
    return JSON.parse(result.stdout);
  } catch {
    return { raw: result.stdout.trim() };
  }
}

function healthFailure(name, detail) {
  return new Error(
    `container ${name} ${detail}: ${JSON.stringify({
      state: containerState(name),
      logs: containerLogs(name),
    })}`,
  );
}

async function waitForReady(port, { name, timeoutMs = 30_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    const state = containerState(name);
    if (state && !state.Running) {
      throw healthFailure(name, "exited before becoming ready");
    }
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health/ready`);
      if (response.ok) {
        const body = await response.json();
        if (body?.ok === true && body?.database === "ok") return body;
      }
    } catch (error) {
      lastError = error;
    }
    await sleep(500);
  }
  throw healthFailure(
    name,
    `on port ${port} did not become ready in time: ${lastError?.message ?? "no response"}`,
  );
}

function engineProcess(name) {
  // docker top resolves uids with the host's passwd, so the image's `node`
  // (uid 1000) is printed under whatever name owns that uid on the host.
  // Compare the numeric uid to `id -u node` inside the image instead.
  const result = sh("docker", ["top", name, "-o", "uid,pid,args"]);
  assert.equal(result.status, 0, result.stderr);
  const line = result.stdout
    .split("\n")
    .find((row) => row.includes("entrypoint.mjs"));
  assert.ok(line, `no engine process in docker top:\n${result.stdout}`);
  const nodeUid = sh("docker", ["exec", name, "id", "-u", "node"]);
  assert.equal(nodeUid.status, 0, nodeUid.stderr);
  return { uid: line.trim().split(/\s+/)[0], nodeUid: nodeUid.stdout.trim(), line };
}

function dataOwner(name) {
  const result = sh("docker", ["exec", name, "stat", "-c", "%U", "/data"]);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

const dockerOk = dockerAvailable();
let port;

function teardown() {
  if (!dockerOk) return;
  removeContainerQuiet(CONTAINER);
  sh("docker", ["rmi", "--force", IMAGE_TAG]);
  sh("docker", ["volume", "rm", "--force", VOLUME]);
}

describe(
  "Render image startup (Dockerfile.render)",
  { skip: !dockerOk && "docker is not available", timeout: 900_000 },
  () => {
    before(async () => {
      try {
        const build = sh("docker", [
          "build",
          "-f",
          "Dockerfile.render",
          "-t",
          IMAGE_TAG,
          ".",
        ]);
        assert.equal(build.status, 0, `docker build failed: ${build.stderr}`);

        const configuredUser = sh("docker", [
          "inspect",
          "--format",
          "{{.Config.User}}",
          IMAGE_TAG,
        ]);
        assert.equal(configuredUser.stdout.trim(), "root");
        for (const key of [
          "io.relaycast.engine.version",
          "org.opencontainers.image.version",
        ]) {
          const labeled = sh("docker", [
            "inspect",
            "--format",
            `{{ index .Config.Labels "${key}" }}`,
            IMAGE_TAG,
          ]);
          assert.equal(labeled.status, 0, labeled.stderr);
          assert.equal(labeled.stdout.trim(), ENGINE_PIN, key);
        }
        const env = sh("docker", [
          "inspect",
          "--format",
          "{{json .Config.Env}}",
          IMAGE_TAG,
        ]);
        assert.equal(env.status, 0, env.stderr);
        assert.ok(
          JSON.parse(env.stdout).includes(`RELAYCAST_ENGINE_VERSION=${ENGINE_PIN}`),
        );

        // A new named volume is seeded from the image's node-owned /data.
        // Render's disk is root-owned, so reset the mount root before startup.
        const rootOwned = sh("docker", [
          "run",
          "--rm",
          "--entrypoint",
          "sh",
          "--mount",
          `type=volume,source=${VOLUME},target=/data`,
          IMAGE_TAG,
          "-c",
          "chown root:root /data && stat -c %U /data",
        ]);
        assert.equal(rootOwned.status, 0, rootOwned.stderr);
        assert.equal(rootOwned.stdout.trim(), "root");

        removeContainerQuiet(CONTAINER);
        const started = sh("docker", [
          "run",
          "-d",
          "--name",
          CONTAINER,
          "-p",
          "127.0.0.1::8787",
          "--mount",
          `type=volume,source=${VOLUME},target=/data`,
          "-e",
          `RENDER_EXTERNAL_URL=${PUBLIC_ORIGIN}`,
          IMAGE_TAG,
        ]);
        assert.equal(
          started.status,
          0,
          `docker run failed: ${started.stderr}`,
        );
        port = publishedPort(CONTAINER);
        await waitForReady(port, { name: CONTAINER });
      } catch (error) {
        teardown();
        throw error;
      }
    });

    after(teardown);

    test("becomes ready as node, using Render's URL, and chowns a root-owned disk only once", async () => {
      const ready = await waitForReady(port, { name: CONTAINER });
      assert.equal(ready.ok, true);
      assert.equal(dataOwner(CONTAINER), "node");

      const first = engineProcess(CONTAINER);
      assert.notEqual(first.uid, "0");
      assert.equal(first.uid, first.nodeUid);
      assert.match(
        first.line,
        new RegExp(
          `entrypoint\\.mjs --base-url ${PUBLIC_ORIGIN.replaceAll(".", "\\.")}`,
        ),
      );

      const touched = sh("docker", [
        "exec",
        "--user",
        "node",
        CONTAINER,
        "touch",
        "/data/ownership-marker",
      ]);
      assert.equal(touched.status, 0, touched.stderr);
      const stamped = sh("docker", [
        "exec",
        CONTAINER,
        "stat",
        "-c",
        "%Z",
        "/data/ownership-marker",
      ]);
      assert.equal(stamped.status, 0, stamped.stderr);
      const ctime = stamped.stdout.trim();
      // Second resolution so a recursive chown on the next boot cannot land
      // in the same second and look like a no-op.
      await sleep(1100);

      const restarted = sh("docker", ["restart", "--time", "10", CONTAINER]);
      assert.equal(restarted.status, 0, restarted.stderr);
      port = publishedPort(CONTAINER);
      await waitForReady(port, { name: CONTAINER });

      const again = sh("docker", [
        "exec",
        CONTAINER,
        "stat",
        "-c",
        "%Z",
        "/data/ownership-marker",
      ]);
      assert.equal(again.status, 0, again.stderr);
      assert.equal(
        again.stdout.trim(),
        ctime,
        "chown -R ran on a disk whose mount root was already node",
      );
      assert.equal(dataOwner(CONTAINER), "node");
      const restartedProcess = engineProcess(CONTAINER);
      assert.notEqual(restartedProcess.uid, "0");
      assert.equal(restartedProcess.uid, restartedProcess.nodeUid);
    });

    test("refuses to start when neither public origin is set", () => {
      const refused = sh("docker", ["run", "--rm", IMAGE_TAG]);
      assert.equal(refused.status, 64, refused.stderr);
      assert.match(
        refused.stderr,
        /neither RELAYCAST_BASE_URL nor RENDER_EXTERNAL_URL is set/,
      );
    });
  },
);
