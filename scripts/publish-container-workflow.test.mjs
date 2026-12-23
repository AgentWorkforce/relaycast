import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, it } from "node:test";
import { parse } from "yaml";

const workflow = parse(
  readFileSync(new URL("../.github/workflows/publish-container.yml", import.meta.url), "utf8"),
);
const { steps } = workflow.jobs.publish;
const pin = steps.find((step) => step.id === "pin");
const main = "refs/heads/main";
const releaseRef = "refs/tags/v1.2.3";
const root = mkdtempSync(join(tmpdir(), "container-publish-"));
const origin = join(root, "origin");
const cwd = join(root, "checkout");
const git = (dir, ...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
const remote = (...args) => git(origin, ...args);
let release, merged, offMain;

before(() => {
  mkdirSync(origin);
  remote("init", "-q", "-b", "main");
  remote("config", "user.name", "Test");
  remote("config", "user.email", "test@example.com");
  remote("config", "commit.gpgsign", "false");
  remote("config", "tag.gpgsign", "false");
  for (const path of ["docker", "packages/engine", "scripts"]) {
    mkdirSync(join(origin, path), { recursive: true });
  }
  for (const file of ["verify-container-source.mjs", "release-provenance.mjs"]) {
    writeFileSync(join(origin, "scripts", file), readFileSync(new URL(file, import.meta.url)));
  }
  remote("add", ".");
  remote("commit", "-qm", "source");
  const source = remote("rev-parse", "HEAD");
  const tree = remote("rev-parse", "HEAD^{tree}");
  remote("branch", "concurrent");
  writeFileSync(join(origin, "docker/package.json"), '{"dependencies":{"@relaycast/engine":"1.2.3"}}');
  writeFileSync(join(origin, "packages/engine/package.json"), '{"version":"1.2.3"}');
  remote("add", ".");
  remote("commit", "-qm", "release");
  release = remote("rev-parse", "HEAD");
  remote(
    "tag",
    "-a",
    "v1.2.3",
    "-m",
    [
      "Release v1.2.3",
      "",
      "Relaycast-NPM-Dist-Tag: latest",
      `Relaycast-Source-Commit: ${source}`,
      `Relaycast-Source-Tree: ${tree}`,
      `Relaycast-Package-Provenance-SHA256: ${"a".repeat(64)}`,
    ].join("\n"),
  );
  remote("tag", "v1.2.3-beta.1");
  // publish-npm merges concurrent changes into the already tagged commit.
  remote("checkout", "-q", "concurrent");
  writeFileSync(join(origin, "unreleased.txt"), "concurrent change");
  remote("add", ".");
  remote("commit", "-qm", "concurrent change");
  remote("checkout", "-q", "main");
  remote("merge", "-q", "--no-edit", "concurrent");
  merged = remote("rev-parse", "HEAD");
  remote("checkout", "-qb", "other");
  remote("commit", "--allow-empty", "-qm", "unreviewed");
  offMain = remote("rev-parse", "HEAD");
  remote("clone", "-q", origin, cwd);
});

after(() => rmSync(root, { recursive: true, force: true }));

function check(ref, sha, tag, latest = false, checkout = sha) {
  git(cwd, "checkout", "-q", "--detach", checkout);
  const output = join(root, "output");
  writeFileSync(output, "");
  const env = {
    ...process.env,
    GITHUB_OUTPUT: output,
    GITHUB_REF: ref,
    GITHUB_SHA: sha,
    TAG: tag,
    LATEST: String(latest),
  };
  const result = spawnSync("bash", ["-ec", pin.run], { cwd, env, encoding: "utf8" });
  if (result.status === 0) assert.equal(readFileSync(output, "utf8"), "pinned=1.2.3\n");
  return result;
}

it("keeps publication manual, verifies before login and rechecks after attestation before tagging", () => {
  assert.deepEqual(Object.keys(workflow.on), ["workflow_dispatch"]);
  assert.equal(workflow.on.workflow_dispatch.inputs.latest.default, false);
  assert.deepEqual(pin.env, { TAG: "${{ inputs.tag }}", LATEST: "${{ inputs.latest }}" });
  assert.equal(steps[0].with["persist-credentials"], false);
  assert.equal(steps[0].with["fetch-depth"], 0);
  assert.ok(steps.indexOf(pin) < steps.findIndex((step) => step.uses?.startsWith("docker/login-action")));
  const push = steps.find((step) => step.id === "push");
  assert.match(push.with.outputs, /push-by-digest=true/);
  assert.match(push.with.labels, /revision=\$\{\{ github.sha \}\}/);
  const attest = steps.find((step) => step.uses?.startsWith("actions/attest-build-provenance"));
  assert.equal(attest.with["subject-digest"], "${{ steps.push.outputs.digest }}");
  const tag = steps.find((step) => step.run?.includes("imagetools create"));
  assert.ok(steps.indexOf(push) < steps.indexOf(attest) && steps.indexOf(attest) < steps.indexOf(tag));
  assert.match(tag.run, /node scripts\/verify-container-source\.mjs[\s\S]*imagetools create/);
  assert.equal(tag.env.TAG, pin.env.TAG);
  assert.equal(tag.env.LATEST, pin.env.LATEST);
  assert.match(steps.at(-1).run, /--source-ref \${GITHUB_REF} --source-digest \${GITHUB_SHA}/);
});

it("accepts the tagged release after a concurrent merge, never the merge itself", () => {
  for (const latest of [true, false]) {
    for (const ref of [releaseRef, main]) {
      const result = check(ref, release, "1.2.3", latest);
      assert.equal(result.status, 0, result.stderr);
      assert.match(check(ref, merged, "1.2.3", latest).stderr, /Dispatch from refs\/tags\/v1.2.3/);
    }
  }
});

it("rejects unrelated refs, an unmerged SHA and an attestation/checkout mismatch", () => {
  for (const ref of ["refs/heads/feature", "refs/tags/v1.2.2"]) {
    assert.match(check(ref, release, "1.2.3").stderr, /Dispatch from refs\/heads\/main/);
  }
  assert.match(check(main, offMain, "1.2.3-preview").stderr, /reachable from main/);
  assert.match(check(releaseRef, release, "1.2.3", true, merged).stderr, /attested dispatch SHA/);
});

it("only allows valid, non-release build suffixes on main without latest", () => {
  const tag = "1.2.3-selfhost.1";
  const result = check(main, merged, tag);
  assert.equal(result.status, 0, result.stderr);
  assert.match(check(main, merged, tag, true).stderr, /cannot move :latest/);
  assert.match(check(releaseRef, release, tag).stderr, /require main/);
  assert.match(check(main, merged, "1.2.3-beta.1").stderr, /collides/);
  for (const bad of ["1.2.4", "1.2.3-", "1.2.3-.a", "1.2.3-a/b", "1.2.3-a\nlatest", tag.repeat(10)]) {
    assert.equal(check(main, merged, bad).status, 1, bad);
  }
});

it("rejects a moved or missing remote tag even with a stale local release tag", () => {
  const message = remote("for-each-ref", "--format=%(contents)", releaseRef);
  remote("tag", "-f", "-a", "v1.2.3", release, "-m", message.replace("Tag: latest", "Tag: next"));
  assert.match(check(releaseRef, release, "1.2.3", true).stderr, /stable npm latest release/);
  assert.equal(check(releaseRef, release, "1.2.3").status, 0);
  remote("tag", "-f", "v1.2.3", merged);
  assert.match(check(releaseRef, release, "1.2.3").stderr, /Dispatch from refs\/tags\/v1.2.3/);
  remote("tag", "-f", "-a", "v1.2.3", release, "-m", "Unrelated");
  assert.match(check(releaseRef, release, "1.2.3").stderr, /Missing npm release metadata/);
  remote("tag", "-d", "v1.2.3");
  assert.match(check(releaseRef, release, "1.2.3").stderr, /git fetch/);
});
