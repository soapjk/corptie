import { primaryWorker } from "./projectWorkspaceDataOwnership.mjs";
import { deleteOwnedWriteReceipts } from "./storeWriteReceipts.mjs";

export function releaseStartupReservation(db, sessionId) {
  db.run("UPDATE project_session_startup_operations SET reserved_session_id=NULL WHERE reserved_session_id=?", [sessionId]);
  db.run("UPDATE execution_spaces SET reserved_session_id=NULL WHERE reserved_session_id=?", [sessionId]);
}

// An empty projection on a live worker denotes a reservation. Detaching an
// existing projection must instead leave a tombstone, even across a restart.
export function retireSessionProjection(db, sessionId, { erasing = false } = {}) {
  const owner = db.get(`SELECT l.logical_session_id,l.session_kind,l.deletion_status,s.deleted_at FROM logical_sessions l
    JOIN sessions s ON s.id=l.legacy_session_id WHERE s.id=? AND s.deleted_at IS NOT NULL`, [sessionId]);
  if (!owner) return;
  if (erasing && owner.session_kind !== "worker") {
    db.run("UPDATE logical_sessions SET legacy_session_id=NULL WHERE logical_session_id=? AND legacy_session_id=?",
      [owner.logical_session_id,sessionId]);
    return;
  }
  db.run(`UPDATE provider_thread_bindings SET state='invalid',updated_at=?
    WHERE logical_session_id=? AND state='active'`, [owner.deleted_at,owner.logical_session_id]);
  // During workspace reclamation retain the public key until the erasure page.
  if (!erasing && owner.deletion_status === "deleting") return;
  const detach = owner.session_kind === "worker";
  db.run(`UPDATE logical_sessions SET legacy_session_id=CASE WHEN ? THEN NULL ELSE legacy_session_id END,
      active_thread_id=NULL,active_workspace_id=NULL,archived=1,pinned=0,
      deleted_at=COALESCE(deleted_at,?),updated_at=?,routing_version=routing_version+1
    WHERE logical_session_id=? AND legacy_session_id=?`,
    [Number(detach),owner.deleted_at,owner.deleted_at,owner.logical_session_id,sessionId]);
}

// The rows still carrying the two owned keys are the durable cursor. A page
// may commit without retiring the job or releasing the late-write fence.
export function removeSessionReceipts(store, ids, limit = -1) {
  deleteOwnedWriteReceipts(store, ids, limit);
  if (limit > 0 && store.db.getRowsModified() === limit) return false;
  // Preserve the revision sequence so an older cursor refreshes its inventory.
  store.db.run(`UPDATE session_sync_summary_changes SET session_id='' WHERE (project_id,revision) IN (
    SELECT project_id,revision FROM session_sync_summary_changes WHERE session_id IN (?,?) LIMIT ?)`, [...ids,limit]);
  if (limit > 0 && store.db.getRowsModified() === limit) return false;
  store.db.run(`UPDATE state_change_log SET entity_type='protocol',entity_id='' WHERE revision IN (
    SELECT revision FROM state_change_log WHERE entity_type='session' AND entity_id IN (?,?) LIMIT ?)`, [...ids,limit]);
  return limit < 0 || store.db.getRowsModified() < limit;
}

