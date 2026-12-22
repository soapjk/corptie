// Offline only. Preview before starting a build that resumes old erase jobs:
//   node scripts/purgeDeletedTaskHistory.mjs DATA_ROOT
// Review the listed workers, projections and files. Only an explicit second
// invocation with --apply REVIEWED_HASH can remove them. Never remove WAL
// files by hand. Let the owning backend finish a clean shutdown.
// Never infer deletion from a failed run: the worker must already be retired
// and its checklist owner must be recorded as erased by the old release.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { workerSessionSQL } from "../src/store/storedSessionProjection.mjs";
import { eraseSessionRowsPage } from "../src/store/sessionErasure.mjs";
import { deleteOwnedWriteReceipts } from "../src/store/storeWriteReceipts.mjs";

const hash = value => createHash("sha256").update(value).digest("hex");
const workerDirectory = id => id.trim().replace(/[^a-zA-Z0-9._-]+/g, "_");
const retired = `SELECT p.worker_session_id, p.owner_session_id, p.plan_id, l.deletion_status,
    l.legacy_session_id, l.project_id, l.ownership_revision
  FROM execution_checklist_plans p JOIN execution_checklist_runtime r USING(plan_id)
  JOIN erased_session_ids e ON e.id=p.owner_session_id
  JOIN logical_sessions l ON l.logical_session_id=p.worker_session_id
  WHERE ${workerSessionSQL("l")} AND l.deletion_status IN ('deleted','delete_failed')
    AND r.enabled=1 AND r.state NOT IN ('completed','cancelled') ORDER BY p.plan_id`;

export function inspectHistory(db, root) {
  const plans = db.prepare(retired).all();
  const workers = new Map();
  const sessions = new Map();
  const files = new Set();
  function add(logical, legacy) {
    if (!logical || !legacy || sessions.has(logical) && sessions.get(logical) !== legacy)
      throw new Error("Ambiguous session identity");
    sessions.set(logical, legacy);
  }
  for (const plan of plans) {
    const id = plan.worker_session_id;
    if (plan.owner_session_id !== id || !/^(session|logical):[a-zA-Z0-9._:-]+$/.test(id))
      throw new Error("Invalid checklist owner");
    workers.set(id, plan);
    if (plan.legacy_session_id) add(id, plan.legacy_session_id);
  }
  const workerSessions = [...workers.keys()].sort();
  const ledger = join(root, "state/session-erasures");
  if (existsSync(ledger)) for (const name of readdirSync(ledger).sort()) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    const ref = JSON.parse(readFileSync(join(ledger, name), "utf8"));
    if (!workers.has(ref.logicalSessionId)) continue;
    if (hash(ref.sessionId) + ".json" !== name) throw new Error("Invalid legacy receipt");
    add(ref.logicalSessionId, ref.sessionId);
    files.add(join(ledger, name));
  }
  const projection = db.prepare("SELECT deleted_at,archived,status,project_id,session_kind FROM sessions WHERE id=?");
  const rebound = db.prepare(`SELECT 1 FROM logical_sessions WHERE logical_session_id<>?
    AND (legacy_session_id IN (?,?) OR logical_session_id=?) LIMIT 1`);
  const raw = db.prepare(`SELECT turn_execution_id FROM session_erasure_observations WHERE session_id=?
    UNION SELECT turn_execution_id FROM observation_turn_executions WHERE logical_session_id=?`);
  // Removing a delegation can turn an existing shadow into an ordinary worker.
  // A separate actor or a surviving child must be retired by its own lifecycle.
  const related = db.prepare(`SELECT 1 FROM logical_sessions WHERE parent_logical_session_id=?
    UNION ALL SELECT 1 FROM coordination_shadow_sessions WHERE main_session_id IN (?,?) OR parent_worker_session_id=?
    UNION ALL SELECT 1 FROM coordination_requests WHERE main_session_id IN (?,?) OR parent_worker_session_id=?
    LIMIT 1`);
  const directories = new Map();
  const projections = new Set();
  for (const id of workerSessions) {
    const legacy = sessions.get(id);
    if (!legacy || projections.has(legacy) || rebound.get(id, legacy, id, legacy)
        || (legacy !== id && projection.get(id))) throw new Error("Missing or ambiguous session mapping: " + id);
    if (related.get(id, id, legacy, id, id, legacy, id))
      throw new Error("Worker still has child or coordination references: " + id);
    projections.add(legacy);
    const row = projection.get(legacy);
    if (row && (row.session_kind !== "worker" || row.project_id !== workers.get(id).project_id
        || (!row.deleted_at && !(row.archived && row.status === "complete"))))
      throw new Error("Worker still has a live session or changed ownership: " + id);
    // ChatResourceService retains this physical path for existing chat files.
    const name = workerDirectory(id);
    directories.set(name.toLowerCase(), id);
    files.add(join(root, "chat-resources/tasks", name));
    for (const row of raw.all(legacy, id))
      files.add(join(root, "observability/production/raw", hash(row.turn_execution_id) + ".ndjson"));
  }
  if (directories.size) for (const {id} of db.prepare("SELECT logical_session_id AS id FROM logical_sessions").iterate()) {
    const owner = directories.get(workerDirectory(id).toLowerCase());
    if (owner && owner !== id) throw new Error("Ambiguous worker resource directory: " + owner);
  }
  const targets = [...files].filter(file => existsSync(file)).sort();
  for (const file of targets) {
    if (realpathSync(dirname(file)) !== dirname(file) || lstatSync(file).isSymbolicLink())
      throw new Error("Refusing linked cleanup path: " + file);
  }
  const scope = { root, workerSessions, plans, sessions: [...sessions], targets };
  return { ...scope, confirmation: hash(JSON.stringify(scope)) };
}

