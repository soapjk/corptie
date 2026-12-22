import { createRequire } from "node:module";
import { resolve } from "node:path";
import { EXPECTED_SCHEMA_VERSION } from "../store/schemaVersion.mjs";

const backend = createRequire(import.meta.url)("../../package.json");
const semver = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/u;
const commitPattern = /^[a-f0-9]{40}$/u;
const buildPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/u;

export function isRelease(value) {
  return Boolean(value && typeof value.version === "string" && semver.test(value.version)
    && typeof value.commit === "string" && commitPattern.test(value.commit)
    && typeof value.buildId === "string" && buildPattern.test(value.buildId)
    && ["production", "development"].includes(value.channel)
    && Number.isSafeInteger(value.schemaVersion) && value.schemaVersion > 0);
}

// Use the same immutable identity on both sides of an installation. Never use
// a worktree's HEAD, the clock or a machine-local build counter as an ordering.
export function backendBuildInfo(metadata, platform = process.platform, arch = process.arch) {
  const release = isRelease(metadata) && metadata.schemaVersion === EXPECTED_SCHEMA_VERSION;
  return Object.freeze({
    version: release ? metadata.version : backend.version,
    buildId: release ? metadata.buildId : null,
    commit: release ? metadata.commit : null,
    channel: release ? metadata.channel : null,
    schemaVersion: EXPECTED_SCHEMA_VERSION, platform, arch
  });
}

export const currentBuild = backendBuildInfo(backend.corptieRelease);
export function backendReleaseSource(updates, backendDir = resolve(import.meta.dirname, "../..")) {
  if (!updates) return null;
  // The packaged application owns the location. Neither the client nor the
  // remote device supplies a filesystem path.
  return Object.freeze(updates.bundled === true
    ? { directory: resolve(backendDir, "releases"), publicKey: updates.publicKey }
    : { baseURL: updates.baseURL, publicKey: updates.publicKey });
}

export const releaseSource = backendReleaseSource(backend.corptieBackendUpdates);

export function compareBackendRelease(current, target, supersedes = []) {
  if (!isRelease(current)) return "requires_adoption";
  if (!isRelease(target)) return "release_unavailable";
  if (current.channel !== target.channel) return "channel_mismatch";
  if (current.schemaVersion > target.schemaVersion) return "newer";
  if (current.buildId === target.buildId) {
    return current.commit === target.commit && current.version === target.version
      && current.schemaVersion === target.schemaVersion ? "current" : "release_conflict";
  }
  const installed = current.version.split(".").map(Number);
  const next = target.version.split(".").map(Number);
  for (let i = 0; i < next.length; i++) {
    if (next[i] !== installed[i]) return next[i] > installed[i] ? "available" : "newer";
  }
  // Same public version: only an explicit, signed predecessor is eligible.
  return supersedes.includes(current.buildId) ? "available" : "release_conflict";
}
