// Offline only. Preview before starting a build that resumes old erase jobs:
//   node scripts/purgeDeletedTaskHistory.mjs DATA_ROOT
// Review the listed tasks, sessions and files. Only an explicit second
// invocation with --apply REVIEWED_HASH can remove them. Never remove WAL
// files by hand. Let the owning backend finish a clean shutdown.
// Never infer deletion from a failed run: the task must already be retired
// and its checklist owner must be recorded as erased by the old release.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { eraseSessionRowsPage } from "../src/store/sessionErasure.mjs";
import { deleteOwnedWriteReceipts } from "../src/store/storeWriteReceipts.mjs";

const hash = value => createHash("sha256").update(value).digest("hex");
const taskDirectory = id => id.trim().replace(/[^a-zA-Z0-9._-]+/g, "_");
const retired = `SELECT p.task_id, p.owner_session_id, p.plan_id, t.deletion_status
  FROM execution_checklist_plans p JOIN execution_checklist_runtime r USING(plan_id)
  JOIN erased_session_ids e ON e.id=p.owner_session_id JOIN tasks t ON t.id=p.task_id
  WHERE t.deletion_status IN ('deleted','delete_failed')
    AND r.enabled=1 AND r.state NOT IN ('completed','cancelled') ORDER BY p.plan_id`;

export function inspectHistory(db, root) {
  const plans = db.prepare(retired).all();
  const tasks = [...new Set(plans.map(p => p.task_id))].sort();
  const owners = new Set(plans.map(p => p.owner_session_id));
  const sessions = new Map();
  const files = new Set();
  function add(logical, legacy) {
    if (!logical || !legacy || sessions.has(logical) && sessions.get(logical) !== legacy)
      throw new Error("Ambiguous session identity");
    sessions.set(logical, legacy);
  }
  const ledger = join(root, "state/session-erasures");
  if (existsSync(ledger)) for (const name of readdirSync(ledger).sort()) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    const ref = JSON.parse(readFileSync(join(ledger, name), "utf8"));
    if (!owners.has(ref.logicalSessionId)) continue;
    if (hash(ref.sessionId) + ".json" !== name) throw new Error("Invalid legacy receipt");
    add(ref.logicalSessionId, ref.sessionId);
    files.add(join(ledger, name));
  }
  const members = db.prepare(`SELECT s.id,s.deleted_at,s.archived,s.status,l.logical_session_id
    FROM sessions s LEFT JOIN logical_sessions l ON l.legacy_session_id=s.id
    WHERE s.task_id=? ORDER BY s.id`);
  const raw = db.prepare(`SELECT turn_execution_id FROM session_erasure_observations WHERE session_id=?
    UNION SELECT turn_execution_id FROM observation_turn_executions WHERE logical_session_id=?`);
  // Match ChatResourceService's path encoding, including imported and child
  // task IDs with several colon-delimited parts. Refuse shared directories.
  const directories = new Map();
  for (const task of tasks) {
    for (const row of members.all(task)) {
      if (!row.deleted_at && !(row.archived && row.status === "complete"))
        throw new Error("Task still has a live session: " + task);
      add(row.logical_session_id ?? row.id, row.id);
    }
    if (!/^task:[a-zA-Z0-9._-]+(?::[a-zA-Z0-9._-]+)*$/.test(task)) throw new Error("Unsupported task ID");
    const name = taskDirectory(task);
    directories.set(name.toLowerCase(), task);
    files.add(join(root, "chat-resources/tasks", name));
  }
  for (const {id} of db.prepare("SELECT id FROM tasks").iterate()) {
    const owner = directories.get(taskDirectory(id).toLowerCase());
    if (owner && owner !== id) throw new Error("Ambiguous task resource directory: " + owner);
  }
  for (const id of owners) if (!sessions.has(id)) throw new Error("Missing legacy session mapping: " + id);
  for (const [logical, legacy] of sessions) {
    const linked = db.prepare("SELECT task_id FROM sessions WHERE id=?").get(legacy);
    if (linked && !tasks.includes(linked.task_id)) throw new Error("Session belongs to another task");
    for (const row of raw.all(legacy, logical))
      files.add(join(root, "observability/production/raw", hash(row.turn_execution_id) + ".ndjson"));
  }
  const targets = [...files].filter(file => existsSync(file)).sort();
  for (const file of targets) {
    if (realpathSync(dirname(file)) !== dirname(file) || lstatSync(file).isSymbolicLink())
      throw new Error("Refusing linked cleanup path: " + file);
  }
  const scope = { root, tasks, plans, sessions: [...sessions], targets };
  return { ...scope, confirmation: hash(JSON.stringify(scope)) };
}

