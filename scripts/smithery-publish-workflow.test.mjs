// Runs the Smithery publish step of .github/workflows/deploy.yml with stub
// `npx` and `sleep` commands. A publish that never succeeds must fail the job.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, it } from "node:test";
import { parse } from "yaml";

const workflow = parse(
  readFileSync(new URL("../.github/workflows/deploy.yml", import.meta.url), "utf8"),
);
const job = workflow.jobs["deploy-smithery"];
const step = job.steps.find((candidate) => candidate.name === "Publish to Smithery (with retry)");

/** `body` is the stub CLI's shell script; $N is the 1-based attempt number. */
function publish(body) {
  const dir = mkdtempSync(join(tmpdir(), "smithery-publish-"));
  try {
    const stub = (name, script) => {
      writeFileSync(join(dir, name), `#!/bin/bash\n${script}\n`);
      chmodSync(join(dir, name), 0o755);
    };
    writeFileSync(join(dir, "attempts"), "");
    stub("npx", `echo x >> "${dir}/attempts"\nN=$(wc -l < "${dir}/attempts")\n${body}`);
    stub("sleep", "exit 0");
    writeFileSync(join(dir, "step.sh"), step.run);
    // GitHub's default shell for a run step on Linux is `bash -e {0}`.
    const result = spawnSync("bash", ["-e", join(dir, "step.sh")], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}`, SMITHERY_API_KEY: "stub" },
    });
    const attempts = readFileSync(join(dir, "attempts"), "utf8").split("\n").length - 1;
    return { status: result.status, stdout: result.stdout, attempts };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("Smithery publish step", () => {
  it("does not let the job or the step ignore a failure", () => {
    assert.equal(job["continue-on-error"], undefined);
    assert.equal(step["continue-on-error"], undefined);
  });

  it("fails after five attempts when the CLI exits non-zero", () => {
    const result = publish('echo "✗ Connection error."; exit 1');
    assert.equal(result.status, 1);
    assert.equal(result.attempts, 5);
    assert.match(result.stdout, /✗ Connection error\./);
    assert.match(result.stdout, /::error::Smithery publish failed on all 5 attempts/);
  });

  it("fails when the CLI reports a failure but exits zero", () => {
    const result = publish('echo "✓ Deployment accepted"; echo "✗ Deployment failed"; exit 0');
    assert.equal(result.status, 1);
    assert.equal(result.attempts, 5);
  });

  it("passes at once on a full publish", () => {
    const result = publish('echo "39 tools, 1 prompt"');
    assert.equal(result.status, 0);
    assert.equal(result.attempts, 1);
  });

  it("passes when a retry succeeds", () => {
    const result = publish('[ "$N" -ge 3 ] || exit 1; echo "39 tools, 1 prompt"');
    assert.equal(result.status, 0);
    assert.equal(result.attempts, 3);
  });

  it("warns without failing when it publishes with an incomplete scan", () => {
    const result = publish('echo "12 tools"');
    assert.equal(result.status, 0);
    assert.equal(result.attempts, 5);
    assert.match(result.stdout, /::warning::Published to Smithery/);
  });
});
