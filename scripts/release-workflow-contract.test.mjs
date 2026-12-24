import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { projectDockerDependencyMaps, PUBLISHED_PACKAGE_DIRS } from "./release-contract.mjs";
import {
  assertPublishedIntegrity,
  assertReleaseMetadata,
  assertReusableReleaseTag,
  provenanceDigest,
  readReleaseProvenance,
  assertSourceProvenance,
} from "./release-provenance.mjs";

const DOCKER_PACKAGE_NAMES = [
  "@relaycast/a2a",
  "@relaycast/types",
  "@relaycast/engine",
];

// Captured from `npm view @relaycast/<package>@<version> dist.integrity`.
// These make the fixture reproduce a real registry-backed Docker lock refresh.
const NPM_REGISTRY_DOCKER_INTEGRITIES = {
  "8.5.4": {
    "@relaycast/a2a": "sha512-gCHYFmLJmug0Tf6H28NQLIFyCzMDNGScaX7qwp+540XvQ/4P0MGKp1hE8RBuUxeU/YINS/PMd569GFvY44P+JQ==",
    "@relaycast/types": "sha512-o4wfVaeQwA9epX4hJxmT3y3UKVmzH5iZgHlZPLYkLFIzyOu8mmYriK896WL/0qXfLz9ZvJivNHmf6W+6cgZCFw==",
    "@relaycast/engine": "sha512-VRG2HCRkHfl8kjLdDPo70SlH3EbzFGwFmKvA3w4z3/4qnXO7+6paPYHchTHe01qRkQtlOwNZqDE4yRvegs/6dA==",
  },
  "8.5.5": {
    "@relaycast/a2a": "sha512-jYey3emrze19XXF+hAI0nEuwicI6MOHOO8zugi1GZqsC8akhjYOgAKDZzIzSUl/Ug/wm6/g3cv9qtfGj7tCgSA==",
    "@relaycast/types": "sha512-36VPTinFLPmnt8dTIWoXNNkAgjL0gZSBJzUz29ludyqVqhJx2vdbqwFOQG3tRqQGDgmb2WM8IEZRl90sm+do5g==",
    "@relaycast/engine": "sha512-Ebny3qhkr3tr6Ghf1o+gwF6obvyr+e7HAOzYxNmX92zC6q/wkCwZEn4o16Ta1iyUHAX4ddDxGMAIB5aU0Ze61A==",
  },
};

const PROVENANCE = {
  schema: 1,
  sourceCommit: "a".repeat(40),
  sourceTree: "b".repeat(40),
  version: "8.6.0",
  distTag: "latest",
  packages: [
    {
      name: "@relaycast/types",
      version: "8.6.0",
      tarball: "release-artifacts/relaycast-types-8.6.0.tgz",
      integrity: "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==",
      shasum: "c".repeat(40),
    },
  ],
};

const workflow = readFileSync(
  new URL("../.github/workflows/publish-npm.yml", import.meta.url),
  "utf8",
);
const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const validateReleaseTag = fileURLToPath(
  new URL("./validate-release-tag.mjs", import.meta.url),
);
const restoreReleaseLockMetadata = fileURLToPath(
  new URL("./restore-release-lock-metadata.mjs", import.meta.url),
);
const cutChangelog = fileURLToPath(
  new URL("./cut-changelog.mjs", import.meta.url),
);