// A handful of audit tables are immutable during ordinary use. Restore the
// exact trigger definitions in the same transaction before checking all FKs.
const guards = [
  "task_creation_origins_immutable_delete", "task_creation_origins_immutable_update",
  "task_completion_audit_immutable_delete", "task_cancellation_audit_immutable_delete",
  "task_status_repair_audit_immutable_delete", "task_parent_update_guard",
  "task_integration_snapshots_immutable_delete", "task_integration_acceptances_immutable_delete",
  "task_snapshots_immutable_delete", "session_collaboration_channel_authorizations_immutable_delete"
];

function purgeRows(db, scope) {
  const all = (sql, args = []) => db.prepare(sql).all(...args);
  const run = (sql, args = []) => db.prepare(sql).run(...args);
  const saved = all("SELECT name,sql FROM sqlite_schema WHERE type='trigger' AND name IN (SELECT value FROM json_each(?))",
    [JSON.stringify(guards)]);
  for (const {name} of saved) db.exec("DROP TRIGGER " + name);
  db.exec("CREATE TEMP TABLE retired_tasks(id TEXT PRIMARY KEY); CREATE TEMP TABLE retired_sessions(id TEXT PRIMARY KEY)");
  for (const task of scope.tasks) run("INSERT INTO retired_tasks VALUES(?)", [task]);
  for (const id of new Set(scope.sessions.flat())) run("INSERT INTO retired_sessions VALUES(?)", [id]);
  const tasks = "IN (SELECT id FROM retired_tasks)", sessions = "IN (SELECT id FROM retired_sessions)";
  const remove = (table, predicate) => db.exec("DELETE FROM " + table + " WHERE " + predicate);
  db.exec(`
    UPDATE tasks SET parent_task_id=NULL WHERE parent_task_id ${tasks} OR id ${tasks};
    UPDATE tasks SET source_task_id=NULL WHERE source_task_id ${tasks};
    UPDATE tasks SET created_by_session_id=NULL WHERE created_by_session_id ${sessions};
    UPDATE task_creation_origins SET creation_context_task_id=NULL,creation_context_message_id=NULL
      WHERE creation_context_task_id ${tasks};
    UPDATE task_creation_origins SET creator_session_id=NULL,origin_type='legacy_unattributed'
      WHERE creator_session_id ${sessions};
    UPDATE artifacts SET bound_task_id=NULL WHERE bound_task_id ${tasks};
    UPDATE logical_sessions SET historical_parent_task_id=NULL WHERE historical_parent_task_id ${tasks};
    DELETE FROM artifact_consumer_pins WHERE kind='delivery' AND source_id ${tasks};
    DELETE FROM child_reclamation_receipts WHERE task_id ${tasks} OR parent_task_id ${tasks};
    DELETE FROM verification_budget_charges WHERE executor_session_id ${sessions} OR executor_task_id ${tasks};
    DELETE FROM coordination_progress_assignments WHERE task_id ${tasks};
    DELETE FROM coordination_progress_batches WHERE parent_task_id ${tasks} OR source_session_id ${sessions};
    DELETE FROM coordination_shadow_reports WHERE main_session_id ${sessions} OR shadow_session_id ${sessions};
    DELETE FROM coordination_shadow_sessions WHERE main_session_id ${sessions} OR parent_task_id ${tasks};
    DELETE FROM task_coordination_dispatches WHERE parent_task_id ${tasks} OR target_task_id ${tasks};
    DELETE FROM session_collaboration_channel_authorizations WHERE requesting_session_id ${sessions}
      OR request_id IN (SELECT request_id FROM session_collaboration_channel_requests WHERE requested_recipient_session_id ${sessions});
    DELETE FROM session_collaboration_channel_requests WHERE requesting_session_id ${sessions} OR requested_recipient_session_id ${sessions};
    DELETE FROM session_collaboration_deliveries WHERE recipient_session_id ${sessions}
      OR message_id IN (SELECT message_id FROM session_collaboration_messages WHERE sender_session_id ${sessions});
    DELETE FROM session_collaboration_messages WHERE sender_session_id ${sessions} OR recipient_session_id ${sessions};
    DELETE FROM session_collaboration_channels WHERE session_a_id ${sessions} OR session_b_id ${sessions};
    DELETE FROM provider_event_inbox WHERE session_id ${sessions} OR logical_session_id ${sessions}
      OR binding_id IN (SELECT binding_id FROM provider_thread_bindings WHERE logical_session_id ${sessions});
    DELETE FROM observation_correlation_index WHERE logical_session_id ${sessions};
    DELETE FROM observation_turn_summaries WHERE logical_session_id ${sessions} OR task_id ${tasks};
    DELETE FROM session_erasure_observations WHERE session_id ${sessions};
    DELETE FROM artifact_storage_directories WHERE entity_kind='task' AND entity_id ${tasks};
    DELETE FROM artifact_read_receipts WHERE reference_id IN
      (SELECT reference_id FROM artifact_references WHERE task_id ${tasks});
    INSERT OR IGNORE INTO erased_session_ids SELECT id FROM retired_sessions;
  `);
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='session_cleanup_items'").get()) {
    remove("session_cleanup_items", "task_id " + tasks);
  }
  for (const table of ["task_start_sessions", "task_delivery_worktrees", "task_deletion_operations",
    "task_completion_authorizations", "task_completion_intents", "task_completion_operations",
    "task_cancellation_operations", "task_integration_acceptances", "task_integration_snapshots",
    "task_snapshots", "task_status_repair_audit", "task_creation_origins", "task_summary_jobs",
    "task_summary_versions", "execution_checklists", "execution_checklist_plans", "project_code_receipts",
    "artifact_worker_publish_operations", "verification_budgets", "task_title_migration_audit"])
    remove(table, "task_id " + tasks);
  let changes = 0;
  const store = { selectOne: (sql, args) => db.prepare(sql).get(...args),
    db: { run(sql, args) { changes = run(sql, args).changes; }, getRowsModified: () => changes } };
  for (const [logicalSessionId, sessionId] of scope.sessions) {
    const job = { logicalSessionId, sessionId };
    while (!eraseSessionRowsPage(store, job)) { /* reuse normal session cleanup */ }
  }
  db.exec(`
    DELETE FROM artifact_references WHERE task_id ${tasks};
    DELETE FROM session_erasure_jobs WHERE session_id ${sessions};
    DELETE FROM erased_session_ids WHERE id ${sessions};
    DELETE FROM tasks WHERE id ${tasks};
    UPDATE session_sync_summary_changes SET session_id='' WHERE session_id ${sessions};
    UPDATE state_change_log SET entity_type='protocol', entity_id='' WHERE entity_id ${sessions} OR entity_id ${tasks};
  `);
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='store_write_receipt_owners'").get()) {
    deleteOwnedWriteReceipts(db, [...scope.tasks, ...scope.sessions.flat()]);
  }
  for (const {sql} of saved) db.exec(sql);
  if (db.prepare("PRAGMA foreign_key_check").get()) throw new Error("Foreign key check failed");
  db.exec("DROP TABLE retired_tasks; DROP TABLE retired_sessions");
}

