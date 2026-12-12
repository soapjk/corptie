// A work resource is an extension of a worker Session. Its key survives
// provider replacement and is still referenced by approvals, operations,
// Worktrees and receipts. It is not a logical ID or a historical lookup.
export function installSessionWork(db) {
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='client_command_receipts'").get()) {
    db.exec(`CREATE INDEX IF NOT EXISTS session_creation_receipt ON client_command_receipts(device_id,json_extract(result_json,'$.taskId'))
      WHERE kind='create_task'`);
  }
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='execution_spaces'").get()) {
    db.exec(`ALTER TABLE execution_spaces ADD COLUMN session_retry_json TEXT;
      CREATE INDEX session_work_startup ON execution_spaces(task_id,strategy)`);
  }
  // SQLite retargets existing foreign keys, indexes, triggers and views in
  // place. Keep an immutable, independent copy of the legacy rows for audit.
  db.exec(`
    ALTER TABLE tasks RENAME TO session_work;
    CREATE INDEX IF NOT EXISTS session_creation_origin ON task_creation_origins(origin_type,operation_id);

    CREATE TABLE tasks AS SELECT * FROM session_work;
    CREATE UNIQUE INDEX legacy_task_resource ON tasks(id);
    ALTER TABLE session_work ADD COLUMN owner_logical_session_id TEXT;
    ALTER TABLE session_work ADD COLUMN owner_product_session_id TEXT;
    CREATE UNIQUE INDEX session_work_product ON session_work(owner_product_session_id);
    CREATE UNIQUE INDEX session_work_owner ON session_work(owner_logical_session_id);
    UPDATE session_work SET owner_logical_session_id=(
      SELECT l.logical_session_id FROM logical_sessions l
      WHERE l.resource_id=session_work.id AND l.session_kind='worker' AND l.deleted_at IS NULL
        AND l.project_id=session_work.project_id
    ) WHERE COALESCE(deletion_status,'')<>'deleted';

    UPDATE session_work SET owner_product_session_id=(SELECT legacy_session_id FROM logical_sessions
      WHERE logical_session_id=session_work.owner_logical_session_id) WHERE owner_logical_session_id IS NOT NULL;

    -- This content-free resource edge survives erasure so deletion retries
    -- can still apply the exact selected Artifact disposition.
    CREATE TRIGGER session_work_product_immutable BEFORE UPDATE OF owner_product_session_id ON session_work
      WHEN OLD.owner_product_session_id IS NOT NULL AND NEW.owner_product_session_id IS NOT OLD.owner_product_session_id
      BEGIN SELECT RAISE(ABORT,'SESSION_WORK_BINDING_CONFLICT'); END;
    CREATE TRIGGER session_work_insert_guard BEFORE INSERT ON session_work BEGIN
      SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM logical_sessions l
        WHERE l.logical_session_id=NEW.owner_logical_session_id AND l.resource_id=NEW.id
        AND l.project_id=NEW.project_id AND l.session_kind='worker' AND l.deleted_at IS NULL
        AND l.parent_logical_session_id IS (SELECT owner_logical_session_id FROM session_work WHERE id=NEW.parent_task_id))
        THEN RAISE(ABORT,'SESSION_WORK_OWNER_REQUIRED') END;
    END;
    CREATE TRIGGER session_work_identity BEFORE UPDATE OF id,owner_logical_session_id,project_id,parent_task_id ON session_work
      WHEN NEW.id IS NOT OLD.id OR NEW.owner_logical_session_id IS NOT OLD.owner_logical_session_id
        OR NEW.project_id IS NOT OLD.project_id OR NEW.parent_task_id IS NOT OLD.parent_task_id
      BEGIN SELECT RAISE(ABORT,'SESSION_WORK_IDENTITY_IMMUTABLE'); END;
    CREATE TRIGGER session_work_owner_identity BEFORE UPDATE OF resource_id,project_id,parent_logical_session_id,session_kind ON logical_sessions
      WHEN OLD.session_kind='worker' AND (NEW.resource_id IS NOT OLD.resource_id OR NEW.project_id IS NOT OLD.project_id
        OR NEW.parent_logical_session_id IS NOT OLD.parent_logical_session_id OR NEW.session_kind IS NOT OLD.session_kind)
      BEGIN SELECT RAISE(ABORT,'SESSION_WORK_IDENTITY_IMMUTABLE'); END;

    CREATE TRIGGER session_work_attach BEFORE INSERT ON sessions WHEN NEW.session_kind='worker' BEGIN
      SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM session_work w JOIN logical_sessions l
        ON l.logical_session_id=w.owner_logical_session_id WHERE w.id=NEW.task_id
        AND w.project_id=NEW.project_id AND l.deleted_at IS NULL AND COALESCE(w.deletion_status,'')=''
        AND (l.legacy_session_id IS NULL OR l.legacy_session_id=NEW.id))
        THEN RAISE(ABORT,'SESSION_WORK_BINDING_CONFLICT') END;
    END;
    CREATE TRIGGER session_work_bind AFTER INSERT ON sessions WHEN NEW.session_kind='worker' BEGIN
      UPDATE session_work SET owner_product_session_id=NEW.id WHERE id=NEW.task_id AND owner_product_session_id IS NULL;
      UPDATE logical_sessions SET legacy_session_id=NEW.id,title=NEW.title,updated_at=NEW.updated_at
        WHERE logical_session_id=(SELECT owner_logical_session_id FROM session_work WHERE id=NEW.task_id);
    END;
    CREATE TRIGGER session_work_no_reassignment BEFORE UPDATE OF task_id,project_id,session_kind ON sessions
      WHEN (OLD.session_kind='worker' OR NEW.session_kind='worker') AND
        (OLD.task_id IS NOT NEW.task_id OR OLD.project_id IS NOT NEW.project_id OR OLD.session_kind IS NOT NEW.session_kind)
      BEGIN SELECT RAISE(ABORT,'SESSION_WORK_BINDING_CONFLICT'); END;
    CREATE TRIGGER session_work_current BEFORE UPDATE OF current_session_id ON session_work
      WHEN NEW.current_session_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM logical_sessions
        WHERE logical_session_id=NEW.owner_logical_session_id AND legacy_session_id=NEW.current_session_id AND deleted_at IS NULL)
      BEGIN SELECT RAISE(ABORT,'SESSION_WORK_BINDING_CONFLICT'); END;

    -- Resource services already perform conditional lifecycle claims. Mirror
    -- only changed fields in their transaction, never in a second writer.
    CREATE TRIGGER session_work_lifecycle AFTER UPDATE OF lifecycle_state,priority,archived,
      main_agent_id,auto_title_enabled,coordination_enabled,deletion_status ON session_work BEGIN
      UPDATE logical_sessions SET lifecycle_state=NEW.lifecycle_state,priority=NEW.priority,
        role_id=NEW.main_agent_id,archived=NEW.archived,auto_title_enabled=NEW.auto_title_enabled,
        coordination_enabled=NEW.coordination_enabled,updated_at=NEW.updated_at,
        ownership_revision=ownership_revision+1,
        deleted_at=CASE WHEN NEW.deletion_status='deleted' THEN COALESCE(deleted_at,NEW.updated_at) ELSE deleted_at END
        WHERE logical_session_id=NEW.owner_logical_session_id AND (lifecycle_state IS NOT NEW.lifecycle_state
          OR priority IS NOT NEW.priority OR role_id IS NOT NEW.main_agent_id OR archived IS NOT NEW.archived
          OR auto_title_enabled IS NOT NEW.auto_title_enabled OR coordination_enabled IS NOT NEW.coordination_enabled
          OR (NEW.deletion_status='deleted' AND deleted_at IS NULL));
    END;
    CREATE TRIGGER session_owner_work_projection AFTER UPDATE OF lifecycle_state,priority,archived,role_id,
      auto_title_enabled,coordination_enabled ON logical_sessions WHEN NEW.session_kind='worker' BEGIN
      UPDATE session_work SET lifecycle_state=NEW.lifecycle_state,priority=NEW.priority,main_agent_id=NEW.role_id,
        archived=NEW.archived,auto_title_enabled=NEW.auto_title_enabled,coordination_enabled=NEW.coordination_enabled,
        resource_version=resource_version+1,updated_at=NEW.updated_at
        WHERE owner_logical_session_id=NEW.logical_session_id AND COALESCE(deletion_status,'')=''
          AND (lifecycle_state IS NOT NEW.lifecycle_state OR priority IS NOT NEW.priority OR archived IS NOT NEW.archived
            OR main_agent_id IS NOT NEW.role_id OR auto_title_enabled IS NOT NEW.auto_title_enabled
            OR coordination_enabled IS NOT NEW.coordination_enabled);
    END;
    CREATE TRIGGER session_work_remove_reservation BEFORE DELETE ON sessions WHEN OLD.session_kind='worker' BEGIN
      DELETE FROM task_start_sessions WHERE session_id=OLD.id AND task_id=OLD.task_id;
    END;
    CREATE TRIGGER session_work_title AFTER UPDATE OF title ON sessions WHEN NEW.title IS NOT OLD.title BEGIN
      UPDATE logical_sessions SET title=NEW.title,updated_at=NEW.updated_at,ownership_revision=ownership_revision+1
        WHERE legacy_session_id=NEW.id AND title IS NOT NEW.title AND deleted_at IS NULL;
    END;
    CREATE TRIGGER session_owner_initial_title AFTER UPDATE OF title ON logical_sessions
      WHEN NEW.legacy_session_id IS NULL AND NEW.session_kind='worker' BEGIN
      UPDATE task_start_title_inputs SET requested_title=NEW.title WHERE task_id=NEW.resource_id;
    END;
  `);
}

export function openSessionWork(database) {
  // One connection-time check, including on readers. Never shadow DML:
  // writes name the underlying table explicitly so SQLite changes() and
  // conditional claims retain their original semantics.
  if (!database.prepare("SELECT 1 FROM sqlite_schema WHERE name='session_ownership_state' AND type='table'").get()) return 'tasks';
  const phase = database.prepare("SELECT phase FROM session_ownership_state WHERE id=1").get()?.phase;
  if (phase !== 'active') throw new Error('SESSION_OWNERSHIP_MAINTENANCE');
  database.exec('CREATE TEMP VIEW tasks AS SELECT rowid AS rowid,* FROM main.session_work');
  return 'session_work';
}
