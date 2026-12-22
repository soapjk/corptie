import {initializeConflictAnswerQueue} from "../coordinationWaits.mjs";
export function migrateChildTaskDelivery({ db, selectOne, runDataMigrationOnce }) {
  runDataMigrationOnce("completion-native-user-source-v1",()=>{
    const definition=selectOne("SELECT sql FROM sqlite_master WHERE type='table' AND name='task_completion_intents'")?.sql;
    if(!definition || definition.includes("direct_user_ui_action")) return;
    db.run("ALTER TABLE task_completion_intents RENAME TO task_completion_intents_legacy_native");
    db.run(definition.replace(/'direct_macos_ui_action',\s*'direct_session_user_instruction'/,
      "'direct_macos_ui_action', 'direct_session_user_instruction', 'direct_user_ui_action'"));
    db.run("INSERT INTO task_completion_intents SELECT * FROM task_completion_intents_legacy_native");
    db.run("DROP TABLE task_completion_intents_legacy_native");
    db.run("CREATE UNIQUE INDEX idx_task_completion_intent_request ON task_completion_intents(source_type,request_id)");
  });
  db.run(`CREATE TABLE IF NOT EXISTS child_startup_worktree_intents (
    startup_id TEXT NOT NULL, target_path TEXT NOT NULL, branch_name TEXT NOT NULL,
    parent_path TEXT NOT NULL, repository_id TEXT NOT NULL,
    PRIMARY KEY(startup_id,target_path)
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS child_progress_attention (
    owner_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, reason TEXT NOT NULL,
    state TEXT NOT NULL, notice_id TEXT NOT NULL, title TEXT NOT NULL, occurred_at TEXT NOT NULL
  ); CREATE INDEX IF NOT EXISTS child_attention_recent ON child_progress_attention(occurred_at)`);
  db.run(`CREATE TABLE IF NOT EXISTS child_progress_resolved_notices (
    notice_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, resolved_at TEXT NOT NULL
  ); CREATE INDEX IF NOT EXISTS child_resolved_recent ON child_progress_resolved_notices(resolved_at)`);
  runDataMigrationOnce("child-attention-initial-projection-v1",()=>{
    if(selectOne("SELECT 1 FROM sqlite_master WHERE type='table' AND name='coordination_progress_assignments'")) {
      db.run(`UPDATE coordination_progress_assignments SET state_json=json_remove(state_json,'$.state')
        WHERE json_extract(state_json,'$.state') IN ('blocked','needs_attention','waiting_input')`);
    }
  });
  const legacyReceipt = selectOne("SELECT sql FROM sqlite_master WHERE type='table' AND name='child_reclamation_receipts'")?.sql;
  if(legacyReceipt && !legacyReceipt.includes("native_user_id")) db.run("ALTER TABLE child_reclamation_receipts RENAME TO child_reclamation_receipts_legacy");
  db.run(`CREATE TABLE IF NOT EXISTS child_reclamation_receipts (
    task_id TEXT PRIMARY KEY, parent_task_id TEXT NOT NULL, dispatch_id TEXT UNIQUE, native_user_id TEXT,
    session_id TEXT, operation_id TEXT, phase TEXT NOT NULL DEFAULT 'delivery',
    error_message TEXT, completed_at TEXT
  )`);
  if(legacyReceipt && !legacyReceipt.includes("native_user_id")) {
    const columns="task_id,parent_task_id,dispatch_id,session_id,operation_id,phase,error_message,completed_at";
    db.run(`INSERT INTO child_reclamation_receipts(${columns}) SELECT ${columns} FROM child_reclamation_receipts_legacy`);
    db.run("DROP TABLE child_reclamation_receipts_legacy");
  }
  db.run("CREATE INDEX IF NOT EXISTS reclamation_parent_dispatch ON child_reclamation_receipts(parent_task_id,dispatch_id,completed_at)");
  db.run(`CREATE TABLE IF NOT EXISTS child_task_delivery_operations (
    operation_id TEXT PRIMARY KEY, child_task_id TEXT NOT NULL REFERENCES tasks(id),
    parent_task_id TEXT NOT NULL REFERENCES tasks(id), project_id TEXT NOT NULL,
    approval_operation_id TEXT NOT NULL UNIQUE, snapshot_json TEXT NOT NULL,
    actor_json TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'queued', phase TEXT NOT NULL DEFAULT 'code',
    revision INTEGER NOT NULL DEFAULT 1, progress_json TEXT NOT NULL DEFAULT '{}',
    error_code TEXT, error_message TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  ); CREATE INDEX IF NOT EXISTS child_delivery_parent ON child_task_delivery_operations(parent_task_id,created_at);
  CREATE INDEX IF NOT EXISTS child_delivery_active ON child_task_delivery_operations(child_task_id,state);
  CREATE UNIQUE INDEX IF NOT EXISTS child_delivery_single_active ON child_task_delivery_operations(child_task_id)
    WHERE state IN ('queued','running','waiting');
  CREATE INDEX IF NOT EXISTS child_delivery_recoverable ON child_task_delivery_operations(state)
    WHERE state IN ('queued','running','waiting');`);
  installLegacyCoordinationWaits(db);
  initializeConflictAnswerQueue(db,runDataMigrationOnce);
}