// These IDs protect an unfinished deletion across worker restarts.
// Completion removes them with the job.
export function installSessionErasure({db, selectOne, runDataMigrationOnce}) {
  db.run(`CREATE TABLE IF NOT EXISTS erased_session_ids(id TEXT PRIMARY KEY) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS session_erasure_jobs(session_id TEXT PRIMARY KEY,logical_id TEXT UNIQUE,task_id TEXT,targets_json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS session_erasure_observations(session_id TEXT NOT NULL,turn_execution_id TEXT NOT NULL,PRIMARY KEY(session_id,turn_execution_id)) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_session_erasure_task ON session_erasure_jobs(task_id);`);
  runDataMigrationOnce("session-erasure-v1", () => {
    // A task snapshot is an independent delivered object. Its immutable author ID
    // remains provenance even after the author's session ceases to exist.
    const schema = selectOne("SELECT sql FROM sqlite_master WHERE name='task_snapshots'").sql;
    if (db.all("PRAGMA foreign_key_list(task_snapshots)").some(row => row.table === "sessions")) {
      const ddl = schema.replace(/,\s*FOREIGN KEY\s*\(created_by_session_id\)\s*REFERENCES\s*"?sessions"?\s*\(id\)\s*ON DELETE RESTRICT/i, "");
      if (ddl === schema) throw new Error("Unsupported task snapshot author constraint");
      const objects = db.all("SELECT sql FROM sqlite_master WHERE tbl_name='task_snapshots' AND type IN ('index','trigger') AND sql IS NOT NULL");
      db.run(ddl.replace(/CREATE TABLE\s+"?task_snapshots"?/i,"CREATE TABLE task_snapshots_erasure"));
      db.run("INSERT INTO task_snapshots_erasure SELECT * FROM task_snapshots");
      db.run("DROP TABLE task_snapshots; ALTER TABLE task_snapshots_erasure RENAME TO task_snapshots");
      for (const object of objects) db.run(object.sql);
    }
    db.run(`DROP TRIGGER IF EXISTS session_recovery_audit_immutable_delete;
      CREATE TRIGGER session_recovery_audit_immutable_delete BEFORE DELETE ON session_recovery_binding_audit
      WHEN NOT EXISTS(SELECT 1 FROM erased_session_ids WHERE id=OLD.logical_session_id)
      BEGIN SELECT RAISE(ABORT,'SESSION_RECOVERY_AUDIT_IMMUTABLE'); END;`);
    for (const [table,column] of [["sessions","id"],["logical_sessions","logical_session_id"],
      ["session_events","session_id"],["session_items","session_id"],["memory_recall_audit","session_id"],
      ["provider_thread_bindings","logical_session_id"],["provider_event_inbox","logical_session_id"],
      ["session_mailbox_messages","recipient_session_id"],["agent_operations","session_id"]]) {
      db.run(`CREATE TRIGGER prevent_erased_${table} BEFORE INSERT ON ${table}
        WHEN EXISTS(SELECT 1 FROM erased_session_ids WHERE id=NEW.${column})
        BEGIN SELECT RAISE(ABORT,'SESSION_PERMANENTLY_DELETED'); END;`);
    }
  });
  runDataMigrationOnce("session-erasure-event-pages-v2", () => {
    db.run(`CREATE INDEX IF NOT EXISTS idx_provider_bindings_erasure_owner
              ON provider_thread_bindings(logical_session_id, binding_id);
            CREATE TABLE erased_provider_event_bindings(binding_id TEXT PRIMARY KEY) WITHOUT ROWID;
            CREATE TRIGGER prevent_erased_inbox_routing BEFORE INSERT ON provider_event_inbox
            WHEN EXISTS(SELECT 1 FROM erased_session_ids WHERE id=NEW.session_id)
              OR EXISTS(SELECT 1 FROM erased_provider_event_bindings WHERE binding_id=NEW.binding_id)
              OR EXISTS(SELECT 1 FROM provider_thread_bindings b JOIN erased_session_ids e
                ON e.id=b.logical_session_id WHERE b.binding_id=NEW.binding_id)
            BEGIN SELECT RAISE(ABORT,'SESSION_PERMANENTLY_DELETED'); END;`);
  });
}

// Keep the ownership paths separate so each page, including an empty last page,
// can use its own index. Job historyPage 4 from previous releases starts here.
const ownerBindings = "SELECT binding_id FROM provider_thread_bindings WHERE logical_session_id IN (?,?)";
export const eventErasurePredicates = [
  "binding_id IN (SELECT binding_id FROM inbox_owner_bindings WHERE owner IN (?,?)) AND logical_session_id IN (?,?)",
  `binding_id IN (${ownerBindings})`,
  "binding_id IN (SELECT binding_id FROM inbox_owner_bindings WHERE owner IN (?,?)) AND session_id IN (?,?)"
];

