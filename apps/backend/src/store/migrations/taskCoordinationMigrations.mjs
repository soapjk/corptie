export function migrateTaskCoordination({ db, ensureColumn }) {
  db.run(`CREATE TABLE IF NOT EXISTS coordination_requests (
    request_id TEXT PRIMARY KEY, main_session_id TEXT NOT NULL, parent_task_id TEXT NOT NULL,
    message_id TEXT NOT NULL, delivery_id TEXT, operation_id TEXT, shadow_session_id TEXT UNIQUE,
    attempt INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'accepted', phase TEXT NOT NULL DEFAULT 'reading',
    message_json TEXT, source_json TEXT, config_json TEXT, context_json TEXT, context_cursor TEXT,
    related_request_id TEXT, relation TEXT, dependency_id TEXT, response_item_id TEXT,
    dispatch_json TEXT, error_code TEXT, error_message TEXT, cleanup_error TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    UNIQUE(main_session_id,message_id));
    CREATE INDEX IF NOT EXISTS coordination_request_running_owner ON coordination_requests(main_session_id) WHERE status='running';
    CREATE INDEX IF NOT EXISTS coordination_request_pending ON coordination_requests(status,created_at);
    CREATE INDEX IF NOT EXISTS coordination_request_main ON coordination_requests(main_session_id,created_at);`);
  // Separate executor ownership from the Task's interactive current Session.
  // No transcript archive is created by these recovery/control records.
  db.run(`CREATE TABLE IF NOT EXISTS coordination_shadow_sessions (
    main_session_id TEXT PRIMARY KEY, parent_task_id TEXT NOT NULL,
    shadow_session_id TEXT UNIQUE, state TEXT NOT NULL DEFAULT 'pending',
    scope_json TEXT NOT NULL, requirement_revision INTEGER NOT NULL DEFAULT 0,
    processed_revision INTEGER NOT NULL DEFAULT 0, last_error TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS coordination_shadow_parent ON coordination_shadow_sessions(parent_task_id);
  CREATE TABLE IF NOT EXISTS coordination_shadow_reports (
    report_id TEXT PRIMARY KEY, main_session_id TEXT NOT NULL,
    shadow_session_id TEXT NOT NULL, source_turn_id TEXT NOT NULL,
    requirement_revision INTEGER NOT NULL, body TEXT NOT NULL,
    decision_json TEXT, created_at TEXT NOT NULL,
    UNIQUE(shadow_session_id,source_turn_id)
  );
  CREATE INDEX IF NOT EXISTS coordination_shadow_report_main ON coordination_shadow_reports(main_session_id,created_at);
  CREATE TABLE IF NOT EXISTS coordination_shadow_requests (
    request_id TEXT PRIMARY KEY, main_session_id TEXT NOT NULL, source_turn_id TEXT NOT NULL,
    body TEXT NOT NULL, source_json TEXT NOT NULL, mailbox_message_id TEXT,
    created_at TEXT NOT NULL, UNIQUE(main_session_id,source_turn_id)
  );
  CREATE TABLE IF NOT EXISTS coordination_shadow_reclamation (
    task_id TEXT PRIMARY KEY, main_session_id TEXT NOT NULL,
    shadow_session_id TEXT NOT NULL, report_id TEXT NOT NULL,
    phase TEXT NOT NULL, recovery_json TEXT NOT NULL,
    last_error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );`);
  for (const column of ["sender_operation_id", "sender_turn_id", "sender_provider_session_id", "sender_binding_id"]) {
    ensureColumn("session_collaboration_messages", column, "TEXT");
  }
  db.run(`CREATE INDEX IF NOT EXISTS channel_execution_result ON session_collaboration_messages(recipient_session_id,sender_operation_id,sender_turn_id);
  CREATE TABLE IF NOT EXISTS coordination_result_receipts (
    recipient_session_id TEXT NOT NULL, execution_session_id TEXT NOT NULL,
    turn_id TEXT NOT NULL, final_message_id TEXT NOT NULL, dispatch_id TEXT NOT NULL,
    mailbox_message_id TEXT NOT NULL, channel_message_id TEXT, created_at TEXT NOT NULL,
    PRIMARY KEY(recipient_session_id,execution_session_id,turn_id,final_message_id)
  );`);
  ensureColumn("agent_operations", "execution_evidence_json", "TEXT");
  ensureColumn("tasks", "coordination_enabled", "INTEGER NOT NULL DEFAULT 0");
  db.run(`CREATE TABLE IF NOT EXISTS task_coordination_dispatches (
    dispatch_id TEXT PRIMARY KEY, source_session_id TEXT NOT NULL, parent_task_id TEXT NOT NULL,
    source_role_id TEXT NOT NULL, idempotency_key TEXT NOT NULL, request_json TEXT NOT NULL,
    runtime_json TEXT NOT NULL, mode_at_admission INTEGER NOT NULL,
    target_task_id TEXT, mailbox_message_id TEXT, operation_id TEXT,
    status TEXT NOT NULL DEFAULT 'accepted', error_code TEXT, error_message TEXT,
    report_message_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    UNIQUE(source_session_id,idempotency_key)
  );
  CREATE INDEX IF NOT EXISTS task_coordination_parent ON task_coordination_dispatches(parent_task_id,created_at);
  CREATE INDEX IF NOT EXISTS task_coordination_creation_source ON task_coordination_dispatches(parent_task_id,target_task_id,created_at,dispatch_id)
    WHERE json_extract(request_json,'$.action')='create';
  CREATE INDEX IF NOT EXISTS task_coordination_operation ON task_coordination_dispatches(operation_id) WHERE operation_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS task_coordination_pending ON task_coordination_dispatches(status,report_message_id);`);
  ensureColumn("task_coordination_dispatches", "executor_session_id", "TEXT");
  ensureColumn("task_coordination_dispatches", "report_generation", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn("task_coordination_dispatches", "progress_batch_id", "TEXT");
  ensureColumn("task_coordination_dispatches", "source_turn_id", "TEXT");
  db.run(`CREATE TABLE IF NOT EXISTS coordination_progress_batches (
    batch_id TEXT PRIMARY KEY, parent_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, source_session_id TEXT NOT NULL,
    source_turn_id TEXT NOT NULL, created_at TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0,
    focus TEXT NOT NULL DEFAULT '', decision TEXT NOT NULL DEFAULT '', snapshot_json TEXT,
    UNIQUE(source_session_id,source_turn_id));
    CREATE TABLE IF NOT EXISTS coordination_progress_assignments (
    batch_id TEXT NOT NULL REFERENCES coordination_progress_batches(batch_id) ON DELETE CASCADE, assignment_id TEXT NOT NULL,
    dispatch_id TEXT, task_id TEXT, summary TEXT NOT NULL DEFAULT '', report_message_id TEXT,
    created_at TEXT NOT NULL, state_json TEXT, PRIMARY KEY(batch_id,assignment_id));
    CREATE INDEX IF NOT EXISTS progress_dispatch ON coordination_progress_assignments(dispatch_id);
    CREATE INDEX IF NOT EXISTS progress_parent ON coordination_progress_batches(parent_task_id,created_at);
    CREATE INDEX IF NOT EXISTS progress_dispatch_batch ON task_coordination_dispatches(progress_batch_id);`);
  ensureColumn("coordination_progress_assignments", "state_json", "TEXT");
  ensureColumn("coordination_progress_batches", "milestones_json", "TEXT NOT NULL DEFAULT '[]'");
}

export function repairCompletedDispatchTurns({ db, selectAll, runDataMigrationOnce }) {
  runDataMigrationOnce("completed-dispatch-turn-overruled-by-idle-probe-v1", () => {
    const rows = selectAll(`SELECT op.task_id,t.ended_at FROM agent_operations op JOIN session_turns t
      ON t.session_id=op.session_id AND t.turn_id=op.target_turn_id
      JOIN session_items final ON final.session_id=t.session_id AND final.id=t.final_item_id AND final.turn_id=t.turn_id
      WHERE op.status='cancelled' AND json_extract(op.execution_evidence_json,'$.cancellation.actor')='runtime_recovery'
        AND json_extract(op.execution_evidence_json,'$.cancellation.reason')='PROVIDER_STOPPED_AFTER_DISPATCH'
        AND json_extract(op.execution_evidence_json,'$.manualChildStop') IS NULL
        AND t.execution_status='completed' AND t.ended_at IS NOT NULL AND final.type='agentMessage'
        AND NOT EXISTS (SELECT 1 FROM session_turns other WHERE other.session_id=t.session_id AND other.turn_id=t.turn_id
          AND other.binding_id<>t.binding_id)`);
    for (const row of rows) {
      db.run(`UPDATE agent_operations SET status='completed',last_error=NULL,completed_at=?,
        execution_evidence_json=json_remove(execution_evidence_json,'$.cancellation') WHERE task_id=?`,[row.ended_at,row.task_id]);
      db.run(`UPDATE task_coordination_dispatches SET status='completed',error_code=NULL,error_message=NULL
        WHERE operation_id=? AND status='cancelled' AND error_message='Provider stopped after dispatch; message was not resent.'`,[row.task_id]);
    }
  });
}

// Changes to derived sidebar state must wake the normal entity delta stream
// without advancing task revisions, sort timestamps or acceptance snapshots.
export function migrateChildOutlineActivity(db) {
  db.run(`CREATE INDEX IF NOT EXISTS progress_task_activity ON coordination_progress_assignments(
    task_id,MAX(created_at,COALESCE(json_extract(state_json,'$.verificationAt'),'')) DESC,created_at DESC)
    WHERE state_json IS NOT NULL`);
  db.run("CREATE INDEX IF NOT EXISTS progress_task_latest ON coordination_progress_assignments(task_id,created_at DESC) WHERE state_json IS NOT NULL");
  // Request transitions alter the owner's Session summary without changing its sort timestamp.
  db.run(`CREATE TRIGGER IF NOT EXISTS state_sync_request_shadow_status AFTER UPDATE OF status ON coordination_requests
    WHEN (OLD.status='running') <> (NEW.status='running')
      AND NOT EXISTS (SELECT 1 FROM coordination_requests r WHERE r.main_session_id=NEW.main_session_id
        AND r.status='running' AND r.request_id<>NEW.request_id)
    BEGIN
      UPDATE state_sync_clock SET revision=revision+1 WHERE singleton=1;
      INSERT INTO state_change_log(revision,entity_type,entity_id,operation,changed_at)
      SELECT c.revision,'session',l.legacy_session_id,'upsert',strftime('%Y-%m-%dT%H:%M:%fZ','now')
        FROM state_sync_clock c JOIN logical_sessions l ON l.logical_session_id=NEW.main_session_id
        WHERE c.singleton=1 AND l.legacy_session_id IS NOT NULL;
    END`);
  db.run("CREATE INDEX IF NOT EXISTS child_delivery_latest ON child_task_delivery_operations(child_task_id,created_at DESC)");
  for (const [table, key, fields] of [
    ["coordination_progress_assignments","task_id",["task_id","state_json"]],
    ["coordination_shadow_reclamation","task_id",["phase","last_error"]],
    ["child_task_delivery_operations","child_task_id",["phase","state","error_code","error_message"]],
    ["task_coordination_dispatches","parent_task_id",["target_task_id","status","error_code","error_message"]],
    ["tasks","parent_task_id",["creation_state","creation_error_code","deletion_status","lifecycle_state"]]
  ]) {
    for (const event of ["INSERT","UPDATE","DELETE"]) {
      const ref = event === "DELETE" ? "OLD" : "NEW";
      const guards = [`${ref}.${key} IS NOT NULL`];
      if (event === "UPDATE") {
        const changed = fields.filter(field=>field!=="state_json").map(field=>`OLD.${field} IS NOT NEW.${field}`);
        if (fields.includes("state_json")) {
          for (const field of ["state","phase","reason","reclamationRequested"]) changed.push(`json_extract(OLD.state_json,'$.${field}') IS NOT json_extract(NEW.state_json,'$.${field}')`);
        }
        guards.push(`(${changed.join(" OR ")})`);
      }
      if (table === "task_coordination_dispatches") guards.push(`json_extract(${ref}.request_json,'$.action')='create'`,
        event === "UPDATE" ? "(NEW.target_task_id IS NULL OR OLD.target_task_id IS NULL)" : `${ref}.target_task_id IS NULL`);
      const taskIds = [`${ref}.${key}`];
      if (!["tasks","task_coordination_dispatches"].includes(table)) taskIds.push(`(SELECT parent_task_id FROM tasks WHERE id=${ref}.${key} AND (lifecycle_state='done' OR deletion_status='deleted'))`);
      const publish = taskIds.map(id=>`UPDATE state_sync_clock SET revision=revision+1 WHERE singleton=1 AND ${id} IS NOT NULL;
        INSERT INTO state_change_log(revision,entity_type,entity_id,operation,changed_at)
        SELECT revision,'task',${id},'upsert',strftime('%Y-%m-%dT%H:%M:%fZ','now') FROM state_sync_clock WHERE singleton=1 AND ${id} IS NOT NULL;`).join("\n");
      db.run(`CREATE TRIGGER IF NOT EXISTS outline_${table}_${event} AFTER ${event} ON ${table} WHEN ${guards.join(" AND ")}
        BEGIN ${publish}
        DELETE FROM state_change_log WHERE revision<(SELECT revision-10000 FROM state_sync_clock WHERE singleton=1); END;`);
    }
  }
}