function git(cwd, args, options = {}) {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    input: options.input,
    ...options,
    env: { ...process.env, ...(options.env ?? {}) },
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

// Git may still be settling a temporary object/lock entry when a fixture is
// removed, especially on hosted Linux runners. Move the fixture out of the
// namespace used by the test before removing it, then retry only filesystem
// contention errors. This keeps cleanup from racing a child Git process while
// still surfacing unexpected failures.
function removeTemporaryDirectory(directory) {
  const cleanupDirectory = `${directory}.cleanup-${process.pid}-${randomUUID()}`;
  try {
    renameSync(directory, cleanupDirectory);
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }

  const retryableErrors = new Set(["EBUSY", "EMFILE", "ENFILE", "ENOTEMPTY"]);
  for (let attempt = 0; ; attempt += 1) {
    try {
      rmSync(cleanupDirectory, { recursive: true, force: true });
      return;
    } catch (error) {
      if (!retryableErrors.has(error?.code) || attempt >= 120) throw error;
      const wait = new Int32Array(new SharedArrayBuffer(4));
      Atomics.wait(wait, 0, 0, 250);
    }
  }
}

function archiveRevision(revision, target) {
  const archivePath = `${target}.tar`;
  const archived = spawnSync("git", ["archive", "-o", archivePath, revision], {
    cwd: repositoryRoot,
  });
  assert.equal(archived.status, 0, archived.stderr?.toString());
  const extracted = spawnSync("tar", ["-xf", "-", "-C", target], {
    input: readFileSync(archivePath),
  });
  rmSync(archivePath, { force: true });
  assert.equal(extracted.status, 0, extracted.stderr?.toString());
}

function bumpFixtureVersion(root, version, dockerIntegrities) {
  const packageDirs = readdirSync(path.join(root, "packages"), {
    withFileTypes: true,
  })
    .filter(
      (entry) =>
        entry.isDirectory() &&
        existsSync(path.join(root, "packages", entry.name, "package.json")),
    )
    .map((entry) => `packages/${entry.name}/package.json`);
  for (const file of packageDirs) {
    const manifestPath = path.join(root, file);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.version = version;
    for (const type of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
      for (const name of Object.keys(manifest[type] ?? {})) {
        if (name.startsWith("@relaycast/")) manifest[type][name] = version;
      }
    }
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  }
  const rootLockPath = path.join(root, "package-lock.json");
  const rootLock = JSON.parse(readFileSync(rootLockPath, "utf8"));
  for (const [key, entry] of Object.entries(rootLock.packages ?? {})) {
    if (!/^packages\/[^/]+$/.test(key)) continue;
    entry.version = version;
    for (const type of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
      for (const name of Object.keys(entry[type] ?? {})) {
        if (name.startsWith("@relaycast/")) entry[type][name] = version;
      }
    }
  }
  writeFileSync(rootLockPath, `${JSON.stringify(rootLock, null, 2)}\n`);
  writeFileSync(path.join(root, "packages/sdk-typescript/src/version.ts"), `export const SDK_VERSION = ${JSON.stringify(version)} as const;\n`);
  writeFileSync(path.join(root, "packages/cli/src/version.ts"), `export const CLI_VERSION = ${JSON.stringify(version)} as const;\n`);

  for (const name of ["Dockerfile", "Dockerfile.render"]) {
    const dockerfilePath = path.join(root, name);
    const source = readFileSync(dockerfilePath, "utf8");
    const updated = source.replace(/^ARG RELAYCAST_ENGINE_VERSION=\S+/m, `ARG RELAYCAST_ENGINE_VERSION=${version}`);
    if (updated === source) {
      throw new Error(`${name} ARG RELAYCAST_ENGINE_VERSION default not found to bump`);
    }
    writeFileSync(dockerfilePath, updated);
  }
  const dockerManifestPath = path.join(root, "docker/package.json");
  const dockerManifest = JSON.parse(readFileSync(dockerManifestPath, "utf8"));
  dockerManifest.version = version;
  dockerManifest.dependencies["@relaycast/engine"] = version;
  writeFileSync(dockerManifestPath, `${JSON.stringify(dockerManifest, null, 2)}\n`);

  const dockerLockPath = path.join(root, "docker/package-lock.json");
  const dockerLock = JSON.parse(readFileSync(dockerLockPath, "utf8"));
  projectDockerDependencyMaps(dockerLock, rootLock);
  dockerLock.version = version;
  dockerLock.packages[""].version = version;
  dockerLock.packages[""].dependencies["@relaycast/engine"] = version;
  for (const [key, entry] of Object.entries(dockerLock.packages)) {
    if (!key.startsWith("node_modules/@relaycast/")) continue;
    const name = key.slice("node_modules/".length);
    const shortName = name.slice("@relaycast/".length);
    assert.ok(dockerIntegrities[name], `missing registry integrity for ${name}@${version}`);
    entry.version = version;
    entry.resolved = `https://registry.npmjs.org/${name}/-/${shortName}-${version}.tgz`;
    entry.integrity = dockerIntegrities[name];

  }
  writeFileSync(dockerLockPath, `${JSON.stringify(dockerLock, null, 2)}\n`);
  const runbookPath = path.join(root, "RUNBOOK.md");
  let runbook = readFileSync(runbookPath, "utf8");
  for (const pattern of [
    /(`@relaycast\/engine`\s+\*\*)\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(\*\*)/,
    /(version command must print `)\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(`)/,
    /(from engine )\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(\.)/,
    /(image is on )\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?( or later)/,
    /(In engine )\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(,)/,
  ]) runbook = runbook.replace(pattern, `$1${version}$2`);
  writeFileSync(runbookPath, runbook);
}

function seedFixtureChangelogs(root) {
  const contents =
    "# Changelog\n\n## [Unreleased - Patch]\n\n### Fixed\n\n- Release fixture.\n\n## [8.5.4] - 2026-09-08\n\n### Fixed\n\n- Previous release.\n";
  for (const relativePath of [
    "CHANGELOG.md",
    // All package changelogs except Rust ship on the shared release line,
    // including Swift, which is absent from the npm publication matrix.
    ...readdirSync(path.join(root, "packages"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name !== "sdk-rust")
      .map((entry) => `packages/${entry.name}/CHANGELOG.md`),
  ]) {
    const changelogPath = path.join(root, relativePath);
    if (existsSync(changelogPath)) writeFileSync(changelogPath, contents);
  }
}

function releaseTagMessage(fixture) {
  return [
    `Release v${fixture.version}`,
    "",
    "Relaycast-NPM-Dist-Tag: latest",
    `Relaycast-Source-Commit: ${fixture.sourceCommit}`,
    `Relaycast-Source-Tree: ${fixture.sourceTree}`,
    "Relaycast-Release-Date: 2026-09-09",
    `Relaycast-Package-Provenance-SHA256: ${fixture.provenanceDigest}`,
  ].join("\n");
}

function createFixtureTag(fixture) {
  git(fixture.root, ["tag", "-a", `v${fixture.version}`, "-m", releaseTagMessage(fixture)]);
}

function writeFixtureProvenance(fixture) {
  const lock = JSON.parse(
    readFileSync(path.join(fixture.root, "docker/package-lock.json"), "utf8"),
  );
  const provenance = {
    schema: 1,
    sourceCommit: fixture.sourceCommit,
    sourceTree: fixture.sourceTree,
    version: fixture.version,
    distTag: "latest",
    packages: DOCKER_PACKAGE_NAMES.map((name, index) => ({
      name,
      version: fixture.version,
      tarball: `release-artifacts/relaycast-${name.slice("@relaycast/".length)}-${fixture.version}.tgz`,
      integrity: lock.packages[`node_modules/${name}`].integrity,
      shasum: String(index + 1).repeat(40),
    })),
  };
  const provenancePath = path.join(fixture.root, "release-provenance.json");
  writeFileSync(provenancePath, `${JSON.stringify(provenance, null, 2)}\n`);
  return { provenancePath, provenanceDigest: provenanceDigest(provenance) };
}

function releaseTagFixture({ alteredSource = false, mutateReleaseFile, versionBump = false } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "relaycast-release-tag-"));
  const version = "8.5.5";
  const fromTag = "v8.5.4";
  archiveRevision("HEAD", root);
  git(root, ["init", "-q"]);
  git(root, ["config", "user.email", "release-test@example.com"]);
  git(root, ["config", "user.name", "Release Test"]);
  const sourceVersion = versionBump ? "8.5.4" : version;
  bumpFixtureVersion(
    root,
    sourceVersion,
    NPM_REGISTRY_DOCKER_INTEGRITIES[sourceVersion],
  );
  seedFixtureChangelogs(root);
  git(root, ["add", "."]);
  git(root, ["commit", "-qm", "source"]);
  const sourceCommit = git(root, ["rev-parse", "HEAD"]);
  const sourceTree = git(root, ["rev-parse", "HEAD^{tree}"]);

  git(root, ["tag", fromTag]);
  if (versionBump) {
    bumpFixtureVersion(root, version, NPM_REGISTRY_DOCKER_INTEGRITIES[version]);
  }
  const cut = spawnSync(
    process.execPath,
    [cutChangelog, "--version", version, "--from-tag", fromTag, "--date", "2026-09-09"],
    { cwd: root, encoding: "utf8" },
  );
  assert.equal(cut.status, 0, cut.stderr);
  if (mutateReleaseFile) {
    const filePath = path.join(root, mutateReleaseFile);
    if (mutateReleaseFile === "packages/engine/package.json") {
      const manifest = JSON.parse(readFileSync(filePath, "utf8"));
      manifest.scripts = { ...(manifest.scripts ?? {}), postinstall: "echo unauthorized" };
      writeFileSync(filePath, `${JSON.stringify(manifest, null, 2)}\n`);
    } else if (mutateReleaseFile === "package-lock.json") {
      const lock = JSON.parse(readFileSync(filePath, "utf8"));
      lock.packages["packages/engine"].license = "MIT";
      writeFileSync(filePath, `${JSON.stringify(lock, null, 2)}\n`);
    } else if (mutateReleaseFile === "docker/package-lock.json") {
      const lock = JSON.parse(readFileSync(filePath, "utf8"));
      lock.packages[""].name = "unauthorized-image-name";
      writeFileSync(filePath, `${JSON.stringify(lock, null, 2)}\n`);
    } else {
      writeFileSync(filePath, `${readFileSync(filePath, "utf8")}\nrelease fixture mutation\n`);
    }
  }
  if (alteredSource) {
    writeFileSync(path.join(root, "README.md"), "altered application source\n");
  }
  git(root, ["add", "."]);
  git(root, ["commit", "-qm", `chore(release): v${version}`], {
    env: {
      GIT_AUTHOR_DATE: "2026-09-10T00:05:00Z",
      GIT_COMMITTER_DATE: "2026-09-10T00:05:00Z",
    },
  });
  const tagCommit = git(root, ["rev-parse", "HEAD"]);
  const fixture = { root, sourceCommit, sourceTree, tagCommit, version };
  Object.assign(fixture, writeFixtureProvenance(fixture));
  createFixtureTag(fixture);
  return fixture;
}

