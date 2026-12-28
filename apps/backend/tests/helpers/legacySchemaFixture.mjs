import { DatabaseSync } from "node:sqlite";
import { baselineSql } from "../../../../scripts/database-upgrades/baselines.mjs";

// Some tests first create domain data via the current public API, then remove
// individual indexes or columns to exercise pre-v45 repairs. Restore just the
// affected definitions from the released snapshot, keeping those edits intact.
let definitions;
function legacyDefinitions() {
  if (definitions) return definitions;
  const seed = new DatabaseSync(":memory:");
  try {
    seed.exec(baselineSql());
    const objects = seed.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE sql IS NOT NULL").all();
    const tables = objects.filter(o => o.type === "table" && /task/i.test(o.sql));
    const names = new Set(tables.map(o => o.name));
    const dependencies = objects.filter(o => o.type !== "table" &&
      (names.has(o.tbl_name) || o.name === "task_presentation" || o.name === "artifact_pin_released"
        || o.name === "state_sync_turn_insert" || o.name === "state_sync_turn_status"
        || (o.tbl_name === "session_items" && /task_id/.test(o.sql))));
    definitions = { tables, dependencies, bindings: objects.filter(o => o.tbl_name === "project_contributors") };
    return definitions;
  } finally { seed.close(); }
}

const current = {
  tasks: null, task_start_sessions: null, task_start_title_inputs: null, legacy_session_resolution: null,
  scheduled_session_tasks: "session_automations", child_task_delivery_operations: "child_session_delivery_operations",
  project_task_association_audit: "project_session_association_audit",
  quarantined_task_memories: "quarantined_session_memories"
};
const source = name => Object.hasOwn(current,name) ? current[name] : name.replace(/^task_/,"session_");
const owner = { id:"logical_session_id", current_session_id:"legacy_session_id",
  parent_task_id:"parent_logical_session_id", main_agent_id:"role_id",
  resource_version:"ownership_revision", source_task_id:"source_worker_session_id" };
const oldValue = {
  "logical_sessions.priority":"'medium'",
  "logical_sessions.resource_id":"NULL",
  "logical_sessions.historical_task_id":"(SELECT id FROM tasks WHERE id=r.logical_session_id)",
  "logical_sessions.historical_parent_task_id":"NULL",
  "sessions.task_id":"(SELECT id FROM tasks WHERE current_session_id=r.id)",
  "artifacts.bound_task_id":"NULL", "artifact_references.task_id":"NULL", "session_fork_operations.target_task_id":"NULL",
  "task_title_migration_audit.former_task_title":"r.former_worker_title",
  "execution_checklists.body_json":"(SELECT body_json FROM rewind_execution_checklist_plans WHERE plan_id=r.current_plan_id)",
  "memories.owner_type":"CASE WHEN r.owner_type='workerSession' THEN 'task' ELSE r.owner_type END",
  "agent_operations.task_id":"r.operation_id", "agent_operation_claims.task_id":"r.operation_id",
  "pending_user_messages.task_id":"r.operation_id",
  "scheduled_session_tasks.task_id":"r.automation_id", "scheduled_session_runs.task_id":"r.automation_id",
  "scheduled_session_events.task_id":"r.automation_id", "scheduled_session_runs.agent_task_id":"r.agent_operation_id"
};

