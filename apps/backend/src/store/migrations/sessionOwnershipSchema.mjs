import { assertSessionIdentityInstalled } from "../sessionOwnershipMigration.mjs";

// The maintenance surface no longer installs additive ownership columns.
export function installSessionOwnershipSchema(db) {
  assertSessionIdentityInstalled(db);
}

// These constraints apply to new edges even on databases that have not
// undergone the offline historical ownership conversion. Do not infer an edge
// from a Provider thread or rewrite any historical row here.
export function installSessionHierarchyGuards(execute) {
  execute(`
    CREATE INDEX IF NOT EXISTS idx_logical_session_parent ON logical_sessions(parent_logical_session_id);
    CREATE INDEX IF NOT EXISTS idx_session_hierarchy_page
      ON logical_sessions(project_id,parent_logical_session_id,logical_session_id) WHERE deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_session_project_page
      ON logical_sessions(project_id,logical_session_id) WHERE deleted_at IS NULL;
    CREATE TRIGGER IF NOT EXISTS logical_session_identity_immutable
      BEFORE UPDATE OF logical_session_id ON logical_sessions WHEN OLD.logical_session_id IS NOT NEW.logical_session_id
      BEGIN SELECT RAISE(ABORT,'SESSION_ID_IMMUTABLE'); END;
    CREATE TRIGGER IF NOT EXISTS logical_session_parent_delete
      BEFORE DELETE ON logical_sessions WHEN EXISTS(SELECT 1 FROM logical_sessions child
        WHERE child.parent_logical_session_id=OLD.logical_session_id AND child.deleted_at IS NULL)
      BEGIN SELECT RAISE(ABORT,'SESSION_CHILDREN_EXIST'); END;
    CREATE TRIGGER IF NOT EXISTS logical_session_parent_retire
      BEFORE UPDATE OF deleted_at ON logical_sessions
      WHEN NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL AND EXISTS(SELECT 1 FROM logical_sessions child
        WHERE child.parent_logical_session_id=OLD.logical_session_id AND child.deleted_at IS NULL)
      BEGIN SELECT RAISE(ABORT,'SESSION_CHILDREN_EXIST'); END;`);
  for (const event of ['INSERT', 'UPDATE']) {
    const operation = event === 'INSERT' ? event : 'UPDATE OF project_id,parent_logical_session_id,session_kind';
    execute(`DROP TRIGGER IF EXISTS logical_session_parent_${event.toLowerCase()};
      CREATE TRIGGER IF NOT EXISTS logical_session_parent_${event.toLowerCase()}_v2
      BEFORE ${operation} ON logical_sessions BEGIN
      SELECT CASE WHEN NEW.parent_logical_session_id=NEW.logical_session_id
        THEN RAISE(ABORT,'SESSION_PARENT_CYCLE') END;
      SELECT CASE WHEN NEW.parent_logical_session_id IS NOT NULL AND NEW.session_kind IS NOT 'worker'
        THEN RAISE(ABORT,'SESSION_PARENT_KIND_INVALID') END;
      SELECT CASE WHEN NEW.parent_logical_session_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM logical_sessions p WHERE p.logical_session_id=NEW.parent_logical_session_id
        AND p.project_id=NEW.project_id AND p.deleted_at IS NULL AND p.session_kind='worker'
      ) THEN RAISE(ABORT,'SESSION_PARENT_PROJECT_MISMATCH') END;
      SELECT CASE WHEN EXISTS (
        WITH RECURSIVE ancestors(id) AS (
          SELECT NEW.parent_logical_session_id UNION
          SELECT p.parent_logical_session_id FROM logical_sessions p JOIN ancestors a ON p.logical_session_id=a.id
        ) SELECT 1 FROM ancestors WHERE id=NEW.logical_session_id
      ) THEN RAISE(ABORT,'SESSION_PARENT_CYCLE') END;
      SELECT CASE WHEN EXISTS (SELECT 1 FROM logical_sessions child
        WHERE child.parent_logical_session_id=NEW.logical_session_id AND child.deleted_at IS NULL
          AND (child.project_id IS NOT NEW.project_id OR NEW.session_kind IS NOT 'worker')
      ) THEN RAISE(ABORT,'SESSION_CHILD_PROJECT_MISMATCH') END;
      SELECT CASE WHEN NEW.session_kind='projectChat' AND NEW.project_id IS NULL
        THEN RAISE(ABORT,'PROJECT_CHAT_PROJECT_REQUIRED') END;
    END`);
  }
  execute(`CREATE TRIGGER IF NOT EXISTS logical_session_metadata_projection
    AFTER UPDATE OF title,archived,pinned ON logical_sessions
    WHEN NEW.lifecycle_state IS NOT NULL AND NEW.title IS NOT NULL
    BEGIN UPDATE sessions SET title=CASE WHEN OLD.title IS NOT NEW.title THEN NEW.title ELSE title END,
        archived=CASE WHEN OLD.archived IS NOT NEW.archived THEN NEW.archived ELSE archived END,
        pinned=CASE WHEN OLD.pinned IS NOT NEW.pinned THEN NEW.pinned ELSE pinned END, updated_at=NEW.updated_at
      WHERE id=NEW.legacy_session_id AND ((OLD.title IS NOT NEW.title AND title IS NOT NEW.title)
        OR (OLD.archived IS NOT NEW.archived AND archived IS NOT NEW.archived)
        OR (OLD.pinned IS NOT NEW.pinned AND pinned IS NOT NEW.pinned));
    END`);
}
