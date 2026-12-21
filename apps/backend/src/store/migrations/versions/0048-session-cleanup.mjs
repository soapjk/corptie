// New stores and existing v47 stores run the same migration. Preserve requests
// from development stores that already have the original unversioned table.
export function apply(db) {
  db.run(`CREATE TABLE IF NOT EXISTS session_cleanup_items(
      actor_id TEXT NOT NULL, request_id TEXT NOT NULL, project_id TEXT NOT NULL,
      task_id TEXT NOT NULL, logical_id TEXT NOT NULL, stamp TEXT NOT NULL,
      reason TEXT, operation_id TEXT, completed_at TEXT,
      PRIMARY KEY(actor_id,request_id,task_id)
    ) WITHOUT ROWID;`);
  if (!db.get("SELECT 1 FROM pragma_table_info('session_cleanup_items') WHERE name='completed_at'")) {
    db.run("ALTER TABLE session_cleanup_items ADD COLUMN completed_at TEXT");
    db.run(`UPDATE session_cleanup_items SET completed_at=? WHERE reason IS NOT NULL OR EXISTS (
      SELECT 1 FROM task_deletion_operations o WHERE o.operation_id=session_cleanup_items.operation_id
      AND o.state IN ('succeeded','failed'))`, [new Date().toISOString()]);
  }
  db.run(`CREATE INDEX IF NOT EXISTS idx_session_cleanup_pending ON session_cleanup_items(actor_id,request_id)
      WHERE operation_id IS NULL AND reason IS NULL;
    CREATE UNIQUE INDEX idx_session_cleanup_operation ON session_cleanup_items(operation_id)
      WHERE operation_id IS NOT NULL;
    CREATE INDEX idx_session_cleanup_completed ON session_cleanup_items(completed_at)
      WHERE completed_at IS NOT NULL;
    CREATE TRIGGER session_cleanup_receipt_state AFTER UPDATE OF state ON task_deletion_operations
      WHEN NEW.state<>OLD.state AND (NEW.state IN ('succeeded','failed') OR OLD.state='failed')
        AND json_extract(NEW.input_json,'$.quickCleanup')=1
      BEGIN
        UPDATE session_cleanup_items SET completed_at=CASE WHEN NEW.state IN ('succeeded','failed')
          THEN NEW.updated_at ELSE NULL END WHERE operation_id=NEW.operation_id;
      END;`);
}

export function verify(db) {
  return Boolean(db.get("SELECT 1 FROM pragma_table_info('session_cleanup_items') WHERE name='completed_at'")
    && db.get("SELECT 1 FROM pragma_index_info('idx_session_cleanup_operation') WHERE name='operation_id'")
    && db.get("SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name='session_cleanup_receipt_state'"));
}