// This installer stops at the historical v45 schema. Keep its wait triggers
// bound to the tables just created above even when the runtime uses v49.
// Version 49 replaces the delivery table, claims and triggers together.
function installLegacyCoordinationWaits(db) {
  db.run(`CREATE TABLE IF NOT EXISTS worktree_cleanup_claims(
    repository_id TEXT NOT NULL,worktree_id TEXT NOT NULL,operation_id TEXT NOT NULL UNIQUE REFERENCES child_task_delivery_operations(operation_id) ON DELETE CASCADE,
    PRIMARY KEY(repository_id,worktree_id));
    CREATE TRIGGER IF NOT EXISTS cleanup_claim_release AFTER UPDATE OF state ON child_task_delivery_operations
    WHEN NEW.state IN ('completed','superseded','blocked') BEGIN
      DELETE FROM worktree_cleanup_claims WHERE operation_id=NEW.operation_id;
    END;
    CREATE TABLE IF NOT EXISTS coordination_waits(
    effect_id TEXT PRIMARY KEY REFERENCES outbox_routes(outbox_id) ON DELETE CASCADE,
    owner TEXT NOT NULL, condition TEXT NOT NULL, subject TEXT NOT NULL, resource TEXT NOT NULL);
    CREATE TRIGGER IF NOT EXISTS coordination_child_reclaimed AFTER UPDATE OF completed_at ON child_reclamation_receipts
    WHEN OLD.completed_at IS NULL AND NEW.completed_at IS NOT NULL BEGIN
      DELETE FROM coordination_waits WHERE condition='child_reclaimed' AND subject=NEW.task_id;
    END;
    CREATE INDEX IF NOT EXISTS coordination_wait_subject ON coordination_waits(subject,condition);
    CREATE INDEX IF NOT EXISTS coordination_effect_ready ON coordination_effect_queue(topic,event_type,created_at,outbox_id)
      WHERE status='pending' AND json_extract(payload_json,'$.phase')='pending';
    CREATE TRIGGER IF NOT EXISTS startup_cleanup_wait_changed AFTER UPDATE OF state ON project_session_startup_operations
    WHEN OLD.state <> NEW.state BEGIN DELETE FROM coordination_waits WHERE condition='startup_change' AND subject=OLD.startup_operation_id; END;
    CREATE TRIGGER IF NOT EXISTS startup_cleanup_wait_removed AFTER DELETE ON project_session_startup_operations
    BEGIN DELETE FROM coordination_waits WHERE condition='startup_change' AND subject=OLD.startup_operation_id; END;
    CREATE INDEX IF NOT EXISTS coordination_wait_owner ON coordination_waits(owner);
    CREATE TRIGGER IF NOT EXISTS coordination_wait_ready AFTER DELETE ON coordination_waits BEGIN
      UPDATE event_outbox SET payload_json=json_set(payload_json,'$.phase','pending')
        WHERE outbox_id=OLD.effect_id AND json_extract(payload_json,'$.phase')='waiting';
    END;
    CREATE TRIGGER IF NOT EXISTS coordination_wait_job_deleted AFTER DELETE ON worktree_integration_jobs BEGIN
      DELETE FROM coordination_waits WHERE subject=OLD.id AND condition IN ('job_change','merge_target','worktree_free');
    END;
    CREATE TRIGGER IF NOT EXISTS coordination_wait_job_changed AFTER UPDATE ON worktree_integration_jobs
    WHEN NEW.phase IS NOT OLD.phase OR NEW.status IS NOT OLD.status OR NEW.details_json IS NOT OLD.details_json BEGIN
      DELETE FROM coordination_waits WHERE subject=NEW.id AND (condition='job_change' OR
        (condition IN ('merge_target','worktree_free') AND (NEW.status NOT IN ('queued','running','paused','replanning','cancellation_requested')
          OR (condition='merge_target' AND NOT EXISTS(
            SELECT 1 FROM json_each(NEW.details_json,'$.plan.items') WHERE
            json_extract(value,'$.worktreeId')=json_extract(NEW.details_json,'$.currentWorktreeId') AND json_extract(value,'$.mergeStatus')='conflict'
            AND resource=coalesce(json_extract(NEW.details_json,'$.plan.targetWorktreeId'),json_extract(NEW.details_json,'$.plan.mainWorktreeId'))
            AND coalesce(json_extract(NEW.details_json,'$.plan.operationType'),'')<>'sync'))
          OR (condition='worktree_free' AND resource IS NOT coalesce(json_extract(NEW.details_json,'$.plan.targetWorktreeId'),json_extract(NEW.details_json,'$.plan.mainWorktreeId'))
            AND NOT EXISTS(SELECT 1 FROM json_each(NEW.details_json,'$.plan.items') WHERE json_extract(value,'$.worktreeId')=resource)
            AND NOT EXISTS(SELECT 1 FROM json_each(NEW.details_json,'$.plan.reservedWorktreeIds') WHERE value=resource)
            AND NOT EXISTS(SELECT 1 FROM json_each(NEW.details_json,'$.dispatchSafety.blockedWorktreeIds') WHERE value=resource)))));
    END;
    CREATE INDEX IF NOT EXISTS coordination_cleanup_lease ON coordination_effect_queue(
      json_extract(payload_json,'$.hostId'),json_extract(payload_json,'$.leaseUntil'))
      WHERE status='pending' AND event_type='child.delivery' AND json_extract(payload_json,'$.phase')='executing';
    DROP TRIGGER IF EXISTS coordination_wait_delivery_revision;
    CREATE TRIGGER coordination_wait_delivery_revision AFTER UPDATE OF state ON child_task_delivery_operations
    WHEN NEW.state <> OLD.state AND NEW.state <> 'waiting' BEGIN
      UPDATE event_outbox SET status='published',published_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),
        payload_json=json_set(payload_json,'$.phase','completed')
        WHERE outbox_id IN(SELECT effect_id FROM coordination_waits WHERE owner=OLD.operation_id);
      DELETE FROM coordination_waits WHERE owner=OLD.operation_id;
    END;`);
  // These are invalidations. The owner rechecks current facts before deleting.
  // Releasing one indexed subscription also makes the continuation durable.
  for (const [table,key,columns] of [
    ["sessions","id","status,raw_json,deleted_at"], ["session_turns","session_id","execution_status"],
    ["message_deliveries","session_id","status,session_id"], ["agent_operations","session_id","status,session_id"],
    ["logical_sessions","logical_session_id","legacy_session_id,active_workspace_id"]
  ]) {
    for (const [event,records] of [["INSERT",["NEW"]],["DELETE",["OLD"]],[`UPDATE OF ${columns}`,["OLD","NEW"]]]) {
      const keys = records.flatMap(row => table === "logical_sessions"
        ? [row+".logical_session_id",row+".legacy_session_id"] : [row+"."+key]);
      db.run(`CREATE TRIGGER IF NOT EXISTS resource_idle_${table}_${event.split(" ")[0]}
        AFTER ${event} ON ${table} BEGIN DELETE FROM coordination_waits
        WHERE condition='session_idle' AND subject IN (${keys.join(",")}); END`);
    }
  }
}
