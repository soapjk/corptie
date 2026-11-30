// Changes refer to materialized objects. A reader resolves the entire bounded
// interval at a single SQLite high-water mark, never a partial historical page.
export function ensureSessionSyncJournal(db) {
  db.run(`
    CREATE TABLE IF NOT EXISTS session_sync_changes (
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL,
      kind TEXT NOT NULL,
      object_id TEXT NOT NULL,
      binding_id TEXT,
      PRIMARY KEY(session_id, revision)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS session_sync_summary_changes (
      project_id TEXT NOT NULL, revision INTEGER NOT NULL, session_id TEXT NOT NULL,
      PRIMARY KEY(project_id, revision)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS session_sync_project_sessions ON sessions(project_id, id) WHERE deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS session_sync_recent_turns ON session_turns(session_id, updated_at DESC);
  `);
  // The state log already observes read receipts, final messages and turn status.
  // Moving or removing a Session also invalidates its former project's scope.
  const summaryTriggers = [
    ["summary", "AFTER INSERT ON state_change_log", "(SELECT project_id FROM sessions WHERE id=NEW.entity_id)",
      "NEW.entity_id", "NEW.entity_type='session'"],
    ["summary_move", "AFTER UPDATE OF project_id ON sessions", "OLD.project_id", "OLD.id", "OLD.project_id IS NOT NEW.project_id"],
    ["summary_delete", "AFTER DELETE ON sessions", "OLD.project_id", "OLD.id", "1"]
  ];
  for (const [name, event, project, session, condition] of summaryTriggers) {
    db.run(`CREATE TRIGGER IF NOT EXISTS session_sync_${name} ${event}
      WHEN (${condition}) AND ${project} IS NOT NULL BEGIN
      INSERT INTO session_sync_summary_changes(project_id,revision,session_id)
      SELECT ${project},COALESCE(MAX(revision),0)+1,${session} FROM session_sync_summary_changes WHERE project_id=${project};
      DELETE FROM session_sync_summary_changes WHERE project_id=${project} AND revision <=
        (SELECT MAX(revision)-512 FROM session_sync_summary_changes WHERE project_id=${project});
    END`);
  }
  const triggers = [
    ["item", "AFTER INSERT ON session_timeline_change_log", "NEW.item_id", "NULL", ""],
    ["turn_insert", "AFTER INSERT ON session_turns", "NEW.turn_id", "NEW.binding_id", ""],
    ["turn_delete", "AFTER DELETE ON session_turns", "OLD.turn_id", "OLD.binding_id",
      "WHEN EXISTS(SELECT 1 FROM sessions WHERE id=OLD.session_id)"],
    ["turn_update", "AFTER UPDATE ON session_turns", "NEW.turn_id", "NEW.binding_id",
      "WHEN NEW.execution_status IS NOT OLD.execution_status OR NEW.final_item_id IS NOT OLD.final_item_id OR NEW.failure_json IS NOT OLD.failure_json"]
  ];
  for (const [name, event, object, binding, condition] of triggers) {
    const session = name === "turn_delete" ? "OLD.session_id" : "NEW.session_id";
    db.run(`CREATE TRIGGER IF NOT EXISTS session_sync_${name} ${event} ${condition} BEGIN
      INSERT INTO session_sync_changes(session_id, revision, kind, object_id, binding_id)
      SELECT ${session}, COALESCE(MAX(revision), 0) + 1, '${name === "item" ? "item" : "turn"}', ${object}, ${binding}
      FROM session_sync_changes WHERE session_id = ${session};
      DELETE FROM session_sync_changes WHERE session_id = ${session} AND revision <=
        (SELECT MAX(revision)-512 FROM session_sync_changes WHERE session_id = ${session});
    END`);
  }
}
