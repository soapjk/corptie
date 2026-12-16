import { migrations } from "./migrations/manifest.mjs";
import { validateManifest } from "./migrations/versionRules.mjs";
export { LEGACY_BASE_VERSION, validateManifest } from "./migrations/versionRules.mjs";

export const EXPECTED_SCHEMA_VERSION = validateManifest(migrations);

export function readSchemaVersion(db) {
  return Number(db.get("PRAGMA user_version").user_version);
}

export function writeSchemaVersion(db, version) {
  if (!Number.isSafeInteger(version) || version < 1 || version > 0x7fffffff) throw new RangeError("Invalid schema version");
  db.run(`PRAGMA user_version = ${version}`);
}
