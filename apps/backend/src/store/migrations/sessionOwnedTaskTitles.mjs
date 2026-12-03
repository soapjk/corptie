// Only replay a continuous sequence of summary renames from the actual Session
// title. Unrelated Worker history and ambiguous manual names stay untouched.
export function migrateSessionOwnedTaskTitles({ db, selectAll }) {
  db.run('ALTER TABLE project_session_startup_operations ADD COLUMN reserved_session_id TEXT');
  db.run('ALTER TABLE execution_spaces ADD COLUMN reserved_session_id TEXT');
  db.run(`CREATE TABLE task_title_migration_audit(
    task_id TEXT PRIMARY KEY, session_id TEXT, former_task_title TEXT NOT NULL,
    former_session_title TEXT, chosen_title TEXT, reason TEXT NOT NULL)`);
  db.run(`CREATE TABLE task_start_title_inputs(
    task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
    requested_title TEXT NOT NULL)`);
  db.run(`CREATE TABLE task_start_sessions(task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL UNIQUE REFERENCES sessions(id))`);
  const rows = selectAll(`SELECT t.id,t.title,s.id session_id,s.title session_title
    FROM tasks t LEFT JOIN sessions s ON s.id=t.current_session_id AND s.task_id=t.id AND s.deleted_at IS NULL
    WHERE s.id IS NULL OR s.title<>t.title`);
  for (const row of rows) {
    let chosen = row.session_title;
    let reason = 'preserved_session';
    if (!row.session_id) {
      reason = 'no_current_session';
      db.run('INSERT INTO task_start_title_inputs VALUES (?,?)', [row.id, row.title]);
    } else {
      const changes = selectAll(`SELECT json_extract(content_json,'$.titleChange.from') old_title,
        json_extract(content_json,'$.titleChange.to') new_title FROM task_summary_versions
        WHERE task_id=? AND json_extract(content_json,'$.basis.sessionID')=?
        AND json_type(content_json,'$.titleChange')='object' ORDER BY generation`, [row.id,row.session_id]);
      let candidate = chosen;
      for (const change of changes) candidate = change.old_title === candidate ? change.new_title : chosen;
      if (candidate === row.title) {
        chosen = candidate;
        reason = 'summary_rename';
        db.run('UPDATE sessions SET title=? WHERE id=?', [chosen,row.session_id]);
      }
    }
    db.run('INSERT INTO task_title_migration_audit VALUES (?,?,?,?,?,?)',
      [row.id,row.session_id,row.title,row.session_title,chosen,reason]);
  }
  db.run("ALTER TABLE sessions ADD COLUMN title_revision INTEGER NOT NULL DEFAULT 0");
  db.run(`CREATE TRIGGER session_title_revision AFTER UPDATE OF title ON sessions WHEN NEW.title IS NOT OLD.title
    BEGIN UPDATE sessions SET title_revision=title_revision+1 WHERE id=NEW.id; END`);
  db.run('DROP TRIGGER IF EXISTS outline_tasks_UPDATE');
  db.run('ALTER TABLE tasks DROP COLUMN title');
  // Read-only compatibility projection for task inspectors and older clients.
  // A creation input is consumed once a Worker is attached.
  db.run(`CREATE VIEW task_presentation AS SELECT t.*,COALESCE(s.title,p.title,i.requested_title,t.id) AS title,
    COALESCE(s.id,p.id) AS title_session_id
    FROM tasks t LEFT JOIN sessions s ON s.id=t.current_session_id AND s.task_id=t.id AND s.deleted_at IS NULL
    LEFT JOIN task_start_sessions r ON r.task_id=t.id
    LEFT JOIN sessions p ON p.id=r.session_id AND p.deleted_at IS NULL
    LEFT JOIN task_start_title_inputs i ON i.task_id=t.id`);
  db.run(`CREATE TRIGGER consume_task_start_title AFTER UPDATE OF current_session_id ON tasks
    WHEN NEW.current_session_id IS NOT NULL BEGIN
      DELETE FROM task_start_title_inputs WHERE task_id=NEW.id;
      DELETE FROM task_start_sessions WHERE task_id=NEW.id;
    END`);
}