export function prepareLegacySchemaFixture(db) {
  const raw = db.database ?? db;
  const { tables, dependencies, bindings } = legacyDefinitions();
  const columns = table => raw.prepare("SELECT name FROM pragma_table_info(?)").all(table).map(c => c.name);
  const startup = columns("project_session_startup_operations");
  const prior = new Map(raw.prepare("SELECT name,sql FROM sqlite_schema WHERE type IN ('trigger','index')").all()
    .map(o => [o.name,o.sql]));
  const fk = raw.prepare("PRAGMA foreign_keys").get().foreign_keys;
  const legacy = raw.prepare("PRAGMA legacy_alter_table").get().legacy_alter_table;
  if (raw.isTransaction && fk) throw new Error("Cannot prepare a legacy fixture inside an FK-enabled transaction");
  raw.exec("PRAGMA foreign_keys=OFF; PRAGMA legacy_alter_table=ON; SAVEPOINT legacy_fixture");
  try {
    for (const { sql } of bindings) raw.exec(sql);
    if (prior.get("idx_worktree_integration_jobs_active")?.includes("auto_follow_source_id")) {
      raw.exec(`DROP INDEX idx_worktree_integration_jobs_active;
        CREATE UNIQUE INDEX idx_worktree_integration_jobs_active ON worktree_integration_jobs(repository_id)
          WHERE status NOT IN ('completed','canceled')`);
    }
    if (columns("worktree_integration_jobs").includes("auto_follow_source_id"))
      raw.exec("ALTER TABLE worktree_integration_jobs DROP COLUMN auto_follow_source_id");
    raw.exec(`ALTER TABLE projects DROP COLUMN auto_cleanup_sessions;
      ALTER TABLE projects DROP COLUMN auto_advance_sessions;
      ALTER TABLE projects DROP COLUMN automation_revision;
      DROP TABLE IF EXISTS project_session_role_history;
      DROP TABLE IF EXISTS message_interaction_states;
      DROP TABLE IF EXISTS turn_token_usage;
      DELETE FROM data_migrations WHERE migration_id='turn-token-usage';
      DROP INDEX IF EXISTS coordination_pending_refresh_input;
      DROP TRIGGER IF EXISTS session_sort_formal;
      DROP TRIGGER IF EXISTS state_sync_user_message;
      DROP TRIGGER IF EXISTS state_sync_turn_insert;
      DROP TRIGGER IF EXISTS state_sync_turn_status;
      DROP TABLE session_cleanup_items;
      DROP TABLE store_write_receipt_owners;
      DROP TRIGGER IF EXISTS artifact_pin_released;
      DROP TRIGGER IF EXISTS queue_add; DROP TRIGGER IF EXISTS queue_release;
      DROP TRIGGER IF EXISTS queue_remove; DROP TRIGGER IF EXISTS queue_restore`);
    for (const {name} of tables) {
      if (source(name)) raw.exec(`ALTER TABLE ${source(name)} RENAME TO rewind_${source(name)}`);
    }
    // Both legacy tasks and logical_sessions read this v45 default, removed in v51.
    raw.exec("ALTER TABLE rewind_logical_sessions ADD COLUMN priority TEXT NOT NULL DEFAULT 'medium'");
    for (const {sql} of tables) raw.exec(sql);
    if (!startup.includes("requested_service_tier"))
      raw.exec("ALTER TABLE project_session_startup_operations DROP COLUMN requested_service_tier");
    if (startup.includes("expected_task_version"))
      raw.exec("ALTER TABLE project_session_startup_operations ADD COLUMN expected_task_version INTEGER NOT NULL");
    // v51 removed priority. Reconstruct its original default only in the pre-v45 fixture.
    const fields = columns("tasks").map(key => key === "priority" ? "'medium'" : "r." + (owner[key] ?? key));
    raw.exec(`INSERT INTO tasks SELECT ${fields.join(",")} FROM rewind_logical_sessions r
      WHERE session_kind='worker' AND project_id IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM rewind_coordination_shadow_sessions WHERE shadow_session_id=r.logical_session_id)
      AND NOT EXISTS(SELECT 1 FROM rewind_coordination_requests WHERE shadow_session_id=r.logical_session_id)`);
    for (const {name} of tables) {
      if (!source(name)) continue;
      const values = columns(name).map(key => oldValue[name + "." + key] ?? "r." + key.replace(/task_id$/,"worker_session_id"));
      raw.exec(`INSERT INTO ${name} SELECT ${values.join(",")} FROM rewind_${source(name)} r`);
    }
    for (const {name} of tables) {
      if (source(name)) raw.exec(`DROP TABLE rewind_${source(name)}`);
    }
    for (const {name,tbl_name,sql} of dependencies) {
      if (!prior.has(name) && (tbl_name === "session_items" || name.startsWith("session_sync_"))) continue;
      raw.exec(name === "project_session_startup_binding_ready_guard" ? prior.get(name) ?? sql : sql);
    }
    if (prior.has("idx_agent_operations_one_running")) raw.exec(prior.get("idx_agent_operations_one_running"));
    raw.exec("PRAGMA user_version=45; RELEASE legacy_fixture");
  } catch (error) {
    raw.exec("ROLLBACK TO legacy_fixture; RELEASE legacy_fixture");
    throw error;
  } finally {
    raw.exec(`PRAGMA legacy_alter_table=${legacy}; PRAGMA foreign_keys=${fk}`);
  }
}
