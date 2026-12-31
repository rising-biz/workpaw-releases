#!/usr/bin/env node
/**
 * Offline ReleasePlan and artifact provenance verifier.
 *
 * This module deliberately has no network, GitHub Actions or registry access. It
 * verifies the machine-readable contract that release adapters emit before a
 * release can be published: immutable source SHAs, exact toolchains, artifact
 * digests, SBOM/provenance subjects and an Ed25519 signature over the artifact
 * digest. The same functions are used by the fixture tests and by the CLI.
 *
 * Usage:
 *   node scripts/release-plan.mjs --bundle scripts/fixtures/release-plan/valid-bundle.json
 *   node scripts/release-plan.mjs --plan plan.json --artifacts artifacts.json --root ./staging
 */

import { createHash, createPublicKey, verify as verifySignature } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PLAN_SCHEMA = "workpaw.release-plan.v1";
const ARTIFACT_SCHEMA = "workpaw.artifact-record.v1";
const TAG_PATTERN = /^v[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/u;
const SHA1_PATTERN = /^[0-9a-f]{40}$/u;
const SHA256_PATTERN = /^[0-9a-f]{64}$/u;
const SHA256_URI_PATTERN = /^sha256:[0-9a-f]{64}$/u;
const VERSION_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$/u;
const SBOM_FORMATS = new Set(["spdx-json", "cyclonedx-json"]);
const PROVENANCE_FORMATS = new Set(["in-toto", "slsa"]);
const PREDICATE_TYPES = new Set([
  "https://slsa.dev/provenance/v1",
  "https://slsa.dev/provenance/v0.2",
]);

export class ReleasePlanError extends Error {
  constructor(path, message) {
    super(`${path}: ${message}`);
    this.name = "ReleasePlanError";
    this.path = path;
  }
}

function issue(path, message) {
  throw new ReleasePlanError(path, message);
}

function object(value, path) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    issue(path, "must be an object");
  }
  return value;
}

function array(value, path, { min = 0 } = {}) {
  if (!Array.isArray(value) || value.length < min) {
    issue(path, `must be an array with at least ${min} item(s)`);
  }
  return value;
}

function string(value, path) {
  if (typeof value !== "string" || value.length === 0) issue(path, "must be a non-empty string");
  return value;
}

function exactSha(value, path) {
  if (typeof value !== "string" || !SHA1_PATTERN.test(value)) {
    issue(path, "must be a 40-character lower-case Git commit SHA");
  }
  return value;
}

function sha256Uri(value, path) {
  if (typeof value !== "string" || !SHA256_URI_PATTERN.test(value)) {
    issue(path, "must be sha256:<64 lower-case hexadecimal characters>");
  }
  return value;
}

function sha256Hex(value, path) {
  if (typeof value !== "string" || !SHA256_PATTERN.test(value)) {
    issue(path, "must be 64 lower-case hexadecimal characters");
  }
  return value;
}

function requireVersion(value, path) {
  string(value, path);
  if (!VERSION_PATTERN.test(value) || /(?:latest|floating|\^|~|\*)/iu.test(value)) {
    issue(path, "must be an exact version, not a floating/latest selector");
  }
  return value;
}

function requireNoUnknownKeys(value, allowed, path) {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) issue(`${path}.${key}`, "unknown field");
  }
}

function verifyToolchain(toolchain, path = "plan.toolchain") {
  object(toolchain, path);
  const manifest = object(toolchain.manifest, `${path}.manifest`);
  if (Object.keys(manifest).length === 0) issue(`${path}.manifest`, "must record at least one tool");
  for (const [name, version] of Object.entries(manifest)) requireVersion(version, `${path}.manifest.${name}`);

  if (toolchain.base_images !== undefined) {
    array(toolchain.base_images, `${path}.base_images`);
    toolchain.base_images.forEach((image, index) => {
      object(image, `${path}.base_images[${index}]`);
      string(image.name, `${path}.base_images[${index}].name`);
      sha256Uri(image.digest, `${path}.base_images[${index}].digest`);
    });
  }
  return { manifest, base_images: toolchain.base_images ?? [] };
}