export function purgeHistory(db, root, confirmation) {
  db.exec("PRAGMA foreign_keys=ON; PRAGMA temp_store=MEMORY; PRAGMA secure_delete=ON; BEGIN EXCLUSIVE");
  let scope;
  try {
    scope = inspectHistory(db, root);
    if (!scope.tasks.length || confirmation !== scope.confirmation) throw new Error("Scope changed or missing confirmation");
    purgeRows(db, scope);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  const failed = [];
  for (const file of scope.targets) {
    try { rmSync(file, {recursive:true, force:true}); }
    catch (error) { failed.push({file,code:error.code}); }
  }
  if (failed.length) throw new Error("Database committed; files still requiring cleanup: " + JSON.stringify(failed));
  return { tasks: scope.tasks.length, sessions: scope.sessions.length, files: scope.targets.length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [path, mode, confirmation, ...extra] = process.argv.slice(2);
  if (!path || extra.length || mode != null && (mode !== "--apply" || !confirmation))
    throw new Error("Usage: node scripts/purgeDeletedTaskHistory.mjs DATA_ROOT [--apply REVIEWED_HASH]");
  const root = realpathSync(resolve(path));
  const database = join(root, "database/corptie.sqlite");
  if (realpathSync(database) !== database) throw new Error("Linked database");
  if (existsSync(database + "-wal") || existsSync(database + "-journal"))
    throw new Error("Close Corptie and its backend cleanly first. Do not remove SQLite journals manually.");
  // A plain read-only connection can itself leave a WAL and SHM pair behind.
  // Only use immutable reads for an offline preview with no pending journal.
  const db = new DatabaseSync(mode ? database : pathToFileURL(database).href + "?immutable=1", { readOnly: !mode });
  try {
    // Keep the offline WAL check above. Also refuse a concurrent writer
    // appearing between the check and the first transaction.
    if (mode) db.exec("PRAGMA locking_mode=EXCLUSIVE");
    const result = mode ? purgeHistory(db, root, confirmation) : inspectHistory(db, root);
    console.log(JSON.stringify(result, null, 2));
  } finally { db.close(); }
}
