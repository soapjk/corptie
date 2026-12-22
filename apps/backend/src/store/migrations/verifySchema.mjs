import { EXPECTED_SCHEMA_VERSION, LEGACY_BASE_VERSION, readSchemaVersion } from "../schemaVersion.mjs";
import { startupAllocationSql } from "../startupAllocationSql.mjs";

export function schemaError(code, message, cause) {
  return Object.assign(new Error(message, { cause }), { code });
}

export function inspectSchemaSource(db, target = EXPECTED_SCHEMA_VERSION) {
  const version = readSchemaVersion(db);
  if (version > target) {
    throw schemaError("SCHEMA_TOO_NEW", `Database v${version} requires a newer backend (supported v${target})`);
  }
  const populated = version !== 0 || Boolean(db.get("SELECT 1 FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' LIMIT 1"));
  if (!populated) return { version, populated };
  if (version < 0 || !db.get("SELECT 1 FROM pragma_table_info('sessions') WHERE name='id'")
      || !db.get("SELECT 1 FROM pragma_table_info('agents') WHERE name='agent_id'")) {
    throw schemaError("SCHEMA_UNKNOWN", `Unrecognized Corptie database v${version}`);
  }
  return { version, populated };
}

// Keep normal startup independent of the size of the user's tables.
export function verifyStartupSchema(db, version) {
  const tier = db.get(`SELECT type, [notnull], hidden FROM pragma_table_xinfo('project_session_startup_operations')
    WHERE name='requested_service_tier'`);
  if (tier?.type.toUpperCase() !== "TEXT" || tier.notnull || tier.hidden) {
    throw schemaError("SCHEMA_INVALID",
      `Database v${version} requires nullable TEXT project_session_startup_operations.requested_service_tier`);
  }
  // The v45 invariant must hold before recording v45, even if a later build
  // adds fields that the current INSERT cannot reference until the last step.
  if (version < EXPECTED_SCHEMA_VERSION) return;
  try {
    if (version >= 49) {
      if (db.get(`SELECT 1 FROM sqlite_schema WHERE name IN ('tasks','task_presentation','task_start_sessions',
          'task_start_title_inputs','legacy_session_resolution','scheduled_session_tasks') LIMIT 1`))
        throw new Error("Obsolete owner schema");
      db.get(`EXPLAIN SELECT l.legacy_session_id,l.role_id,l.ownership_revision,l.parent_logical_session_id,
          l.source_worker_session_id,o.operation_id,a.automation_id
        FROM logical_sessions l,agent_operations o,session_automations a WHERE 0`);
    }
    db.get("EXPLAIN " + startupAllocationSql);
  } catch (cause) {
    throw schemaError("SCHEMA_INVALID", `Database v${version} cannot compile the startup allocation: ${cause.message}`, cause);
  }
}

export function verifyHistory(db, version, entries) {
  const count = Math.max(0, version - LEGACY_BASE_VERSION);
  const exists = db.get("SELECT 1 FROM sqlite_schema WHERE name='schema_migration_history' AND type='table'");
  if (!count && !exists) return;
  const rows = exists ? db.all("SELECT version, migration_id, sha256 FROM schema_migration_history ORDER BY version") : [];
  if (rows.length !== count) {
    throw schemaError("SCHEMA_HISTORY_MISMATCH", `Database v${version} expected ${count} migration records, got ${rows.length}`);
  }
  for (const [i, row] of rows.entries()) {
    const entry = entries[i];
    if (!entry || row.version !== entry.version || row.migration_id !== entry.id || row.sha256 !== entry.sha256) {
      throw schemaError("SCHEMA_HISTORY_MISMATCH", `Migration identity or checksum mismatch at v${row.version} (${row.migration_id})`);
    }
  }
}