export function fenceErasedBindings(store, ids) {
  store.db.run(`INSERT OR IGNORE INTO erased_provider_event_bindings ${ownerBindings}`, ids);
}

function cleanupPages(job) {
  const ids = [job.sessionId, job.logicalSessionId ?? job.sessionId];
  const owned = "IN (?,?)";
  const operations = "SELECT operation_id FROM agent_operations WHERE session_id IN (?,?)";
  const batches = `SELECT batch_id FROM session_collaboration_batches WHERE operation_id IN (${operations})`;
  const logicalId = job.logicalSessionId ?? null;
  const startups = `SELECT startup_operation_id FROM project_session_startup_operations
    WHERE logical_session_id=? OR (logical_session_id IS NULL AND legacy_session_id=?)`;
  const pages = [];
  function add(table, predicate, args = ids, update = null, optional = false) {
    pages.push({ table, predicate, args, update, optional });
  }
  add("memory_recall_audit_entries", "audit_id IN (SELECT id FROM memory_recall_audit WHERE session_id IN (?,?))");
  pages.push({snapshot: true});
  add("session_context_references", "target_type='session' AND target_id IN (?,?)");
  add("session_collaboration_batch_items", `batch_id IN (${batches})`);
  add("session_collaboration_batches", `operation_id IN (${operations})`);
  add("session_mailbox_messages", `operation_id IN (${operations})`);
  add("session_mailbox_messages", "recipient_session_id IN (?,?) OR adopted_provider_session_id IN (?,?)", [...ids,...ids]);
  add("session_collaboration_channels", "status!='revoked' AND (session_a_id IN (?,?) OR session_b_id IN (?,?))", [...ids,...ids], "status='revoked'");
  add("session_collaboration_messages", `(body!='' OR resource_context_json!='{}') AND
    (recipient_session_id IN (?,?) OR (sender_session_id IN (?,?) AND NOT EXISTS
    (SELECT 1 FROM session_collaboration_deliveries d WHERE d.message_id=session_collaboration_messages.message_id AND d.status='delivered')))`,
    [...ids,...ids], "body='',resource_context_json='{}'");
  // Preserve the release slot for persisted cleanup cursors.
  pages.push({ releaseProjection: true });
  add("agents","current_session_id=?", [job.sessionId], "current_session_id=NULL");
  add("memories","source_session_id IN (?,?)",ids,"source_session_id=NULL,source_event_sequence=NULL,source_event_seqs_json='[]'");
  for (const table of ["project_session_startup_receipts","project_session_startup_audit","project_session_startup_bindings","project_session_startup_operations"])
    add(table,`startup_operation_id IN (${startups})`,[logicalId,job.sessionId]);
  add("observation_turn_executions","logical_session_id IN (?,?)",ids,null,true);
  for (const table of ["session_recovery_binding_audit","session_recovery_attempts","workspace_transitions","session_automations",
    "session_ability_preferences","session_ability_activations","session_ability_preference_receipts","mcp_runtime_events"]) add(table,"logical_session_id IN (?,?)");
  add("session_collaboration_channel_requests","(request_json!='{}' OR failure_json IS NOT NULL) AND (requesting_session_id IN (?,?) OR requested_recipient_session_id IN (?,?))",
    [...ids,...ids],"request_json='{}',failure_json=NULL");
  add("provider_thread_lineage","parent_thread_id IN (SELECT provider_thread_id FROM provider_thread_bindings WHERE logical_session_id IN (?,?))");
  for (const table of ["agent_sessions","agent_operations","session_events","session_items","session_logs","session_item_archive_v1","memory_recall_audit","session_association_repair_audit","hub_intent_cache","deleted_user_messages","quick_message_stats_v1","quick_message_revisions_v1","session_active_tools","skill_runtime_events","feishu_session_assignments"]) add(table,"session_id IN (?,?)");
  add("client_image_chunks","(device_id,upload_id) IN (SELECT device_id,upload_id FROM client_image_uploads WHERE session_id IN (?,?))",ids,null,true);
  for (const [table,column] of [["memory_message_sources","session_id"],["quarantined_session_memories","source_session_id"],["session_mailbox_settings","recipient_session_id"],["session_fork_operations","source_session_id"],["scene_command_previews","session_id"],["artifact_read_receipts","logical_session_id"],["artifact_turn_read_usage","logical_session_id"]]) add(table,`${column} ${owned}`);
  for (const table of ["client_command_receipts","client_message_receipts","client_image_uploads"]) add(table,"session_id IN (?,?)",ids,null,true);
  for (const table of ["platform_admin_operations","platform_admin_confirmations"]) add(table,"actor_session_id IN (?,?)");
  add("logical_sessions","logical_session_id=?", [logicalId]);
  add("sessions","id=? AND deleted_at IS NOT NULL",[job.sessionId]);
  add("history_tool_candidates","session_id IN (?,?)",ids,null,true);
  return pages;
}