function validateTag(fixture, { printReleaseDate = false } = {}) {
  return spawnSync(
    process.execPath,
    [
      validateReleaseTag,
      "--tag",
      `v${fixture.version}`,
      "--source-commit",
      fixture.sourceCommit,
      "--source-tree",
      fixture.sourceTree,
      "--version",
      fixture.version,
      "--dist-tag",
      "latest",
      "--provenance-digest",
      fixture.provenanceDigest,
      "--provenance-manifest",
      fixture.provenancePath,
      ...(printReleaseDate ? ["--print-release-date"] : []),
    ],
    { cwd: fixture.root, encoding: "utf8" },
  );
}

function attemptFreshTagPublish(fixture) {
  const remote = path.join(fixture.root, "release-remote.git");
  const initialized = spawnSync("git", ["init", "--bare", "-q", remote], {
    cwd: fixture.root,
    encoding: "utf8",
  });
  assert.equal(initialized.status, 0, initialized.stderr);
  git(fixture.root, ["remote", "add", "origin", remote]);

  const validation = validateTag(fixture);
  if (validation.status !== 0) {
    git(fixture.root, ["tag", "-d", `v${fixture.version}`]);
    return { validation, pushed: false };
  }
  git(fixture.root, ["push", "origin", `v${fixture.version}`]);
  return { validation, pushed: true };
}

/** Shell scripts of all steps: block scalars (any indicator) or one-liners. */
function runScripts(source) {
  return [
    ...source.matchAll(
      /^ {6}(?:- | {2})run: *(?:[|>].*\n((?: {9,}.*(?:\n|$)|[ \t]*\n)+)|(.*))/gm,
    ),
  ].map((match) => match[1] ?? match[2]);
}