function verifyComponent(component, index) {
  const path = `plan.components[${index}]`;
  object(component, path);
  requireNoUnknownKeys(component, new Set(["name", "repository", "ref", "resolved_sha", "tag_policy"]), path);
  string(component.name, `${path}.name`);
  string(component.repository, `${path}.repository`);
  string(component.ref, `${path}.ref`);
  exactSha(component.resolved_sha, `${path}.resolved_sha`);
  if (component.tag_policy !== undefined) {
    if (!["annotated", "immutable", "explicit-ref"].includes(component.tag_policy)) {
      issue(`${path}.tag_policy`, "must be annotated, immutable or explicit-ref");
    }
  }
  return component;
}

export function validateReleasePlan(plan) {
  object(plan, "plan");
  requireNoUnknownKeys(plan, new Set(["schema", "release", "components", "dependencies", "toolchain", "registry", "targets", "artifact_policy", "signing_policy"]), "plan");
  if (plan.schema !== PLAN_SCHEMA) issue("plan.schema", `must equal ${PLAN_SCHEMA}`);

  const release = object(plan.release, "plan.release");
  requireNoUnknownKeys(release, new Set(["id", "tag", "channel", "repository"]), "plan.release");
  string(release.id, "plan.release.id");
  if (!TAG_PATTERN.test(string(release.tag, "plan.release.tag"))) issue("plan.release.tag", "must match vX.Y.Z[-prerelease]");
  if (!new Set(["stable", "beta"]).has(string(release.channel, "plan.release.channel"))) issue("plan.release.channel", "must be stable or beta");
  string(release.repository, "plan.release.repository");

  const components = array(plan.components, "plan.components", { min: 1 });
  const componentNames = new Set();
  components.forEach((component, index) => {
    verifyComponent(component, index);
    if (componentNames.has(component.name)) issue(`plan.components[${index}].name`, "duplicate component name");
    componentNames.add(component.name);
  });

  if (plan.dependencies !== undefined) {
    array(plan.dependencies, "plan.dependencies");
    plan.dependencies.forEach((edge, index) => {
      const path = `plan.dependencies[${index}]`;
      object(edge, path);
      string(edge.from, `${path}.from`);
      string(edge.to, `${path}.to`);
      if (!componentNames.has(edge.from) || !componentNames.has(edge.to)) issue(path, "from/to must name plan components");
      string(edge.reason, `${path}.reason`);
    });
  }

  const toolchain = verifyToolchain(plan.toolchain);
  if (plan.registry !== undefined) {
    const registry = object(plan.registry, "plan.registry");
    string(registry.host, "plan.registry.host");
    if (registry.namespace !== undefined) string(registry.namespace, "plan.registry.namespace");
    if (registry.immutable_tags !== true) issue("plan.registry.immutable_tags", "must be true");
  }

  array(plan.targets, "plan.targets", { min: 1 }).forEach((target, index) => {
    const path = `plan.targets[${index}]`;
    object(target, path);
    string(target.name, `${path}.name`);
    string(target.platform, `${path}.platform`);
  });

  const artifactPolicy = object(plan.artifact_policy, "plan.artifact_policy");
  for (const key of ["sbom_required", "provenance_required", "signature_required"]) {
    if (artifactPolicy[key] !== true) issue(`plan.artifact_policy.${key}`, "must be true");
  }
  if (artifactPolicy.sbom_formats !== undefined) {
    array(artifactPolicy.sbom_formats, "plan.artifact_policy.sbom_formats", { min: 1 });
    artifactPolicy.sbom_formats.forEach((format, index) => {
      if (!SBOM_FORMATS.has(format)) issue(`plan.artifact_policy.sbom_formats[${index}]`, "unsupported SBOM format");
    });
  }

  const signingPolicy = object(plan.signing_policy, "plan.signing_policy");
  string(signingPolicy.algorithm, "plan.signing_policy.algorithm");
  if (signingPolicy.algorithm !== "ed25519") issue("plan.signing_policy.algorithm", "offline verifier currently requires ed25519");
  string(signingPolicy.payload, "plan.signing_policy.payload");
  if (signingPolicy.payload !== "artifact-digest-uri") issue("plan.signing_policy.payload", "must be artifact-digest-uri");

  return { ...plan, _componentMap: new Map(components.map((component) => [component.name, component])), _toolchain: toolchain };
}

