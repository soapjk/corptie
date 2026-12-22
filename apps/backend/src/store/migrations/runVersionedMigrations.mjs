import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { LEGACY_BASE_VERSION, readSchemaVersion, validateManifest, writeSchemaVersion } from "../schemaVersion.mjs";
import { migrations } from "./manifest.mjs";
import { inspectSchemaSource, schemaError, verifyHistory, verifyStartupSchema } from "./verifySchema.mjs";

const require = createRequire(import.meta.url);

// A timed-out Worker can be terminated while it imports CorptieStore. A
// top-level await here (even Promise.all([])) makes V8 resume the Store as an
// async module, which can abort the entire process on termination. Load the
// checked, synchronous implementations only when actually running migrations.
function loadStep(entry) {
  const source = readFileSync(new URL(entry.file, import.meta.url));
  if (createHash("sha256").update(source).digest("hex") !== entry.sha256) {
    throw schemaError("SCHEMA_CHECKSUM_MISMATCH", `Changed migration ${entry.file}`);
  }
  const { apply, verify, install, rebuildForeignKeys } = entry.load();
  for (const fn of [apply, verify]) {
    if (fn?.constructor?.name !== "Function") throw new TypeError(`Expected synchronous apply and verify in ${entry.file}`);
  }
  return { ...entry, apply, verify, install, rebuildForeignKeys };
}

let steps;
export function loadMigrationSteps() {
  return steps ??= migrations.map(loadStep);
}

function invoke(fn, db, progress) {
  const result = fn(db, progress);
  if (result?.then) throw new TypeError("A schema migration must be synchronous");
  if (result === false) throw new Error("Migration check failed");
}

function createHistory(db) {
  db.run(`CREATE TABLE schema_migration_history (
    version INTEGER PRIMARY KEY, migration_id TEXT NOT NULL UNIQUE,
    sha256 TEXT NOT NULL, applied_at TEXT NOT NULL
  )`);
}

function recordHistory(db, entry) {
  db.run("INSERT INTO schema_migration_history(version,migration_id,sha256,applied_at) VALUES(?,?,?,?)",
    [entry.version, entry.id, entry.sha256, new Date().toISOString()]);
}

// SQLite cannot change foreign_keys inside BEGIN. Deferring constraints would
// still run ON DELETE actions during DROP TABLE. Only the checked rebuild may
// suspend them on this writer, and the check must precede the version commit.
function transact(db, runInTransaction, entry, operation) {
  if (!entry.rebuildForeignKeys) return runInTransaction(operation);
  if (db.inTransaction) throw new Error("Schema rebuild requires an independent writer transaction");
  const enabled = db.get("PRAGMA foreign_keys").foreign_keys;
  const legacy = db.get("PRAGMA legacy_alter_table").legacy_alter_table;
  try {
    db.run("PRAGMA foreign_keys=OFF");
    if (db.get("PRAGMA foreign_keys").foreign_keys) throw new Error("Could not suspend SQLite cascades");
    return runInTransaction(operation);
  } finally {
    db.run(`PRAGMA legacy_alter_table=${legacy}`);
    db.run(`PRAGMA foreign_keys=${enabled}`);
  }
}

export function runVersionedMigrations({ db, runInTransaction, migrateLegacy, onProgress }, entries = loadMigrationSteps()) {
  const target = validateManifest(entries);
  const { version: source, populated } = inspectSchemaSource(db, target);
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
  // Empty installations start at the immutable baseline. Later manifest
  // entries, if any, still run in order. A populated v0 is a legacy upgrade.
  const baseline = !populated && entries.find(step => step.version === 49 && step.install);
  if (baseline) {
    const phase = { phase: "schema", step: "install-session-schema", completed: 0, total: 0 };
    report(phase);
    try {
      const { baseTables, baseObjects } = require("./freshSchema49.mjs");
      runInTransaction(() => {
        if (inspectSchemaSource(db, target).populated) throw new Error("Database changed before installation");
        db.run(baseTables);
        invoke(baseline.install, db);
        db.run(baseObjects);
        createHistory(db);
        for (const entry of entries) if (entry.version <= baseline.version) recordHistory(db, entry);
        invoke(baseline.verify, db);
        verifyStartupSchema(db, baseline.version);
        writeSchemaVersion(db, baseline.version);
        verifyHistory(db, readSchemaVersion(db), entries);
      });
    } catch (cause) {
      throw schemaError("SCHEMA_MIGRATION_FAILED", `Installation v${baseline.version} failed: ${cause.message}`, cause);
    }
    report({ ...phase, completed: baseline.version - LEGACY_BASE_VERSION });
  } else if (source < LEGACY_BASE_VERSION) {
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
    if (entry.version <= (baseline?.version ?? source)) continue;
    const phase = { phase: "schema", step: entry.id, completed: completed + entry.version - LEGACY_BASE_VERSION - 1, total };
    report(phase);
    try {
      transact(db, runInTransaction, entry, () => {
        const current = readSchemaVersion(db);
        if (current !== entry.version - 1) throw new Error(`Expected v${entry.version - 1}, got v${current}`);
        verifyHistory(db, current, entries);
        if (current === LEGACY_BASE_VERSION) createHistory(db);
        invoke(entry.apply, db, table => report({ ...phase, table }));
        invoke(entry.verify, db);
        if (entry.version === target) verifyStartupSchema(db, target);
        recordHistory(db, entry);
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