describe("publish workflow safety contract", () => {
  it("never interpolates expressions into shell scripts", () => {
    for (const name of ["publish-npm.yml", "publish-rust.yml"]) {
      const source = readFileSync(
        new URL(`../.github/workflows/${name}`, import.meta.url),
        "utf8",
      );
      const scripts = runScripts(source);
      assert.equal(
        scripts.length,
        source.match(/^\s*(?:- )?run:/gm).length,
        `${name}: every run step must be inspected`,
      );
      for (const script of scripts) {
        assert.doesNotMatch(script, /\$\{\{/, `${name}: pass values through env`);
      }
    }
  });

  it("inspects run scripts in every YAML scalar form", () => {
    const body = "echo ${{ inputs.value }}";
    for (const header of ["|", "|-", "|+", ">", ">-", "|2-", "| # note"]) {
      for (const key of ["      - run", "        run"]) {
        const [script] = runScripts(
          `${key}: ${header}\n          echo first\n\n          ${body}\n      - name: Next\n`,
        );
        assert.ok(script.includes(body), `${key}: ${header}`);
        assert.ok(!script.includes("Next"), `${key}: ${header}`);
      }
    }
    assert.deepEqual(runScripts(`        run: ${body}\n`), [body]);
  });

  it("offers lockstep publication only", () => {
    const packageInput = workflow.slice(
      workflow.indexOf("      package:"),
      workflow.indexOf("      version:"),
    );
    assert.match(packageInput, /options:\n\s+- all\n/);
    assert.doesNotMatch(
      packageInput,
      /- (?:a2a|types|engine|sdk-typescript|cli|mcp|react|openclaw)/,
    );
    assert.doesNotMatch(workflow, /^  publish-single:/m);
    assert.doesNotMatch(workflow, /needs\.publish-single/);
  });

  it("runs deterministic release checks before any publish job", () => {
    const tests = workflow.indexOf("npm run test:release");
    const migrationImmutability = workflow.indexOf(
      "node scripts/check-published-engine-migrations.mjs",
    );
    const validation = workflow.indexOf(
      'node scripts/check-release-contract.mjs --version "$NEW_VERSION" --allow-placeholder-docker-lock',
    );
    const publishJob = workflow.indexOf("  publish-packages:");
    assert.ok(
      tests > 0 &&
        migrationImmutability > tests &&
        validation > migrationImmutability &&
        publishJob > validation,
    );
    const preparation = workflow.indexOf(
      "node scripts/prepared-release.mjs prepare",
    );
    assert.ok(
      preparation > validation && preparation < publishJob,
      "the exact candidate must be prepared and validated before publication",
    );
    for (const job of [
      "publish-packages",
      "verify-publish",
      "create-release",
    ]) {
      assert.match(jobBlock(job), /release-provenance\.mjs release/);
      assert.match(
        jobBlock(job),
        /DIST_TAG: \$\{\{ needs\.build\.outputs\.effective_tag \}\}\n[\s\S]*?release-provenance\.mjs release[\s\S]*?--dist-tag "\$DIST_TAG"/,
      );
    }
  });

  it("carries versioned source constants through the prepared candidate artifact", () => {
    const build = jobBlock("build");
    const preparation = build.indexOf(
      "node scripts/prepared-release.mjs prepare",
    );
    assert.ok(preparation !== -1, "candidate preparation not found");
    for (const [directory, variable, constant] of [
      ["sdk-typescript", "sdkVersionPath", "SDK_VERSION"],
      ["cli", "cliVersionPath", "CLI_VERSION"],
    ]) {
      assert.match(
        build.slice(0, preparation),
        new RegExp(
          `path\\.join\\(packagesDir, '${directory}', 'src', 'version\\.ts'\\)`,
        ),
        `${directory}/src/version.ts must be versioned before the candidate is prepared`,
      );
      assert.match(
        build.slice(0, preparation),
        new RegExp(
          `writeFileSync\\(${variable}, 'export const ${constant} = '`,
        ),
      );
    }
    assert.match(
      build.slice(preparation),
      /path: \|[\s\S]*prepared-release\.bundle/,
    );
    assert.match(
      build.slice(preparation),
      /path: \|[\s\S]*prepared-release\.json/,
    );
    assert.match(jobBlock("create-release"), /prepared-release\.mjs restore/);
  });

  it("bumps the Docker lock root engine pin on the placeholder path", () => {
    const build = jobBlock("build");
    assert.match(
      build,
      /dockerLock\.packages\[''\]\.dependencies\?\.\['@relaycast\/engine'\]/,
    );
    assert.match(
      build,
      /dockerLock\.packages\[''\]\.dependencies\['@relaycast\/engine'\] = version/,
    );
  });

  it("publishes and releases only after the all-package matrix succeeds", () => {
    const matrixStart = workflow.indexOf("      matrix:\n        package:");
    const matrixEnd = workflow.indexOf("\n\n    steps:", matrixStart);
    const matrixPackages = [
      ...workflow
        .slice(matrixStart, matrixEnd)
        .matchAll(/^          - (\S+)$/gm),
    ].map((match) => match[1]);
    assert.deepEqual(matrixPackages, PUBLISHED_PACKAGE_DIRS);
    assert.match(workflow, /needs\.publish-packages\.result == 'success'/);
  });

  function jobBlock(name) {
    const start = workflow.indexOf(`\n  ${name}:\n`);
    assert.ok(start !== -1, `job "${name}" not found`);
    // The next line indented at exactly two spaces (a sibling top-level key
    // or a comment introducing the next job) ends this job's block; a
    // shallower indent-prefix match would also match every 4+-space step
    // line inside this same job.
    const nextMatch = /\n {2}\S/.exec(workflow.slice(start + 1));
    const next = nextMatch ? start + 1 + nextMatch.index : workflow.length;
    return workflow.slice(start, next);
  }

  it("independently reconciles the npm registry before releasing, and creates the release only after that succeeds", () => {
    const verify = jobBlock("verify-publish");
    assert.match(verify, /needs: \[build, publish-packages\]/);
    // Every published package name must actually be checked against the
    // registry, not just the matrix's own workspace directory names.
    for (const pkg of [
      "@relaycast/a2a",
      "@relaycast/types",
      "@relaycast/engine",
      "@relaycast/sdk",
      "relaycast",
      "@relaycast/mcp",
      "@relaycast/react",
      "@relaycast/openclaw",
    ]) {
      assert.match(verify, new RegExp(`"${pkg.replace(/[/]/g, "\\/")}"`));
    }
    assert.match(verify, /npm view "\$\{pkg\}@\$\{NEW_VERSION\}" version/);
    assert.match(verify, /npm-dist-tag\.mjs verify-many/);
    assert.match(verify, /--tag "\$DIST_TAG"/);
    assert.match(verify, /exit 1/);

    const createRelease = jobBlock("create-release");
    assert.match(createRelease, /needs: \[build, publish-packages, verify-publish\]/);
    assert.match(createRelease, /needs\.verify-publish\.result == 'success'/);
  });

  it("never defaults a prerelease version's npm dist-tag to latest", () => {
    const build = jobBlock("build");
    assert.match(build, /IS_PRERELEASE=true/);
    assert.match(
      build,
      /IS_PRERELEASE" = "true" \] && \[ "\$REQUESTED_TAG" = "latest" \]/,
    );
    assert.match(build, /EFFECTIVE_TAG="next"/);
    assert.match(build, /effective_tag=\$EFFECTIVE_TAG/);

    const publishPackages = jobBlock("publish-packages");
    // The actual npm publish invocations must use the computed effective
    // tag, not the raw, unguarded workflow_dispatch input.
    assert.doesNotMatch(publishPackages, /github\.event\.inputs\.tag/);
    const publishSteps = publishPackages
      .split(/\n(?= {6}- name: )/)
      .filter((step) => /^\s+npm publish /m.test(step));
    assert.equal(publishSteps.length, 2, "dry-run and real publish steps");
    for (const step of publishSteps) {
      assert.match(
        step,
        /DIST_TAG: \$\{\{ needs\.build\.outputs\.effective_tag \}\}/,
      );
      assert.match(step, /npm publish[^\n]*--tag "\$DIST_TAG"/);
    }
  });

  it("resumes a partially published matrix without making tag propagation a matrix failure", () => {
    const publishPackages = jobBlock("publish-packages");
    const publishStep = publishPackages.slice(
      publishPackages.indexOf("- name: Publish to NPM"),
    );
    assert.match(publishStep, /npm view "\$\{PACKAGE_NAME\}@\$\{NEW_VERSION\}" version/);
    assert.match(publishStep, /dist\.integrity/);
    assert.match(publishStep, /already matches this build; skipping/);
    assert.doesNotMatch(publishStep, /npm-dist-tag\.mjs/);
    assert.doesNotMatch(publishStep, /^\s*npm dist-tag/m);
  });

  it("reconciles every dist-tag in one longer bounded, read-only window", () => {
    const verify = jobBlock("verify-publish");
    assert.match(verify, /npm-dist-tag\.mjs verify-many/);
    assert.match(verify, /NPM_TAG_VERIFY_ATTEMPTS/);
    assert.match(verify, /NPM_TAG_VERIFY_DELAY_MS/);
    assert.match(verify, /--package \"\$pkg\"/);
    assert.doesNotMatch(verify, /^\s*npm dist-tag/m);
    assert.match(workflow, /NPM_TAG_VERIFY_ATTEMPTS: 30/);
    assert.match(workflow, /NPM_TAG_VERIFY_DELAY_MS: 10000/);
  });

  it("publishes and reconciles exact build tarballs, never a version-only registry match", () => {
    const publishPackages = jobBlock("publish-packages");
    assert.match(publishPackages, /release-provenance\.json/);
    assert.match(publishPackages, /npm publish "\$GITHUB_WORKSPACE\/\$TARBALL"/);
    const verify = jobBlock("verify-publish");
    assert.match(verify, /release-provenance\.mjs published/);
    assert.match(verify, /dist\.integrity/);
  });

  it("prepares the exact release candidate once after packing without a second build", () => {
    const build = jobBlock("build");
    const pack = build.indexOf("- name: Pack packages");
    const prepare = build.indexOf("node scripts/prepared-release.mjs prepare");
    assert.ok(
      pack !== -1 && prepare > pack,
      "candidate preparation must follow packing",
    );
    const upload = build.indexOf("- name: Upload build artifacts");
    assert.ok(upload > prepare, "only a validated candidate may be uploaded");
    assert.doesNotMatch(build.slice(prepare, upload), /continue-on-error/);
    assert.equal((build.match(/prepared-release\.mjs prepare/g) ?? []).length, 1);
    assert.equal((build.match(/run: npx turbo build/g) ?? []).length, 1);
    assert.equal((build.match(/run: npx turbo test/g) ?? []).length, 1);
    assert.equal((build.match(/- name: Pack packages/g) ?? []).length, 1);
    assert.match(build, /fetch-depth: 0/);
    assert.doesNotMatch(
      build.slice(prepare),
      /npm (?:ci|install|pack|view)|npx turbo (?:build|test)/,
    );
    assert.match(
      build,
      /prepared_record_sha256:.*steps\.prepare\.outputs\.record_sha256/,
    );
    assert.match(build, /release_date:.*steps\.prepare\.outputs\.release_date/);
  });

  it("keeps preparation integration fixtures in CI without adding release latency", () => {
    const ciWorkflow = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
    assert.match(ciWorkflow, /npm run test:release-preparation\b/);
    assert.doesNotMatch(workflow, /npm run test:release-preparation\b/);
  });

  it("projects source workspace versions without resolving or restoring dependency metadata", () => {
    const build = jobBlock("build");
    const versioning = build.indexOf("- name: Version all packages");
    const project = build.indexOf("node scripts/project-release-lock.mjs");
    const validate = build.indexOf("Validate release version, changelog, and generated-source parity");
    const reinstall = build.indexOf("- name: Clean reinstall after version bump");
    assert.ok(versioning !== -1 && project > versioning, "lock projection must follow workspace version edits");
    assert.ok(validate > project, "parity validation must follow lock projection");
    assert.ok(reinstall > validate, "clean install must use the validated projected lockfile");
    assert.doesNotMatch(workflow, /npm (?:install|update)[^\n]*--package-lock-only/);
    assert.doesNotMatch(workflow, /restore-release-lock-metadata\.mjs/);
    assert.match(build.slice(project, validate), /--version/);
    const npmVersion = build.match(/^\s*npm version[^\n]+/m)?.[0];
    assert.ok(npmVersion, "workspace version computation not found");
    assert.match(npmVersion, /--package-lock=false/);
    assert.match(npmVersion, /--ignore-scripts/);
  });


  it("restores peer metadata at its source JSON position", () => {
    const root = mkdtempSync(path.join(tmpdir(), "relaycast-release-lock-metadata-"));
    try {
      const sourceLock = {
        name: "fixture",
        lockfileVersion: 3,
        packages: {
          "packages/example": {
            version: "1.0.0",
            peer: true,
            engines: { node: ">=22" },
            funding: { url: "https://example.test" },
          },
        },
      };
      writeFileSync(path.join(root, "package-lock.json"), `${JSON.stringify(sourceLock, null, 2)}\n`);
      git(root, ["init"]);
      git(root, ["config", "user.email", "release-test@example.com"]);
      git(root, ["config", "user.name", "Release Test"]);
      git(root, ["add", "package-lock.json"]);
      git(root, ["commit", "-m", "source lock"]);

      const refreshedLock = structuredClone(sourceLock);
      refreshedLock.packages["packages/example"].version = "1.1.0";
      delete refreshedLock.packages["packages/example"].peer;
      writeFileSync(path.join(root, "package-lock.json"), `${JSON.stringify(refreshedLock, null, 2)}\n`);

      const restored = spawnSync(process.execPath, [restoreReleaseLockMetadata], {
        cwd: root,
        encoding: "utf8",
      });
      assert.equal(restored.status, 0, restored.stderr);

      const expectedLock = structuredClone(sourceLock);
      expectedLock.packages["packages/example"].version = "1.1.0";
      assert.equal(
        readFileSync(path.join(root, "package-lock.json"), "utf8"),
        `${JSON.stringify(expectedLock, null, 2)}\n`,
      );
    } finally {
      removeTemporaryDirectory(root);
    }
  });

  it("reuses a matching tagged tree on rerun and tags before reconciling main", () => {
    const createRelease = jobBlock("create-release");
    // Rebasing a release commit after packages have already been published
    // from its pre-rebase tree would tag different code than what was
    // actually tested and published; this must never reappear.
    assert.doesNotMatch(createRelease, /git rebase/);

    const tagPush = createRelease.indexOf('git push origin "${TAG}"');
    const mainMerge = createRelease.indexOf("git merge --no-edit origin/main");
    assert.ok(tagPush !== -1, "tag push not found");
    assert.ok(mainMerge !== -1, "main merge reconciliation not found");
    assert.ok(
      tagPush < mainMerge,
      "the tag must be pushed before any attempt to reconcile the release commit with main",
    );
    assert.match(createRelease, /prepared-release\.mjs restore/);
    assert.match(createRelease, /git checkout --theirs/);
  });

  it("restores the validated candidate before any remote tag push", () => {
    const createRelease = jobBlock("create-release");
    const restore = createRelease.indexOf(
      "node scripts/prepared-release.mjs restore",
    );
    const tagPush = createRelease.indexOf('git push origin "${TAG}"');
    const mainMerge = createRelease.indexOf("git merge --no-edit origin/main");
    assert.ok(restore !== -1, "prepared candidate restore not found");
    assert.ok(
      tagPush > restore,
      "remote tag push must follow prepared candidate verification",
    );
    assert.ok(
      mainMerge > tagPush,
      "main reconciliation must follow the exact prepared tag push",
    );
    assert.match(
      createRelease,
      /PREPARED_RECORD_SHA256: \$\{\{ needs\.build\.outputs\.prepared_record_sha256 \}\}\n[\s\S]*?--expected-record-sha256 "\$PREPARED_RECORD_SHA256"/,
    );
    assert.match(createRelease, /--github-env "\$GITHUB_ENV"/);
    assert.match(createRelease, /fetch-depth: 1/);
    assert.doesNotMatch(
      createRelease,
      /git tag -a|validate-release-tag\.mjs|refresh-docker-lock\.mjs/,
    );
  });

  it("does not regenerate or repack the candidate after publication", () => {
    const createRelease = jobBlock("create-release");
    const tagPush = createRelease.indexOf('git push origin "${TAG}"');
    assert.ok(tagPush !== -1, "tag push not found");
    // A later changelog recut is allowed only for best-effort main merge
    // reconciliation; it must never alter the release tag or candidate.
    const beforeTagPush = createRelease.slice(0, tagPush);
    assert.doesNotMatch(
      beforeTagPush,
      /cut-changelog\.mjs|refresh-docker-lock\.mjs|npm (?:install|ci|pack|view)|npx turbo (?:build|test)/,
    );
    assert.doesNotMatch(
      createRelease,
      /prepared-release\.mjs prepare|git tag -a/,
    );
    assert.match(jobBlock("publish-packages"), /needs: build/);
  });

  it("preserves an annotated tag date across a validation retry after midnight", () => {
    const fixture = releaseTagFixture();
    try {
      const validation = validateTag(fixture, { printReleaseDate: true });
      assert.equal(validation.status, 0, validation.stderr);
      assert.equal(validation.stdout.trim(), "2026-09-09");
    } finally {
      removeTemporaryDirectory(fixture.root);
    }
  });

  it("stages every changelog after conflict recovery re-cuts the release", () => {
    const createRelease = jobBlock("create-release");
    const recut = createRelease.indexOf("node scripts/cut-changelog.mjs --version \"$NEW_VERSION\" --date \"$RELEASE_DATE\"");
    const staging = createRelease.indexOf("git add CHANGELOG.md packages/*/CHANGELOG.md", recut);
    assert.ok(recut !== -1, "conflict recovery changelog recut not found");
    assert.ok(staging > recut, "conflict recovery must stage all changelogs after recut");
  });

  it("escalates permissions per job instead of workflow-wide", () => {
    const topLevelPermissions = workflow.slice(
      workflow.indexOf("\npermissions:"),
      workflow.indexOf("\nenv:"),
    );
    assert.match(topLevelPermissions, /contents: read/);
    assert.doesNotMatch(topLevelPermissions, /contents: write/);
    assert.doesNotMatch(topLevelPermissions, /id-token: write/);

    assert.match(jobBlock("publish-packages"), /id-token: write/);
    assert.match(jobBlock("create-release"), /contents: write/);
  });
});

describe("release tag reuse execution", () => {
  it("rejects an annotated tag with correct metadata when its tree alters application source", () => {
    const fixture = releaseTagFixture({ alteredSource: true });
    try {
      const result = validateTag(fixture);
      assert.notEqual(result.status, 0);
      assert.match(`${result.stderr}${result.stdout}`, /non-release paths: README\.md/);
    } finally {
      removeTemporaryDirectory(fixture.root);
    }
  });

  it("reuses the exact valid tag tree across a simulated UTC-day retry", () => {
    const fixture = releaseTagFixture();
    try {
      const first = validateTag(fixture);
      assert.equal(first.status, 0, first.stderr);
      const taggedTree = git(fixture.root, ["rev-parse", "v8.5.5^{tree}"]);
      git(fixture.root, ["reset", "--hard", fixture.sourceCommit]);
      const retry = validateTag(fixture);
      assert.equal(retry.status, 0, retry.stderr);
      git(fixture.root, ["reset", "--hard", "v8.5.5^{commit}"]);
      assert.equal(git(fixture.root, ["rev-parse", "HEAD^{tree}"]), taggedTree);
      assert.equal(fixture.tagCommit, git(fixture.root, ["rev-parse", "HEAD"]));
    } finally {
      removeTemporaryDirectory(fixture.root);
    }
  });

  it("chooses the previous stable tag from source ancestry, not a future fetched tag", () => {
    const fixture = releaseTagFixture();
    try {
      git(fixture.root, ["tag", "v99.0.0", fixture.tagCommit]);
      const result = validateTag(fixture);
      assert.equal(result.status, 0, result.stderr);
    } finally {
      removeTemporaryDirectory(fixture.root);
    }
  });

  it("accepts a real version-bumped Docker lockfile and reuses it across a retry", () => {
    const fixture = releaseTagFixture({ versionBump: true });
    try {
      const first = validateTag(fixture);
      assert.equal(first.status, 0, first.stderr);
      const lock = JSON.parse(readFileSync(path.join(fixture.root, "docker/package-lock.json"), "utf8"));
      const sourceLock = JSON.parse(
        git(fixture.root, ["show", `${fixture.sourceCommit}:docker/package-lock.json`]),
      );
      assert.equal(lock.version, fixture.version);
      assert.equal(lock.packages[""].version, fixture.version);
      assert.equal(lock.packages[""].dependencies["@relaycast/engine"], fixture.version);
      for (const name of DOCKER_PACKAGE_NAMES) {
        const entry = lock.packages[`node_modules/${name}`];
        const sourceEntry = sourceLock.packages[`node_modules/${name}`];
        assert.equal(entry.version, fixture.version);
        assert.equal(entry.integrity, NPM_REGISTRY_DOCKER_INTEGRITIES[fixture.version][name]);
        assert.equal(sourceEntry.integrity, NPM_REGISTRY_DOCKER_INTEGRITIES["8.5.4"][name]);
        assert.notEqual(entry.integrity, sourceEntry.integrity);
      }
      git(fixture.root, ["reset", "--hard", fixture.sourceCommit]);
      const retry = validateTag(fixture);
      assert.equal(retry.status, 0, retry.stderr);
    } finally {
      removeTemporaryDirectory(fixture.root);
    }
  });

  it("publishes a fresh tag only after exact local validation succeeds", () => {
    const fixture = releaseTagFixture({ versionBump: true });
    try {
      const result = attemptFreshTagPublish(fixture);
      assert.equal(result.validation.status, 0, result.validation.stderr);
      assert.equal(result.pushed, true);
      assert.match(
        git(fixture.root, ["ls-remote", "--tags", "origin", "refs/tags/v8.5.5"]),
        /refs\/tags\/v8\.5\.5$/,
      );
    } finally {
      removeTemporaryDirectory(fixture.root);
    }
  });

  for (const name of DOCKER_PACKAGE_NAMES) {
    it(`blocks an initial remote tag for a provenance-mismatched ${name} Docker integrity`, () => {
      const fixture = releaseTagFixture({ versionBump: true });
      try {
        const lockPath = path.join(fixture.root, "docker/package-lock.json");
        const lock = JSON.parse(readFileSync(lockPath, "utf8"));
        lock.packages[`node_modules/${name}`].integrity =
          NPM_REGISTRY_DOCKER_INTEGRITIES["8.5.4"][name];
        writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
        git(fixture.root, ["add", "docker/package-lock.json"]);
        git(fixture.root, ["commit", "--amend", "-qm", `test: wrong ${name} integrity`], {
          env: {
            GIT_AUTHOR_DATE: "2026-09-09T12:00:00Z",
            GIT_COMMITTER_DATE: "2026-09-09T12:00:00Z",
          },
        });
        git(fixture.root, ["tag", "-d", "v8.5.5"]);
        createFixtureTag(fixture);
        const result = attemptFreshTagPublish(fixture);
        assert.notEqual(result.validation.status, 0);
        assert.match(
          `${result.validation.stderr}${result.validation.stdout}`,
          /outside its exact release transformation|unexpected release edits/,
        );
        assert.equal(result.pushed, false);
        assert.equal(
          git(fixture.root, ["ls-remote", "--tags", "origin", "refs/tags/v8.5.5"]),
          "",
        );
        const localTag = spawnSync(
          "git",
          ["show-ref", "--verify", "--quiet", "refs/tags/v8.5.5"],
          { cwd: fixture.root },
        );
        assert.notEqual(localTag.status, 0, "invalid fresh local tag must be deleted");
      } finally {
        removeTemporaryDirectory(fixture.root);
      }
    });
  }

  it("rejects a provenance manifest whose content does not match the annotated digest", () => {
    const fixture = releaseTagFixture();
    try {
      const provenance = JSON.parse(readFileSync(fixture.provenancePath, "utf8"));
      provenance.packages[0].integrity = NPM_REGISTRY_DOCKER_INTEGRITIES["8.5.4"]["@relaycast/a2a"];
      writeFileSync(fixture.provenancePath, `${JSON.stringify(provenance, null, 2)}\n`);
      const result = validateTag(fixture);
      assert.notEqual(result.status, 0);
      assert.match(`${result.stderr}${result.stdout}`, /provenance digest does not match/);
    } finally {
      removeTemporaryDirectory(fixture.root);
    }
  });

  for (const file of [
    "packages/engine/package.json",
    "package-lock.json",
    "docker/package-lock.json",
    "Dockerfile",
    "Dockerfile.render",
    "RUNBOOK.md",
    "CHANGELOG.md",
  ]) {
    it(`rejects an arbitrary edit inside release-allowlisted ${file}`, () => {
      const fixture = releaseTagFixture({ mutateReleaseFile: file });
      try {
        const result = validateTag(fixture);
        assert.notEqual(result.status, 0);
        assert.match(
          `${result.stderr}${result.stdout}`,
          /outside its exact release transformation|unexpected release edits/,
        );
      } finally {
        removeTemporaryDirectory(fixture.root);
      }
    });
  }

  it("rejects a mode-only Dockerfile change", () => {
    const fixture = releaseTagFixture();
    try {
      git(fixture.root, ["checkout", "-q", fixture.sourceCommit]);
      const releasePatch = spawnSync(
        "git",
        ["diff", "--binary", fixture.sourceCommit, "v8.5.5"],
        { cwd: fixture.root, encoding: "utf8" },
      );
      assert.equal(releasePatch.status, 0, releasePatch.stderr);
      const applied = spawnSync("git", ["apply"], {
        cwd: fixture.root,
        input: releasePatch.stdout,
        encoding: "utf8",
      });
      assert.equal(applied.status, 0, applied.stderr);
      git(fixture.root, ["update-index", "--chmod=+x", "Dockerfile"]);
      git(fixture.root, ["commit", "-qm", "test: mode-only release mutation"]);
      git(fixture.root, ["tag", "-d", "v8.5.5"]);
      createFixtureTag(fixture);
      const result = validateTag(fixture);
      assert.notEqual(result.status, 0);
      assert.match(`${result.stderr}${result.stdout}`, /100644|non-regular/);
    } finally {
      removeTemporaryDirectory(fixture.root);
    }
  });

  it("rejects an allowlisted release path changed to a symlink", () => {
    const fixture = releaseTagFixture();
    try {
      git(fixture.root, ["checkout", "-q", fixture.sourceCommit]);
      const releasePatch = spawnSync(
        "git",
        ["diff", "--binary", fixture.sourceCommit, "v8.5.5"],
        { cwd: fixture.root, encoding: "utf8" },
      );
      assert.equal(releasePatch.status, 0, releasePatch.stderr);
      const applied = spawnSync("git", ["apply"], {
        cwd: fixture.root,
        input: releasePatch.stdout,
        encoding: "utf8",
      });
      assert.equal(applied.status, 0, applied.stderr);
      git(fixture.root, ["rm", "-q", "Dockerfile"]);
      symlinkSync("RUNBOOK.md", path.join(fixture.root, "Dockerfile"));
      git(fixture.root, ["add", "Dockerfile"]);
      git(fixture.root, ["commit", "-qm", "test: symlink release mutation"]);
      git(fixture.root, ["tag", "-d", "v8.5.5"]);
      createFixtureTag(fixture);
      const result = validateTag(fixture);
      assert.notEqual(result.status, 0);
      assert.match(`${result.stderr}${result.stdout}`, /non-regular|100644/);
    } finally {
      removeTemporaryDirectory(fixture.root);
    }
  });

  it("rejects a release merge commit even when its first parent is the source", () => {
    const fixture = releaseTagFixture();
    try {
      git(fixture.root, ["checkout", "-q", "-b", "release-side", fixture.sourceCommit]);
      git(fixture.root, ["commit", "--allow-empty", "-qm", "test: side parent"]);
      const sideCommit = git(fixture.root, ["rev-parse", "HEAD"]);
      const releaseTree = git(fixture.root, ["rev-parse", "v8.5.5^{tree}"]);
      const mergeCommit = git(fixture.root, [
        "commit-tree", releaseTree, "-p", fixture.sourceCommit, "-p", sideCommit,
      ], { input: "test: merge release\n" });
      git(fixture.root, ["reset", "--hard", mergeCommit]);
      git(fixture.root, ["tag", "-d", "v8.5.5"]);
      createFixtureTag(fixture);
      const result = validateTag(fixture);
      assert.notEqual(result.status, 0);
      assert.match(`${result.stderr}${result.stdout}`, /exactly one parent/);
    } finally {
      removeTemporaryDirectory(fixture.root);
    }
  });

  it("cuts a bare Unreleased block through the CLI fallback and updates comparison references", () => {
    const root = mkdtempSync(path.join(tmpdir(), "relaycast-cut-cli-"));
    try {
      mkdirSync(path.join(root, "packages"));
      writeFileSync(
        path.join(root, "CHANGELOG.md"),
        "# Changelog\n\n## [Unreleased]\n\n## [8.5.5] - 2026-09-08\n\n### Fixed\n\n- Previous\n",
      );
      git(root, ["init", "-q"]);
      git(root, ["config", "user.email", "release-test@example.com"]);
      git(root, ["config", "user.name", "Release Test"]);
      git(root, ["add", "."]);
      git(root, ["commit", "-qm", "chore: base"]);
      git(root, ["tag", "v8.5.5"]);
      writeFileSync(path.join(root, "release-note.txt"), "fallback\n");
      git(root, ["add", "."]);
      git(root, ["commit", "-qm", "fix: fallback release proof"]);

      const result = spawnSync(
        process.execPath,
        [cutChangelog, "--version", "8.6.0", "--from-tag", "v8.5.5", "--date", "2026-09-09"],
        { cwd: root, encoding: "utf8" },
      );
      assert.equal(result.status, 0, result.stderr);
      const changelog = readFileSync(path.join(root, "CHANGELOG.md"), "utf8");
      assert.match(changelog, /## \[8\.6\.0\] - 2026-09-09/);
      assert.match(changelog, /- Fallback release proof/);
      assert.match(
        changelog,
        /\[Unreleased\]: https:\/\/github\.com\/AgentWorkforce\/relaycast\/compare\/v8\.6\.0\.\.\.HEAD/,
      );
      assert.match(
        changelog,
        /\[8\.6\.0\]: https:\/\/github\.com\/AgentWorkforce\/relaycast\/compare\/v8\.5\.5\.\.\.v8\.6\.0/,
      );
    } finally {
      removeTemporaryDirectory(root);
    }
  });
});

describe("Rust SDK changelog release", () => {
  const rustWorkflow = readFileSync(
    new URL("../.github/workflows/publish-rust.yml", import.meta.url),
    "utf8",
  );

  it("cuts only the Rust changelog against sdk-rust tags", () => {
    const root = mkdtempSync(path.join(tmpdir(), "relaycast-cut-rust-"));
    try {
      const lockstep =
        "# Changelog\n\n## [Unreleased - Patch]\n\n### Fixed\n\n- Lockstep fix.\n\n## [8.5.5] - 2026-09-08\n";
      mkdirSync(path.join(root, "packages", "engine"), { recursive: true });
      mkdirSync(path.join(root, "packages", "sdk-rust"));
      writeFileSync(path.join(root, "CHANGELOG.md"), lockstep);
      writeFileSync(path.join(root, "packages", "engine", "CHANGELOG.md"), lockstep);
      writeFileSync(
        path.join(root, "packages", "sdk-rust", "CHANGELOG.md"),
        "# Changelog\n\n## [Unreleased - Major]\n\n### Removed\n\n- `Workspace::plan`.\n\n## [10.0.0] - 2026-10-15\n\n### Added\n\n- Previous.\n",
      );
      git(root, ["init", "-q"]);
      git(root, ["config", "user.email", "release-test@example.com"]);
      git(root, ["config", "user.name", "Release Test"]);
      git(root, ["add", "."]);
      git(root, ["commit", "-qm", "chore: base"]);
      git(root, ["tag", "v8.5.5"]);
      git(root, ["tag", "sdk-rust-v10.0.0"]);

      const cut = (version) =>
        spawnSync(
          process.execPath,
          [cutChangelog, "--package", "sdk-rust", "--version", version, "--date", "2026-10-28", "--dry-run"],
          { cwd: root, encoding: "utf8" },
        );
      const patch = cut("10.0.1");
      assert.equal(patch.status, 0, patch.stderr);
      assert.match(patch.stdout, /pending since sdk-rust-v10\.0\.0/);
      assert.match(patch.stderr, /marked Major but v10\.0\.1 is a Patch bump/);

      const major = spawnSync(
        process.execPath,
        [cutChangelog, "--package", "sdk-rust", "--version", "11.0.0", "--date", "2026-10-28"],
        { cwd: root, encoding: "utf8" },
      );
      assert.equal(major.status, 0, major.stderr);
      assert.doesNotMatch(major.stderr, /bump/);
      assert.equal(
        readFileSync(path.join(root, "packages", "sdk-rust", "CHANGELOG.md"), "utf8"),
        "# Changelog\n\n## [Unreleased]\n\n## [11.0.0] - 2026-10-28\n\n### Removed\n\n- `Workspace::plan`.\n\n## [10.0.0] - 2026-10-15\n\n### Added\n\n- Previous.\n",
      );
      assert.equal(readFileSync(path.join(root, "CHANGELOG.md"), "utf8"), lockstep);
      assert.equal(
        readFileSync(path.join(root, "packages", "engine", "CHANGELOG.md"), "utf8"),
        lockstep,
      );
    } finally {
      removeTemporaryDirectory(root);
    }
  });

  it("leaves Unreleased in place for a hyphenated prerelease", () => {
    const result = spawnSync(
      process.execPath,
      [cutChangelog, "--package", "sdk-rust", "--version", "11.0.0-rc-1", "--dry-run"],
      { cwd: repositoryRoot, encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /prerelease v11\.0\.0-rc-1: leaving \[Unreleased\] in place/);
  });

  it("commits the version alone when main's Rust changelog changed during the release", () => {
    assert.match(
      rustWorkflow,
      /git diff --quiet HEAD~1 origin\/main -- "\$CHANGELOG"/,
    );
    assert.match(rustWorkflow, /git restore --staged --worktree "\$CHANGELOG"/);
    const fallback = rustWorkflow.indexOf('git restore --staged --worktree "$CHANGELOG"');
    const rebase = rustWorkflow.indexOf("if ! git rebase origin/main; then");
    assert.ok(fallback < rebase);
  });

  it("rejects --package for a lockstep package", () => {
    const result = spawnSync(
      process.execPath,
      [cutChangelog, "--package", "engine", "--version", "12.1.1", "--dry-run"],
      { cwd: repositoryRoot, encoding: "utf8" },
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /own version line/);
  });

  it("cuts the changelog before publishing and commits it with the version", () => {
    const cutStep = rustWorkflow.indexOf(
      'node scripts/cut-changelog.mjs --package sdk-rust --version "$NEW_VERSION"',
    );
    const publishStep = rustWorkflow.indexOf("- name: Publish to crates.io");
    assert.notEqual(cutStep, -1);
    assert.ok(cutStep < publishStep);
    assert.match(
      rustWorkflow,
      /git add packages\/sdk-rust\/Cargo\.toml packages\/sdk-rust\/CHANGELOG\.md/,
    );
  });
});

describe("release provenance adversarial cases", () => {
  it("rejects stale or wrong-source packages instead of accepting a version-only match", () => {
    assert.throws(
      () => assertPublishedIntegrity(PROVENANCE, "@relaycast/types", "sha512-stale"),
      /different artifact integrity/,
    );
    assert.throws(
      () => assertPublishedIntegrity(PROVENANCE, "@relaycast/types", PROVENANCE.packages[0].integrity, "8.6.1"),
      /provenance version/,
    );
    assert.throws(
      () => assertSourceProvenance(PROVENANCE, "d".repeat(40), PROVENANCE.sourceTree),
      /immutable workflow source/,
    );
    assert.doesNotThrow(
      () => assertReleaseMetadata(PROVENANCE, PROVENANCE.version, PROVENANCE.distTag),
    );
    assert.throws(
      () => assertReleaseMetadata(PROVENANCE, PROVENANCE.version, "next"),
      /requested version and npm dist-tag/,
    );
  });

  it("rejects lightweight and wrong-tree tag reuse while allowing a matching rerun tree", () => {
    const common = {
      tagTree: "e".repeat(40),
      releaseTree: "e".repeat(40),
      tagMessage: [
        "Release v8.6.0",
        "Relaycast-NPM-Dist-Tag: latest",
        `Relaycast-Source-Commit: ${PROVENANCE.sourceCommit}`,
        `Relaycast-Source-Tree: ${PROVENANCE.sourceTree}`,
        "Relaycast-Package-Provenance-SHA256: digest",
      ].join("\n"),
      version: PROVENANCE.version,
      distTag: PROVENANCE.distTag,
      sourceCommit: PROVENANCE.sourceCommit,
      sourceTree: PROVENANCE.sourceTree,
      packageProvenanceDigest: "digest",
    };
    assert.doesNotThrow(() => assertReusableReleaseTag({ tagType: "tag", ...common }));
    assert.throws(
      () => assertReusableReleaseTag({ tagType: "commit", ...common }),
      /annotated/,
    );
    assert.throws(
      () => assertReusableReleaseTag({ tagType: "tag", ...common, tagTree: "f".repeat(40) }),
      /tree differs/,
    );
  });

  it("rejects unsupported provenance schemas", () => {
    const manifestPath = new URL("../package.json", import.meta.url);
    assert.throws(() => readReleaseProvenance(manifestPath), /unsupported schema/);
  });

  it("rejects a bare optional provenance version instead of skipping its check", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "relaycast-provenance-"));
    const manifestPath = path.join(directory, "provenance.json");
    writeFileSync(manifestPath, JSON.stringify(PROVENANCE));
    try {
      const result = spawnSync(
        process.execPath,
        [
          fileURLToPath(new URL("./release-provenance.mjs", import.meta.url)),
          "published",
          "--manifest",
          manifestPath,
          "--package",
          "@relaycast/types",
          "--integrity",
          PROVENANCE.packages[0].integrity,
          "--version",
        ],
        { encoding: "utf8" },
      );
      assert.notEqual(result.status, 0);
      assert.match(`${result.stderr}${result.stdout}`, /--version requires a value/);
    } finally {
      removeTemporaryDirectory(directory);
    }
  });
});
