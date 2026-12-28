import { EXPECTED_SCHEMA_VERSION, readSchemaVersion } from "../schemaVersion.mjs";
import { SESSION_IDENTITY_VERSION } from "./versionRules.mjs";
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
    if (version >= 60) db.get("EXPLAIN SELECT role_id FROM project_session_role_history WHERE project_id=?", [""]);
    if (version >= 56) db.get("EXPLAIN SELECT definition_key,definition_json,values_json,revision,submitted_message_id FROM message_interaction_states WHERE session_id=? AND message_id=?", ["",""]);
    if (version >= 50) db.get("EXPLAIN SELECT sort_at FROM sessions WHERE deleted_at IS NULL ORDER BY sort_at DESC,id");
    if (version >= SESSION_IDENTITY_VERSION) {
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
