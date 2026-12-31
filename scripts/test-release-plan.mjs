#!/usr/bin/env node
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ReleasePlanError, validateReleasePlan, validateArtifactRecord, verifyReleaseBundle } from "./release-plan.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures", "release-plan");
const bundle = JSON.parse(readFileSync(join(root, "valid-bundle.json"), "utf8"));
const fixtureRoot = root;

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function expectFailure(name, callback, expectedText) {
  assert.throws(callback, (error) => {
    assert.ok(error instanceof ReleasePlanError, `${name}: expected ReleasePlanError, got ${error}`);
    if (expectedText) assert.match(error.message, expectedText, name);
    return true;
  }, name);
}

const summary = verifyReleaseBundle(bundle, { root: fixtureRoot });
assert.equal(summary.release.tag, "v0.4.0");
assert.equal(summary.component_count, 2);
assert.equal(summary.artifact_count, 1);
assert.equal(summary.artifacts[0].signatures, 1);

const plan = validateReleasePlan(bundle.plan);
assert.equal(plan._componentMap.get("desktop").resolved_sha, "1111111111111111111111111111111111111111");

const badSignature = clone(bundle);
badSignature.artifacts[0].signatures[0].signature_base64 = badSignature.artifacts[0].signatures[0].signature_base64.replace(/^./u, "A");
expectFailure("tampered cryptographic signature", () => verifyReleaseBundle(badSignature, { root: fixtureRoot }), /cryptographic signature verification failed/iu);

const badArtifact = clone(bundle);
badArtifact.artifacts[0].digest.value = "0000000000000000000000000000000000000000000000000000000000000000";
expectFailure("tampered artifact digest", () => verifyReleaseBundle(badArtifact, { root: fixtureRoot }), /digest mismatch/iu);

const badSource = clone(bundle);
badSource.artifacts[0].source.resolved_sha = "2222222222222222222222222222222222222222";
expectFailure("source SHA drift", () => verifyReleaseBundle(badSource, { root: fixtureRoot }), /does not match plan component/iu);

const badToolchain = clone(bundle);
badToolchain.artifacts[0].toolchain.manifest.node = "26.13.2";
expectFailure("toolchain drift", () => verifyReleaseBundle(badToolchain, { root: fixtureRoot }), /must equal plan toolchain/iu);

const badSbomSubject = clone(bundle);
badSbomSubject.artifacts[0].sbom.subject_digest = "sha256:3333333333333333333333333333333333333333333333333333333333333333";
expectFailure("SBOM subject mismatch", () => verifyReleaseBundle(badSbomSubject, { root: fixtureRoot }), /SBOM subject|subject_digest/iu);

const badProvenance = clone(bundle);
badProvenance.artifacts[0].provenance.source_sha = "4444444444444444444444444444444444444444";
expectFailure("provenance source mismatch", () => verifyReleaseBundle(badProvenance, { root: fixtureRoot }), /provenance.source_sha|must equal artifact source/iu);

const badPlan = clone(bundle);
badPlan.plan.toolchain.manifest.pnpm = "latest";
expectFailure("floating toolchain version", () => verifyReleaseBundle(badPlan, { root: fixtureRoot }), /exact version|floating/iu);

const missingArtifact = clone(bundle);
missingArtifact.artifacts = [];
expectFailure("empty artifact set", () => verifyReleaseBundle(missingArtifact, { root: fixtureRoot }), /at least 1/iu);

const duplicateArtifact = clone(bundle);
duplicateArtifact.artifacts.push(clone(duplicateArtifact.artifacts[0]));
expectFailure("duplicate artifact id", () => verifyReleaseBundle(duplicateArtifact, { root: fixtureRoot }), /duplicate artifact_id/iu);

console.log(`ReleasePlan fixtures passed (${summary.artifact_count} artifact, Ed25519 signature, SBOM and SLSA provenance checks).`);