// A handful of audit tables are immutable during ordinary use. Restore the
// exact trigger definitions in the same transaction before checking all FKs.
const guards = [
  // Normal page cleanup detaches the projection before deleting the worker.
  // The exclusive transaction must remove the whole reviewed pair or roll back.
  "worker_projection_identity",
  "session_creation_origins_immutable_delete", "session_creation_origins_immutable_update",
  "session_completion_audit_immutable_delete", "session_cancellation_audit_immutable_delete",
  "session_status_repair_audit_immutable_delete",
  "session_integration_snapshots_immutable_delete", "session_integration_acceptances_immutable_delete",
  "session_snapshots_immutable_delete", "session_collaboration_channel_authorizations_immutable_delete"
];

function purgeRows(db, scope) {
  const all = (sql, args = []) => db.prepare(sql).all(...args);
  const run = (sql, args = []) => db.prepare(sql).run(...args);
  const saved = all("SELECT name,sql FROM sqlite_schema WHERE type='trigger' AND name IN (SELECT value FROM json_each(?))",
    [JSON.stringify(guards)]);
  for (const {name} of saved) db.exec("DROP TRIGGER " + name);
  db.exec("CREATE TEMP TABLE retired_workers(id TEXT PRIMARY KEY); CREATE TEMP TABLE retired_sessions(id TEXT PRIMARY KEY)");
  for (const worker of scope.workerSessions) run("INSERT INTO retired_workers VALUES(?)", [worker]);
  for (const id of new Set(scope.sessions.flat())) run("INSERT INTO retired_sessions VALUES(?)", [id]);
  const workers = "IN (SELECT id FROM retired_workers)", sessions = "IN (SELECT id FROM retired_sessions)";
  const remove = (table, predicate) => db.exec("DELETE FROM " + table + " WHERE " + predicate);
  db.exec(`
    UPDATE logical_sessions SET source_worker_session_id=NULL WHERE source_worker_session_id ${workers};
    UPDATE logical_sessions SET created_by_session_id=NULL WHERE created_by_session_id ${sessions};
    UPDATE sessions SET deleted_at=CURRENT_TIMESTAMP WHERE id ${sessions} AND archived=1 AND status='complete' AND deleted_at IS NULL;
    UPDATE session_creation_origins SET creation_context_worker_session_id=NULL,creation_context_message_id=NULL
      WHERE creation_context_worker_session_id ${workers};
    UPDATE session_creation_origins SET creator_session_id=NULL,origin_type='legacy_unattributed'
      WHERE creator_session_id ${sessions};
    DELETE FROM child_reclaim_batches WHERE parent_id ${workers};
    DELETE FROM child_reclaim_setting_changes WHERE worker_session_id ${workers};
    DELETE FROM child_session_delivery_operations WHERE child_worker_session_id ${workers} OR parent_worker_session_id ${workers};
    DELETE FROM artifact_consumer_pins WHERE kind='delivery' AND source_id ${workers};
    DELETE FROM child_reclamation_receipts WHERE worker_session_id ${workers} OR parent_worker_session_id ${workers};
    DELETE FROM verification_budget_charges WHERE executor_session_id ${sessions} OR executor_worker_session_id ${workers};
    DELETE FROM coordination_progress_assignments WHERE worker_session_id ${workers};
    DELETE FROM coordination_progress_batches WHERE parent_worker_session_id ${workers} OR source_session_id ${sessions};
    DELETE FROM coordination_shadow_reports WHERE main_session_id ${sessions} OR shadow_session_id ${sessions};
    DELETE FROM session_coordination_dispatches WHERE parent_worker_session_id ${workers} OR target_worker_session_id ${workers};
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
    DELETE FROM observation_turn_summaries WHERE logical_session_id ${sessions} OR worker_session_id ${workers};
    DELETE FROM session_erasure_observations WHERE session_id ${sessions};
    INSERT OR IGNORE INTO erased_session_ids SELECT id FROM retired_sessions;
  `);
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='session_cleanup_items'").get()) {
    remove("session_cleanup_items", "worker_session_id " + workers);
  }
  for (const table of ["session_delivery_worktrees", "session_deletion_operations",
    "session_completion_authorizations", "session_completion_intents", "session_completion_operations",
    "session_cancellation_operations", "session_integration_acceptances", "session_integration_snapshots",
    "session_snapshots", "session_status_repair_audit", "session_creation_origins", "session_summary_jobs",
    "session_summary_versions", "execution_checklists", "execution_checklist_plans", "project_code_receipts",
    "artifact_worker_publish_operations", "verification_budgets", "session_title_migration_audit"])
    remove(table, "worker_session_id " + workers);
  let changes = 0;
  const get = (sql, args = []) => db.prepare(sql).get(...args);
  const store = { selectOne: get,
    db: { get, run(sql, args) { changes = run(sql, args).changes; }, getRowsModified: () => changes } };
  for (const [logicalSessionId, sessionId] of scope.sessions) {
    const job = { logicalSessionId, workerSessionId: logicalSessionId, sessionId };
    while (!eraseSessionRowsPage(store, job)) { /* reuse normal session cleanup */ }
  }
  db.exec(`
    DELETE FROM session_erasure_jobs WHERE session_id ${sessions};
    DELETE FROM erased_session_ids WHERE id ${sessions};
    DELETE FROM logical_sessions WHERE logical_session_id ${workers}
      AND session_kind='worker' AND deletion_status IN ('deleted','delete_failed') AND legacy_session_id IS NULL;
    UPDATE session_sync_summary_changes SET session_id='' WHERE session_id ${sessions};
    UPDATE state_change_log SET entity_type='protocol', entity_id='' WHERE entity_id ${sessions} OR entity_id ${workers};
  `);
  if (db.prepare("SELECT 1 FROM logical_sessions JOIN retired_workers ON logical_session_id=retired_workers.id LIMIT 1").get())
    throw new Error("Worker cleanup incomplete");
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='store_write_receipt_owners'").get()) {
    deleteOwnedWriteReceipts(db, [...scope.workerSessions, ...scope.sessions.flat()]);
  }
  for (const {sql} of saved) db.exec(sql);
  if (db.prepare("PRAGMA foreign_key_check").get()) throw new Error("Foreign key check failed");
  db.exec("DROP TABLE retired_workers; DROP TABLE retired_sessions");
}

export function purgeHistory(db, root, confirmation) {
  db.exec("PRAGMA foreign_keys=ON; PRAGMA temp_store=MEMORY; PRAGMA secure_delete=ON; BEGIN EXCLUSIVE");
  let scope;
  try {
    scope = inspectHistory(db, root);
    if (!scope.workerSessions.length || confirmation !== scope.confirmation) throw new Error("Scope changed or missing confirmation");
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
  return { workerSessions: scope.workerSessions.length, sessions: scope.sessions.length, files: scope.targets.length };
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