// Derive the stage from the same ordered plan used by resumable cleanups.
// The stage index is persisted. Old jobs must resume at exactly this point.
export const logicalSessionCleanupStage = cleanupPages({}).findIndex(page => page.table === "logical_sessions" && !page.update);

// Each invocation owns one writer transaction. Persist the stage with the job.
export function eraseSessionRowsPage(store, job, limit = 128) {
  const pages = cleanupPages(job);
  const logicalId = job.logicalSessionId ?? null;
  // A public ID may differ from the logical ID. An unbound public projection
  // cannot stand in for a logical owner, even when their strings match.
  const invalid = () => { throw Object.assign(new Error("会话销毁目标已重新绑定。"), {code:"CLEANUP_SCOPE_CHANGED"}); };
  if (!job.sessionId) invalid();
  if (job.workerSessionId && logicalId && job.workerSessionId!==logicalId
      && !store.selectOne(`SELECT 1 FROM coordination_shadow_sessions WHERE shadow_session_id=? AND main_session_id=?
        UNION ALL SELECT 1 FROM coordination_requests WHERE shadow_session_id=? AND main_session_id=? LIMIT 1`,
        [logicalId,job.workerSessionId,logicalId,job.workerSessionId])) invalid();
  // Never resume a persisted cursor against a newly attached projection.
  if (store.selectOne(`SELECT 1 FROM logical_sessions WHERE
        (legacy_session_id=? AND logical_session_id IS NOT ?) OR
        (logical_session_id=? AND legacy_session_id IS NOT NULL AND legacy_session_id<>?) OR
        (logical_session_id=? AND logical_session_id IS NOT ?) OR
        (legacy_session_id=? AND logical_session_id<>?)
       UNION ALL SELECT 1 FROM sessions WHERE id IN (?,?) AND deleted_at IS NULL LIMIT 1`,
    [job.sessionId,logicalId,logicalId,job.sessionId,job.sessionId,logicalId,logicalId,logicalId,job.sessionId,logicalId])) invalid();
  // Sparse sessions used to commit a cursor and a receipt for each empty
  // table. Only fold consecutive empty steps into one short transaction.
  // Checkpoint before deleting the logical session (RESTRICT may reject it).
  const started = performance.now();
  for (let step = 0; step < 6; step++) {
    const index = job.cleanupStage ?? 0;
    if (step && (index === logicalSessionCleanupStage || performance.now() - started >= 2)) return false;
    const page = pages[index];
    if (!page) return true;
    let changed;
    try {
      changed = erasePage(store, job, page, limit);
    } catch (error) {
      // The page and its cursor roll back together. Record only its stage.
      console.warn("[session-erasure.failed]", {table:page.table ?? "memory_dispatch_audits",index,limit,code:error.code});
      throw error;
    }
    if (performance.now() - started >= 100) {
      const durationMs = Math.round(performance.now() - started);
      const rows = store.db.getRowsModified();
      store.afterCommit?.(() => console.warn("[session-erasure.page]", {
        stage:page.table ?? "memory_dispatch_audits", index, rows, limit, durationMs
      }));
    }
    if (job.cleanupStage === pages.length) return true;
    if (changed) return false;
  }
  return false;
}

