// Runs before GHCR login and again immediately before assigning public tags.
// Use only Node built-ins and Git. The publish runner installs no dependencies.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { assertReusableReleaseTag } from "./release-provenance.mjs";

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const manifest = (path) => JSON.parse(readFileSync(path, "utf8"));
const { GITHUB_REF: ref, GITHUB_SHA: sha, TAG: tag, LATEST: latest } = process.env;
const pinned = manifest("docker/package.json").dependencies["@relaycast/engine"];
const releaseRef = `refs/tags/v${pinned}`;
const main = "refs/heads/main";

if (
  !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?$/.test(pinned) ||
  pinned !== manifest("packages/engine/package.json").version
) {
  throw new Error("Docker must pin the engine version built from this checkout");
}
if (!tag || tag.length > 128 || !["true", "false"].includes(latest)) {
  throw new Error("Expected an image tag of at most 128 characters and a boolean latest");
}
if (ref !== main && ref !== releaseRef) {
  throw new Error(`Dispatch from ${main} or ${releaseRef}`);
}
if (git("rev-parse", "HEAD") !== sha) {
  throw new Error("Checkout differs from the attested dispatch SHA");
}

if (tag === pinned) {
  // Use the remote tag, even on a rerun whose local tag may now be stale.
  git("fetch", "--no-tags", "origin", releaseRef);
  if (git("rev-parse", "FETCH_HEAD^{commit}") !== sha) {
    throw new Error(`Dispatch from ${releaseRef} to publish ${pinned}, or add a build suffix on main`);
  }
  const sourceCommit = git("show", "-s", "--format=%P", "HEAD");
  if (!/^[a-f0-9]{40}$/.test(sourceCommit)) {
    throw new Error("The npm release commit must have exactly one source parent");
  }
  const tagMessage = git("cat-file", "tag", "FETCH_HEAD");
  const distTag = tagMessage.match(/^Relaycast-NPM-Dist-Tag: (\S+)$/m)?.[1];
  const digest = tagMessage.match(/^Relaycast-Package-Provenance-SHA256: ([a-f0-9]{64})$/m)?.[1];
  if (!distTag || !digest) throw new Error("Missing npm release metadata");
  assertReusableReleaseTag({
    tagType: git("cat-file", "-t", "FETCH_HEAD"),
    tagTree: git("rev-parse", "FETCH_HEAD^{tree}"),
    releaseTree: git("rev-parse", "HEAD^{tree}"),
    tagMessage,
    version: pinned,
    distTag,
    sourceCommit,
    sourceTree: git("rev-parse", `${sourceCommit}^{tree}`),
    packageProvenanceDigest: digest,
  });
  if (latest === "true" && (pinned.includes("-") || distTag !== "latest")) {
    throw new Error("Only a stable npm latest release can move :latest");
  }
} else {
  if (!tag.startsWith(`${pinned}-`) || !/^[0-9A-Za-z][0-9A-Za-z.-]*$/.test(tag.slice(pinned.length + 1))) {
    throw new Error(`Expected ${pinned} or ${pinned}-<suffix>`);
  }
  if (ref !== main || latest === "true") {
    throw new Error("Suffixed builds require main and cannot move :latest");
  }
  // A release such as v1.2.3-beta.1 also looks like a suffixed 1.2.3 build.
  if (git("ls-remote", "--refs", "origin", `refs/tags/v${tag}`)) {
    throw new Error("Build suffix collides with an existing release tag");
  }
}

console.log(`pinned=${pinned}`);
