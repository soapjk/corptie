export function migrateSessionAssociationGuards({ db, runDataMigrationOnce }) {
    db.run(`UPDATE sessions SET agent_id = (
        SELECT bindings.agent_id FROM agent_sessions bindings
        WHERE bindings.session_id = sessions.id
        ORDER BY bindings.bound_at DESC LIMIT 1
      ) WHERE agent_id IS NULL OR TRIM(agent_id) = ''`);
    db.run(`UPDATE sessions SET session_kind = 'worker'
      WHERE task_id IS NOT NULL AND TRIM(task_id) <> ''
        AND (session_kind IS NULL OR TRIM(session_kind) = ''
          OR session_kind NOT IN ('assistantChat', 'projectChat', 'worker'))`);
    db.run(`UPDATE sessions SET session_kind = 'projectChat'
      WHERE project_id IS NOT NULL AND TRIM(project_id) <> ''
        AND (task_id IS NULL OR TRIM(task_id) = '')
        AND (session_kind IS NULL OR TRIM(session_kind) = ''
          OR session_kind NOT IN ('assistantChat', 'projectChat', 'worker'))`);
    // Project discussion is a one-to-one association. Preserve the oldest
    // discussion as canonical and retain historical duplicates as ordinary,
    // unbound chats before installing the durable uniqueness guard.
    db.run(`UPDATE sessions AS duplicate
      SET project_id = NULL, session_kind = 'assistantChat'
      WHERE duplicate.session_kind = 'projectChat'
        AND duplicate.deleted_at IS NULL
        AND duplicate.project_id IS NOT NULL
        AND TRIM(duplicate.project_id) <> ''
        AND EXISTS (
          SELECT 1 FROM sessions AS canonical
          WHERE canonical.session_kind = 'projectChat'
            AND canonical.deleted_at IS NULL
            AND canonical.project_id = duplicate.project_id
            AND (
              canonical.created_at < duplicate.created_at
              OR (canonical.created_at = duplicate.created_at AND canonical.id < duplicate.id)
            )
        )`);
    runDataMigrationOnce("sessions-active-work-chat-index-v1", () => {
      db.run("DROP INDEX IF EXISTS idx_sessions_project_chat");
      db.run(`CREATE UNIQUE INDEX idx_sessions_project_chat
        ON sessions(project_id)
        WHERE session_kind = 'projectChat'
          AND project_id IS NOT NULL
          AND deleted_at IS NULL`);
    });
    db.run(`UPDATE sessions SET session_kind = 'assistantChat'
      WHERE (session_kind IS NULL OR TRIM(session_kind) = ''
          OR session_kind NOT IN ('assistantChat', 'projectChat', 'worker'))
        AND task_id IS NULL AND project_id IS NULL`);
    db.run(`UPDATE sessions SET session_kind = 'legacy'
      WHERE session_kind IS NULL OR TRIM(session_kind) = ''
        OR session_kind NOT IN ('assistantChat', 'projectChat', 'worker', 'legacy')`);
    db.run("DROP TRIGGER IF EXISTS sessions_worker_association_update_guard");
    db.run("DROP TRIGGER IF EXISTS sessions_project_chat_association_insert_guard");
    db.run("DROP TRIGGER IF EXISTS sessions_project_chat_association_update_guard");
    db.run(`CREATE TRIGGER sessions_worker_association_update_guard
      BEFORE UPDATE OF session_kind, project_id, task_id ON sessions
      WHEN NEW.session_kind = 'worker' AND (
        OLD.session_kind IS NOT NEW.session_kind
        OR OLD.project_id IS NOT NEW.project_id
        OR OLD.task_id IS NOT NEW.task_id
      )
      BEGIN
        SELECT CASE
          WHEN NEW.project_id IS NULL OR TRIM(NEW.project_id) = ''
            OR NEW.task_id IS NULL OR TRIM(NEW.task_id) = ''
          THEN RAISE(ABORT, 'WORKER_SESSION_ASSOCIATION_REQUIRED')
          WHEN NOT EXISTS (
            SELECT 1 FROM tasks wi
            JOIN projects o ON o.id = wi.project_id
            WHERE wi.id = NEW.task_id AND wi.project_id = NEW.project_id
          )
          THEN RAISE(ABORT, 'SESSION_TASK_PROJECT_MISMATCH')
        END;
      END`);
    db.run(`CREATE TRIGGER sessions_project_chat_association_insert_guard
      BEFORE INSERT ON sessions
      WHEN NEW.session_kind = 'projectChat'
      BEGIN
        SELECT CASE
          WHEN NEW.project_id IS NULL OR TRIM(NEW.project_id) = '' OR NEW.task_id IS NOT NULL
          THEN RAISE(ABORT, 'PROJECT_CHAT_ASSOCIATION_INVALID')
          WHEN NOT EXISTS (SELECT 1 FROM projects WHERE id = NEW.project_id)
          THEN RAISE(ABORT, 'PROJECT_CHAT_PROJECT_NOT_FOUND')
        END;
      END`);
    db.run(`CREATE TRIGGER sessions_project_chat_association_update_guard
      BEFORE UPDATE OF session_kind, project_id, task_id ON sessions
      WHEN NEW.session_kind = 'projectChat'
      BEGIN
        SELECT CASE
          WHEN NEW.project_id IS NULL OR TRIM(NEW.project_id) = '' OR NEW.task_id IS NOT NULL
          THEN RAISE(ABORT, 'PROJECT_CHAT_ASSOCIATION_INVALID')
          WHEN NOT EXISTS (SELECT 1 FROM projects WHERE id = NEW.project_id)
          THEN RAISE(ABORT, 'PROJECT_CHAT_PROJECT_NOT_FOUND')
        END;
      END`);
}

// Install only after the logical owner columns exist. A Provider projection
// alone cannot create a Worker or choose its Work.
export function installWorkerOwnerGuard(db) {
    db.run("DROP TRIGGER IF EXISTS sessions_worker_association_insert_guard");
    db.run(`CREATE TRIGGER sessions_worker_association_insert_guard
      BEFORE INSERT ON sessions
      WHEN NEW.session_kind = 'worker' AND NOT (
        NEW.task_id IS NULL AND EXISTS (
          SELECT 1 FROM logical_sessions l JOIN projects p ON p.id=l.project_id
          WHERE l.logical_session_id=NEW.id AND l.legacy_session_id=NEW.id AND l.resource_id=NEW.id
            AND l.project_id=NEW.project_id AND l.session_kind='worker' AND l.deleted_at IS NULL
            AND l.role_id IS NEW.agent_id AND p.status='active'
        )
      )
      BEGIN
        SELECT CASE
          WHEN NEW.project_id IS NULL OR TRIM(NEW.project_id) = ''
            OR NEW.task_id IS NULL OR TRIM(NEW.task_id) = ''
          THEN RAISE(ABORT, 'WORKER_SESSION_ASSOCIATION_REQUIRED')
          WHEN NOT EXISTS (
            SELECT 1 FROM tasks wi
            JOIN projects o ON o.id = wi.project_id
            WHERE wi.id = NEW.task_id AND wi.project_id = NEW.project_id
          )
          THEN RAISE(ABORT, 'SESSION_TASK_PROJECT_MISMATCH')
        END;
      END`);
}
