// Content-free identities fence delayed Provider and client writes after the
// product rows they used to reference have been removed.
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
}

// Split these ownership paths so SQLite can seek each index independently.
const inboxPredicates = [
  "logical_session_id IN (?,?)",
  "binding_id IN (SELECT binding_id FROM provider_thread_bindings WHERE logical_session_id IN (?,?))",
  "session_id IN (?,?)"
];

export function drainErasureInboxPage(db, job) {
  const ids = [job.sessionId, job.logicalSessionId ?? job.sessionId];
  const predicate = inboxPredicates[job.historyPage - 4];
  if (!predicate) return false;
  db.run(`DELETE FROM provider_event_inbox WHERE rowid IN
    (SELECT rowid FROM provider_event_inbox WHERE ${predicate} LIMIT 128)`, ids);
  if (db.getRowsModified() < 128) job.historyPage++;
  return true;
}

export function eraseSessionRows(store, reference) {
  const {db} = store;
  const ids = [...new Set([reference.sessionId,reference.logicalSessionId].filter(Boolean))];
  const arg = [JSON.stringify(ids)];
  const matches = "IN (SELECT value FROM json_each(?))";
  for (const id of ids) db.run("INSERT OR IGNORE INTO erased_session_ids VALUES(?)",[id]);
  // Release ownership and update recommendations before cascading product rows.
  store.deleteSession(reference.sessionId);
  db.run(`DELETE FROM memory_recall_audit_entries WHERE audit_id IN
    (SELECT id FROM memory_recall_audit WHERE session_id ${matches})`,arg);
  db.run(`DELETE FROM session_context_references WHERE target_type='session' AND target_id ${matches}`,arg);
  const operations = `SELECT task_id FROM agent_operations WHERE session_id ${matches}`;
  const batches = `SELECT batch_id FROM session_collaboration_batches WHERE operation_id IN (${operations})`;
  db.run(`DELETE FROM session_collaboration_batch_items WHERE batch_id IN (${batches})`,arg);
  db.run(`DELETE FROM session_collaboration_batches WHERE operation_id IN (${operations})`,arg);
  db.run(`DELETE FROM session_mailbox_messages WHERE operation_id IN (${operations})`,arg);
  for (const id of ids) {
    db.run("DELETE FROM session_mailbox_messages WHERE recipient_session_id=? OR adopted_provider_session_id=?",[id,id]);
    db.run(`UPDATE session_collaboration_channels SET status='revoked' WHERE session_a_id=? OR session_b_id=?`,[id,id]);
    // The recipient owns delivered messages. Discard remaining private bodies.
    db.run(`UPDATE session_collaboration_messages SET body='',resource_context_json='{}'
      WHERE recipient_session_id=? OR (sender_session_id=? AND NOT EXISTS
      (SELECT 1 FROM session_collaboration_deliveries d WHERE d.message_id=session_collaboration_messages.message_id AND d.status='delivered'))`,[id,id]);
    db.run("UPDATE tasks SET current_session_id=NULL WHERE current_session_id=?",[id]);
    db.run("UPDATE agents SET current_session_id=NULL WHERE current_session_id=?",[id]);
    db.run("UPDATE memories SET source_session_id=NULL,source_event_sequence=NULL,source_event_seqs_json='[]' WHERE source_session_id=?",[id]);
  }
  const startups = `SELECT startup_operation_id FROM project_session_startup_operations WHERE legacy_session_id ${matches} OR logical_session_id ${matches}`;
  for (const table of ["project_session_startup_receipts","project_session_startup_audit","project_session_startup_bindings"]) {
    db.run(`DELETE FROM ${table} WHERE startup_operation_id IN (${startups})`,[...arg,...arg]);
  }
  db.run(`DELETE FROM project_session_startup_operations WHERE startup_operation_id IN (${startups})`,[...arg,...arg]);
  // Observability initializes its schema only when the service has been used.
  if (store.selectOne("SELECT 1 FROM sqlite_master WHERE name='observation_turn_executions'")) {
    db.run(`DELETE FROM observation_turn_executions WHERE logical_session_id ${matches}`,arg);
  }
  for (const table of ["session_recovery_binding_audit","session_recovery_attempts","workspace_transitions",
    "scheduled_session_tasks",
    "session_ability_preferences","session_ability_activations","session_ability_preference_receipts","mcp_runtime_events"]) {
    db.run(`DELETE FROM ${table} WHERE logical_session_id ${matches}`,arg);
  }
  for (const predicate of inboxPredicates)
    db.run(`DELETE FROM provider_event_inbox WHERE ${predicate}`, [reference.sessionId,reference.logicalSessionId ?? reference.sessionId]);
  db.run(`UPDATE session_collaboration_channel_requests SET request_json='{}',failure_json=NULL
    WHERE requesting_session_id ${matches} OR requested_recipient_session_id ${matches}`,[...arg,...arg]);
  db.run(`DELETE FROM provider_thread_lineage WHERE parent_thread_id IN
    (SELECT provider_thread_id FROM provider_thread_bindings WHERE logical_session_id ${matches})`,arg);
  for (const table of ["agent_sessions","agent_operations","session_events","session_items","session_logs","session_item_archive_v1",
    "memory_recall_audit","session_association_repair_audit","hub_intent_cache",
    "deleted_user_messages","quick_message_stats_v1","quick_message_revisions_v1",
    "session_active_tools","skill_runtime_events","feishu_session_assignments"]) {
    db.run(`DELETE FROM ${table} WHERE session_id ${matches}`,arg);
  }
  if (store.selectOne("SELECT 1 FROM sqlite_master WHERE name='client_image_chunks'")) {
    db.run(`DELETE FROM client_image_chunks WHERE (device_id,upload_id) IN
      (SELECT device_id,upload_id FROM client_image_uploads WHERE session_id ${matches})`,arg);
  }
  for (const [table,column] of [["memory_message_sources","session_id"],["quarantined_task_memories","source_session_id"],
    ["session_mailbox_settings","recipient_session_id"],["session_fork_operations","source_session_id"],
    ["scene_command_previews","session_id"],["artifact_read_receipts","logical_session_id"],
    ["artifact_turn_read_usage","logical_session_id"]]) {
    db.run(`DELETE FROM ${table} WHERE ${column} ${matches}`,arg);
  }
  for (const table of ["client_command_receipts","client_message_receipts","client_image_uploads"]) {
    if (store.selectOne("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",[table])) {
      db.run(`DELETE FROM ${table} WHERE session_id ${matches}`,arg);
    }
  }
  db.run(`DELETE FROM platform_admin_operations WHERE actor_session_id ${matches}`,arg);
  db.run(`DELETE FROM platform_admin_confirmations WHERE actor_session_id ${matches}`,arg);
  db.run(`DELETE FROM logical_sessions WHERE logical_session_id ${matches}`,arg);
  db.run("DELETE FROM sessions WHERE id=?",[reference.sessionId]);
}
