import {initializeCoordinationWaits,initializeConflictAnswerQueue} from "../coordinationWaits.mjs";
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
  initializeCoordinationWaits(db);
  initializeConflictAnswerQueue(db,runDataMigrationOnce);
}
