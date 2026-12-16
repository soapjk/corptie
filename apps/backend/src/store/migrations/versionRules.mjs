// Both historical migration paths stop here, even after later releases.
// Only the ordered manifest advances the public target beyond this boundary.
export const LEGACY_BASE_VERSION = 45;

export function validateManifest(entries) {
  const ids = new Set();
  let version = LEGACY_BASE_VERSION;
  for (const entry of entries) {
    if (entry.version !== version + 1 || typeof entry.id !== "string" || !/^[a-z][a-z0-9-]*$/u.test(entry.id)
        || ids.has(entry.id) || !/^[a-f0-9]{64}$/u.test(entry.sha256)) {
      throw new Error(`Invalid schema migration v${entry.version} (${entry.id}), expected unique ID and version ${version + 1}`);
    }
    ids.add(entry.id);
    version = entry.version;
  }
  return version;
}