function erasePage(store, job, page, limit) {
  let changes = 0;
  const index = job.cleanupStage ?? 0;
  if (index === logicalSessionCleanupStage) {
    // Jobs initiated before the checklist cleanup was introduced also pass here.
    const ids = [job.sessionId, job.logicalSessionId ?? job.sessionId];
    // A pre-v49 job may already have passed the projection-release page.
    retireSessionProjection(store.db, job.sessionId, { erasing:true });
    // Older jobs may only have the inbox ownership index left. Never
    // remove a cursor that still belongs to another live session.
    for (const table of ["provider_binding_cursors", "erased_provider_event_bindings"]) {
      store.db.run(`DELETE FROM ${table} WHERE binding_id IN (
        ${ownerBindings} UNION SELECT binding_id FROM inbox_owner_bindings WHERE owner IN (?,?))
        AND NOT EXISTS (SELECT 1 FROM provider_thread_bindings b
          WHERE b.binding_id=${table}.binding_id AND b.logical_session_id NOT IN (?,?))`, [...ids,...ids,...ids]);
    }
    store.db.run("DELETE FROM provider_thread_bindings WHERE logical_session_id=?", [job.logicalSessionId ?? null]);
    for (const [table, column] of [
      ["execution_checklist_plans", "owner_session_id"], ["execution_checklists", "session_id"],
      ["coordination_decisions", "main_session_id"], ["artifact_session_publish_operations", "logical_session_id"],
      ["inbox_owner_bindings", "owner"], ["outbox_routes", "session_id"],
      ["project_code_receipts", "logical_session_id"], ["artifact_patch_operations", "session_id"],
      ["artifact_ownership_operations", "session_id"], ["artifact_worker_create_operations", "session_id"],
      ["artifact_usage_events", "session_id"], ["artifact_audit_events", "session_id"],
      ["coordination_result_receipts", "recipient_session_id"], ["coordination_result_receipts", "execution_session_id"],
      ["session_runtime_release_receipts", "session_id"], ["child_progress_resolved_notices", "session_id"]
    ]) store.db.run(`DELETE FROM ${table} WHERE ${column} IN (?,?)`, ids);
    store.db.run("DELETE FROM artifact_consumer_pins WHERE kind='message' AND source_id IN (?,?)", ids);
    // Migrated publish receipts also restrict deletion of their original grant.
    if (job.logicalSessionId) store.db.run(`DELETE FROM artifact_worker_publish_operations
      WHERE (project_id,worker_session_id) IN (
        SELECT project_id,logical_session_id FROM logical_sessions WHERE logical_session_id=? AND session_kind='worker'
      )`, [job.logicalSessionId]);
    // A reader can be a different session. Retire the receipt for this
    // grant without deleting the reader, its other grants or the artifact.
    store.db.run(`DELETE FROM artifact_read_receipts WHERE reference_id IN
      (SELECT reference_id FROM artifact_references WHERE session_id=?)`, [job.sessionId]);
    store.db.run("DELETE FROM artifact_references WHERE session_id=?", [job.sessionId]);
    store.db.run("DELETE FROM artifact_storage_directories WHERE entity_kind='session' AND entity_id IN (?,?)", ids);
    store.db.run(`UPDATE artifacts SET bound_session_id=NULL,
      retained_after_deletion=(? AND project_id IS ? AND scope='session' AND visibility='session_private' AND status!='revoked')
      WHERE bound_session_id=?`, [Number(job.retainPrivateArtifacts === true),job.projectId ?? null,job.sessionId]);
    for (const table of ["artifacts", "artifact_versions"]) {
      store.db.run(`UPDATE ${table} SET source_session_id=NULL,source_event_id=NULL WHERE source_session_id IN (?,?)`, ids);
    }
    const logicalId=job.logicalSessionId ?? null;
    const worker=store.selectOne(`SELECT deletion_status FROM logical_sessions t
      WHERE logical_session_id=? AND ${primaryWorker}`, [logicalId]);
    if (worker) {
      if (job.workerSessionId && job.workerSessionId!==logicalId)
        throw Object.assign(new Error("任务会话归属已变化。"), {code:"CLEANUP_SCOPE_CHANGED"});
      // Deleting this row would cascade through other work and invalidate
      // immutable delivery receipts. Remove only its own runtime state.
      store.db.run("DELETE FROM session_tool_catalog_materializations WHERE logical_session_id=?", [logicalId]);
      store.db.run("DELETE FROM session_summary_jobs WHERE worker_session_id=?", [logicalId]);
      store.db.run("DELETE FROM session_summary_versions WHERE worker_session_id=?", [logicalId]);
      store.db.run(`UPDATE logical_sessions SET active_thread_id=NULL,active_workspace_id=NULL,
        legacy_session_id=NULL,transition_state=NULL,user_summary_json=NULL WHERE logical_session_id=?`,[logicalId]);
      job.cleanupStage=index+1;
      return true;
    }
  }
  if (page.table === "sessions") {
    // Stay on this persisted stage while the turn -> usage cascade has more
    // work. A long session must not monopolize the writer on the final page.
    store.db.run(`DELETE FROM session_turns WHERE rowid IN (
      SELECT rowid FROM session_turns WHERE session_id=? ORDER BY binding_id,turn_id LIMIT ?
    )`, [job.sessionId, limit]);
    if (store.db.getRowsModified() === limit) return true;
    releaseStartupReservation(store.db, job.sessionId);
  }
  if (page.releaseProjection) {
    retireSessionProjection(store.db, job.sessionId, { erasing:true });
  } else if (page.snapshot) {
    const ids = [job.sessionId, job.logicalSessionId ?? job.sessionId];
    const snapshot = job.cleanupSnapshot ?? store.selectOne("SELECT snapshot_id FROM memory_dispatch_audits WHERE session_id IN (?,?) LIMIT 1",ids)?.snapshot_id;
    if (snapshot != null) {
      job.cleanupSnapshot = snapshot;
      store.db.run("DELETE FROM memory_dispatch_audits WHERE rowid IN (SELECT rowid FROM memory_dispatch_audits WHERE snapshot_id=? AND session_id IN (?,?) LIMIT ?)",[snapshot,...ids,limit]);
      if (store.db.getRowsModified() === limit) return true;
      if (!store.selectOne("SELECT 1 FROM memory_dispatch_audits WHERE snapshot_id=? LIMIT 1",[snapshot])) {
        store.db.run("DELETE FROM memory_recall_audit_entries WHERE (audit_id,role,memory_id) IN (SELECT audit_id,role,memory_id FROM memory_recall_audit_entries WHERE audit_id=? LIMIT ?)",[snapshot,limit]);
        if (store.db.getRowsModified() === limit) return true;
        store.db.run("DELETE FROM memory_dispatch_snapshots WHERE id=?",[snapshot]);
      }
      delete job.cleanupSnapshot;
      return true;
    }
  } else if (!page.optional || store.selectOne("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",[page.table])) {
    const command = page.update ? `UPDATE ${page.table} SET ${page.update}` : `DELETE FROM ${page.table}`;
    const key = page.table === "memory_recall_audit_entries" ? "audit_id,role,memory_id" : "rowid";
    store.db.run(`${command} WHERE (${key}) IN (SELECT ${key} FROM ${page.table} WHERE ${page.predicate} LIMIT ?)`,[...page.args,limit]);
    changes = store.db.getRowsModified();
    if (changes === limit) return true;
  }
  job.cleanupStage = index + 1;
  return changes > 0;
}
