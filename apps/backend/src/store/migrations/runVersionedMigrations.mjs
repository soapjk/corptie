import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { LEGACY_BASE_VERSION, readSchemaVersion, validateManifest, writeSchemaVersion } from "../schemaVersion.mjs";
import { migrations } from "./manifest.mjs";
import { inspectSchemaSource, schemaError, verifyHistory, verifyStartupSchema } from "./verifySchema.mjs";

// A timed-out Worker can be terminated while it imports CorptieStore. A
// top-level await here (even Promise.all([])) makes V8 resume the Store as an
// async module, which can abort the entire process on termination. Load the
// checked, synchronous implementations only when actually running migrations.
function loadStep(entry) {
  const source = readFileSync(new URL(entry.file, import.meta.url));
  if (createHash("sha256").update(source).digest("hex") !== entry.sha256) {
    throw schemaError("SCHEMA_CHECKSUM_MISMATCH", `Changed migration ${entry.file}`);
  }
  const { apply, verify } = entry.load();
  for (const fn of [apply, verify]) {
    if (fn?.constructor?.name !== "Function") throw new TypeError(`Expected synchronous apply and verify in ${entry.file}`);
  }
  return { ...entry, apply, verify };
}

let steps;
export function loadMigrationSteps() {
  return steps ??= migrations.map(loadStep);
}

function invoke(fn, db) {
  const result = fn(db);
  if (result?.then) throw new TypeError("A schema migration must be synchronous");
  if (result === false) throw new Error("Migration check failed");
}

export function runVersionedMigrations({ db, runInTransaction, migrateLegacy, onProgress }, entries = loadMigrationSteps()) {
  const target = validateManifest(entries);
  const { version: source } = inspectSchemaSource(db, target);
  verifyHistory(db, source, entries);
  if (source === target) {
    verifyStartupSchema(db, target);
    return false;
  }

  let completed = 0, total = 0, progressSeq = 0;
  function report(event) {
    onProgress?.({ ...event, total: event.total + entries.length, progressSeq: ++progressSeq,
      sourceVersion: source, targetVersion: target });
  }
  if (source < LEGACY_BASE_VERSION) {
    migrateLegacy(source, event => {
      completed = event.completed;
      total = event.total;
      report(event);
    });
    if (readSchemaVersion(db) !== LEGACY_BASE_VERSION) {
      throw schemaError("SCHEMA_VERSION_MISMATCH", `Legacy migrations must stop at v${LEGACY_BASE_VERSION}`);
    }
  }
  for (const entry of entries) {
    if (entry.version <= source) continue;
    const phase = { phase: "schema", step: entry.id, completed: completed + entry.version - LEGACY_BASE_VERSION - 1, total };
    report(phase);
    try {
      runInTransaction(() => {
        const current = readSchemaVersion(db);
        if (current !== entry.version - 1) throw new Error(`Expected v${entry.version - 1}, got v${current}`);
        verifyHistory(db, current, entries);
        if (current === LEGACY_BASE_VERSION) {
          db.run(`CREATE TABLE schema_migration_history (
            version INTEGER PRIMARY KEY, migration_id TEXT NOT NULL UNIQUE,
            sha256 TEXT NOT NULL, applied_at TEXT NOT NULL
          )`);
        }
        invoke(entry.apply, db);
        invoke(entry.verify, db);
        if (entry.version === target) verifyStartupSchema(db, target);
        db.run("INSERT INTO schema_migration_history(version,migration_id,sha256,applied_at) VALUES(?,?,?,?)",
          [entry.version, entry.id, entry.sha256, new Date().toISOString()]);
        writeSchemaVersion(db, entry.version);
        verifyHistory(db, readSchemaVersion(db), entries);
      });
    } catch (cause) {
      throw schemaError("SCHEMA_MIGRATION_FAILED", `Migration v${entry.version} (${entry.id}) failed: ${cause.message}`, cause);
    }
    report({ ...phase, completed: phase.completed + 1 });
  }
  verifyStartupSchema(db, target);
  return true;
}