function readRelative(root, path, fieldPath) {
  string(path, fieldPath);
  if (isAbsolute(path) || path.split(/[\\/]/u).includes("..")) issue(fieldPath, "must be a relative path within the verification root");
  try {
    return readFileSync(resolve(root, path));
  } catch (error) {
    issue(fieldPath, `cannot read ${path}: ${error.message}`);
  }
}

function digestBytes(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function verifyFileDigest(root, path, expectedUri, fieldPath) {
  const bytes = readRelative(root, path, fieldPath);
  const actual = `sha256:${digestBytes(bytes)}`;
  if (actual !== expectedUri) issue(fieldPath, `digest mismatch: expected ${expectedUri}, got ${actual}`);
  return actual;
}

function verifySignatureBlock(signature, digestUri, path) {
  object(signature, path);
  requireNoUnknownKeys(signature, new Set(["algorithm", "public_key_pem", "signature_base64", "payload"]), path);
  if (signature.algorithm !== "ed25519") issue(`${path}.algorithm`, "must be ed25519");
  string(signature.public_key_pem, `${path}.public_key_pem`);
  string(signature.signature_base64, `${path}.signature_base64`);
  if (signature.payload !== digestUri) issue(`${path}.payload`, "must equal the artifact digest URI");
  let publicKey;
  let signatureBytes;
  try {
    publicKey = createPublicKey(signature.public_key_pem);
    signatureBytes = Buffer.from(signature.signature_base64, "base64");
  } catch (error) {
    issue(path, `invalid public key or base64 signature: ${error.message}`);
  }
  const valid = verifySignature(null, Buffer.from(digestUri, "utf8"), publicKey, signatureBytes);
  if (!valid) issue(path, "cryptographic signature verification failed");
  return true;
}

export function validateArtifactRecord(record, plan, { root = process.cwd() } = {}) {
  object(record, "artifact");
  requireNoUnknownKeys(record, new Set(["schema", "artifact_id", "name", "kind", "target", "digest", "artifact_path", "source", "toolchain", "sbom", "provenance", "signatures"]), "artifact");
  if (record.schema !== ARTIFACT_SCHEMA) issue("artifact.schema", `must equal ${ARTIFACT_SCHEMA}`);
  string(record.artifact_id, "artifact.artifact_id");
  string(record.name, "artifact.name");
  string(record.kind, "artifact.kind");
  if (record.target !== undefined) string(record.target, "artifact.target");

  const digest = object(record.digest, "artifact.digest");
  if (digest.algorithm !== "sha256") issue("artifact.digest.algorithm", "must be sha256");
  const digestHex = sha256Hex(digest.value, "artifact.digest.value");
  const digestUri = `sha256:${digestHex}`;
  if (record.artifact_path !== undefined) verifyFileDigest(root, record.artifact_path, digestUri, "artifact.artifact_path");

  const source = object(record.source, "artifact.source");
  string(source.component, "artifact.source.component");
  const component = plan._componentMap.get(source.component);
  if (!component) issue("artifact.source.component", `unknown plan component ${source.component}`);
  string(source.repository, "artifact.source.repository");
  string(source.ref, "artifact.source.ref");
  exactSha(source.resolved_sha, "artifact.source.resolved_sha");
  for (const key of ["repository", "ref", "resolved_sha"]) {
    if (source[key] !== component[key]) issue(`artifact.source.${key}`, `does not match plan component ${source.component}`);
  }

  const toolchain = object(record.toolchain, "artifact.toolchain");
  const manifest = object(toolchain.manifest, "artifact.toolchain.manifest");
  for (const [name, version] of Object.entries(plan._toolchain.manifest)) {
    if (manifest[name] !== version) issue(`artifact.toolchain.manifest.${name}`, `must equal plan toolchain ${version}`);
  }

  const sbom = object(record.sbom, "artifact.sbom");
  if (!SBOM_FORMATS.has(string(sbom.format, "artifact.sbom.format"))) issue("artifact.sbom.format", "unsupported SBOM format");
  const sbomDigest = sha256Uri(sbom.digest, "artifact.sbom.digest");
  if (sbom.path !== undefined) verifyFileDigest(root, sbom.path, sbomDigest, "artifact.sbom.path");
  if (sbom.subject_digest !== digestUri) issue("artifact.sbom.subject_digest", "must equal artifact digest");

  const provenance = object(record.provenance, "artifact.provenance");
  if (!PROVENANCE_FORMATS.has(string(provenance.format, "artifact.provenance.format"))) issue("artifact.provenance.format", "unsupported provenance format");
  const predicate = string(provenance.predicate_type, "artifact.provenance.predicate_type");
  if (!PREDICATE_TYPES.has(predicate)) issue("artifact.provenance.predicate_type", "unsupported SLSA predicate type");
  string(provenance.builder_id, "artifact.provenance.builder_id");
  exactSha(provenance.source_sha, "artifact.provenance.source_sha");
  if (provenance.source_sha !== source.resolved_sha) issue("artifact.provenance.source_sha", "must equal artifact source resolved_sha");
  if (provenance.subject_digest !== digestUri) issue("artifact.provenance.subject_digest", "must equal artifact digest");
  if (provenance.path !== undefined) {
    const provenanceBytes = readRelative(root, provenance.path, "artifact.provenance.path");
    const actual = `sha256:${digestBytes(provenanceBytes)}`;
    if (provenance.digest !== actual) issue("artifact.provenance.digest", `digest mismatch: expected ${provenance.digest}, got ${actual}`);
  }

  const signatures = array(record.signatures, "artifact.signatures", { min: 1 });
  signatures.forEach((signature, index) => verifySignatureBlock(signature, digestUri, `artifact.signatures[${index}]`));

  return {
    artifact_id: record.artifact_id,
    digest: digestUri,
    source_sha: source.resolved_sha,
    sbom_digest: sbomDigest,
    signatures: signatures.length,
  };
}

export function verifyReleaseBundle(bundle, { root = process.cwd() } = {}) {
  object(bundle, "bundle");
  const plan = validateReleasePlan(bundle.plan);
  const artifacts = array(bundle.artifacts, "bundle.artifacts", { min: 1 });
  const ids = new Set();
  const summaries = artifacts.map((record, index) => {
    const summary = validateArtifactRecord(record, plan, { root });
    if (ids.has(summary.artifact_id)) issue(`bundle.artifacts[${index}].artifact_id`, "duplicate artifact_id");
    ids.add(summary.artifact_id);
    return summary;
  });
  return {
    release: plan.release,
    component_count: plan.components.length,
    artifact_count: summaries.length,
    artifacts: summaries,
  };
}

function loadJson(path) {
  try {
    return JSON.parse(readFileSync(resolve(path), "utf8"));
  } catch (error) {
    console.error(`Unable to read JSON ${path}: ${error.message}`);
    process.exitCode = 1;
    return null;
  }
}

function usage() {
  console.log(`Usage:\n  node scripts/release-plan.mjs --bundle <bundle.json> [--root <dir>]\n  node scripts/release-plan.mjs --plan <plan.json> --artifacts <artifacts.json> [--root <dir>]`);
}

function main(argv = process.argv.slice(2)) {
  let bundlePath = "";
  let planPath = "";
  let artifactsPath = "";
  let root = process.cwd();
  let rootProvided = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--bundle") bundlePath = argv[++index] ?? "";
    else if (arg === "--plan") planPath = argv[++index] ?? "";
    else if (arg === "--artifacts") artifactsPath = argv[++index] ?? "";
    else if (arg === "--root") {
      root = argv[++index] ?? "";
      rootProvided = true;
    }
    else if (arg === "-h" || arg === "--help") return usage();
    else throw new Error(`Unknown argument: ${arg}`);
  }

  let bundle;
  if (bundlePath) {
    bundle = loadJson(bundlePath);
  } else if (planPath && artifactsPath) {
    const plan = loadJson(planPath);
    const artifacts = loadJson(artifactsPath);
    if (plan && artifacts) bundle = { plan, artifacts: Array.isArray(artifacts) ? artifacts : artifacts.artifacts };
  } else {
    usage();
    process.exitCode = 1;
    return;
  }
  if (!bundle) return;
  try {
    const verificationRoot = rootProvided || !bundlePath ? resolve(root) : dirname(resolve(bundlePath));
    const summary = verifyReleaseBundle(bundle, { root: verificationRoot });
    console.log(JSON.stringify({ ok: true, ...summary }, null, 2));
  } catch (error) {
    if (error instanceof ReleasePlanError) {
      console.error(`ReleasePlan verification failed: ${error.message}`);
    } else {
      console.error(`ReleasePlan verification failed: ${error.message}`);
    }
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
