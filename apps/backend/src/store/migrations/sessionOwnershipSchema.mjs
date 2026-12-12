// Explicit maintenance-window migration only. Do not install from normal startup:
// consumers must switch together, after adjudication and a verified backup.
export function installSessionOwnershipSchema(db) {
  const columns = new Set(db.prepare('PRAGMA table_info(logical_sessions)').all().map(row => row.name));
  for (const [name, definition] of Object.entries({
    resource_id: 'TEXT', historical_task_id: 'TEXT', historical_parent_task_id: 'TEXT',
    project_id: 'TEXT', title: "TEXT NOT NULL DEFAULT ''",
    lifecycle_state: "TEXT NOT NULL DEFAULT 'in_progress'",
    parent_logical_session_id: 'TEXT', session_kind: "TEXT NOT NULL DEFAULT 'assistantChat'",
    priority: "TEXT NOT NULL DEFAULT 'medium'", role_id: 'TEXT',
    ownership_revision: 'INTEGER NOT NULL DEFAULT 1',
    auto_title_enabled: 'INTEGER NOT NULL DEFAULT 1', coordination_enabled: 'INTEGER NOT NULL DEFAULT 0'
  })) {
    if (!columns.has(name)) db.exec(`ALTER TABLE logical_sessions ADD COLUMN ${name} ${definition}`);
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_ownership_migration (
      source_table TEXT NOT NULL, source_id TEXT NOT NULL,
      target_logical_session_id TEXT, rule TEXT NOT NULL,
      evidence_json TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','applied','ambiguous')),
      updated_at TEXT NOT NULL, PRIMARY KEY(source_table,source_id)
    );
    CREATE TABLE IF NOT EXISTS legacy_session_resolution (
      source_kind TEXT NOT NULL CHECK(source_kind IN ('task','session')),
      source_id TEXT NOT NULL, logical_session_id TEXT NOT NULL,
      rule TEXT NOT NULL, PRIMARY KEY(source_kind,source_id,logical_session_id)
    );
    CREATE INDEX IF NOT EXISTS idx_session_ownership_pending
      ON session_ownership_migration(state,source_table,source_id);
    CREATE INDEX IF NOT EXISTS idx_logical_session_project
      ON logical_sessions(project_id,archived,updated_at,logical_session_id);
    CREATE INDEX IF NOT EXISTS idx_logical_session_resource
      ON logical_sessions(resource_id,project_id,session_kind);
    CREATE INDEX IF NOT EXISTS idx_logical_session_hierarchy
      ON logical_sessions(project_id,parent_logical_session_id,logical_session_id) WHERE deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_logical_session_parent
      ON logical_sessions(parent_logical_session_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_logical_project_discussion
      ON logical_sessions(project_id) WHERE session_kind='projectChat' AND deleted_at IS NULL AND resource_id IS NOT NULL;
  `);
  for (const event of ['INSERT', 'UPDATE']) {
    db.exec(`DROP TRIGGER IF EXISTS logical_session_parent_${event.toLowerCase()};
      CREATE TRIGGER logical_session_parent_${event.toLowerCase()}
      BEFORE ${event} ON logical_sessions BEGIN
      SELECT CASE WHEN NEW.parent_logical_session_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM logical_sessions p WHERE p.logical_session_id=NEW.parent_logical_session_id
        AND NEW.session_kind='worker' AND p.session_kind='worker' AND NEW.project_id IS NOT NULL
        AND p.project_id=NEW.project_id AND p.deleted_at IS NULL
      ) THEN RAISE(ABORT,'SESSION_PARENT_PROJECT_MISMATCH') END;
      SELECT CASE WHEN EXISTS (
        WITH RECURSIVE ancestors(id) AS (
          SELECT NEW.parent_logical_session_id UNION
          SELECT p.parent_logical_session_id FROM logical_sessions p JOIN ancestors a ON p.logical_session_id=a.id
        ) SELECT 1 FROM ancestors WHERE id=NEW.logical_session_id
      ) THEN RAISE(ABORT,'SESSION_PARENT_CYCLE') END;
      SELECT CASE WHEN EXISTS (SELECT 1 FROM logical_sessions child
        WHERE child.parent_logical_session_id=NEW.logical_session_id AND child.project_id IS NOT NEW.project_id
      ) THEN RAISE(ABORT,'SESSION_CHILD_PROJECT_MISMATCH') END;
      SELECT CASE WHEN NEW.session_kind='projectChat' AND NEW.project_id IS NULL
        THEN RAISE(ABORT,'PROJECT_CHAT_PROJECT_REQUIRED') END;
    END`);
  }
  db.exec(`CREATE TRIGGER IF NOT EXISTS logical_session_metadata_projection
    AFTER UPDATE OF title,archived,pinned ON logical_sessions
    WHEN NEW.lifecycle_state IS NOT NULL
    BEGIN UPDATE sessions SET title=NEW.title,archived=NEW.archived,pinned=NEW.pinned,updated_at=NEW.updated_at
      WHERE id=NEW.legacy_session_id AND (title IS NOT NEW.title OR archived IS NOT NEW.archived OR pinned IS NOT NEW.pinned);
    END`);
}
