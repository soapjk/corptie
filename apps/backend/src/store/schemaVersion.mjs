// The storage schema version compiled into this build.
//
// Every database carries its applied version in SQLite's PRAGMA user_version.
// CorptieStore.migrate() compares the stored value with this constant:
//   - equal (or newer)  -> skip the entire migration pass; open straight away
//   - lower             -> run migrateStoreDatabase once, then record this value
//
// A fresh database reports 0 and always runs the full pass to create its schema.
//
// RULE: bump this number whenever a step is added, removed or changed inside
// migrateStoreDatabase (or any function it calls). Otherwise existing databases
// will be treated as current and will never receive the new schema.
export const EXPECTED_SCHEMA_VERSION = 17;

export function readSchemaVersion(db) {
  const row = db.get("PRAGMA user_version");
  return Number(row?.user_version ?? 0);
}

export function writeSchemaVersion(db, version = EXPECTED_SCHEMA_VERSION) {
  db.run(`PRAGMA user_version = ${Math.trunc(version)}`);
}
