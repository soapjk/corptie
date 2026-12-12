import { installSessionWork } from './sessionWork.mjs';

// Explicit maintenance-window boundary. Runtime integration must drain producers
// and close every worker connection before opening this administrative connection.
export function inspectSessionOwnershipCutover(db) {
  const unresolved = db.prepare("SELECT source_table,source_id,rule FROM session_ownership_migration WHERE state<>'applied' ORDER BY source_table,source_id").all();
  const missingSessions = db.prepare(`SELECT s.id FROM sessions s LEFT JOIN logical_sessions l
    ON l.legacy_session_id=s.id WHERE l.logical_session_id IS NULL`).all();
  const missingMessages = ['session_items', 'session_events'].map(table => ({ table,
    count: db.prepare(`SELECT COUNT(*) AS count FROM ${table} r LEFT JOIN logical_sessions l ON l.legacy_session_id=r.session_id
      WHERE r.logical_session_id IS NULL OR l.logical_session_id IS NOT r.logical_session_id`).get().count }));
  const pendingParents = db.prepare(`SELECT l.logical_session_id FROM logical_sessions l
    JOIN sessions s ON s.id=l.legacy_session_id JOIN tasks t ON t.id=s.task_id
    WHERE t.parent_task_id IS NOT NULL AND l.parent_logical_session_id IS NULL`).all();
  const missingOwnership = db.prepare(`SELECT logical_session_id FROM logical_sessions
    WHERE lifecycle_state IS NULL OR session_kind IS NULL OR title IS NULL OR resource_id IS NULL`).all();
  // An ambiguous historical deep link must never turn into a write
  // capability for every Session that once shared the same resource.
  const workConflicts = db.prepare(`SELECT t.id,COUNT(l.logical_session_id) AS owners FROM tasks t
    LEFT JOIN logical_sessions l ON l.resource_id=t.id AND l.project_id=t.project_id
      AND l.session_kind='worker' AND l.deleted_at IS NULL
    WHERE COALESCE(t.deletion_status,'')<>'deleted' GROUP BY t.id
    HAVING COUNT(l.logical_session_id)<>1 OR
      (t.current_session_id IS NOT NULL AND MAX(l.legacy_session_id) IS NOT t.current_session_id)
      OR (t.parent_task_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM logical_sessions p
        WHERE p.resource_id=t.parent_task_id AND p.logical_session_id=l.parent_logical_session_id
          AND p.project_id=t.project_id AND p.deleted_at IS NULL))`).all();
  // Erasure cursors are offsets into a versioned page list. Finish jobs on
  // the old version before enabling the new retention policy.
  const pendingErasures=db.prepare("SELECT 1 FROM sqlite_schema WHERE name='session_erasure_jobs'").get()
    ? db.prepare('SELECT session_id FROM session_erasure_jobs').all() : [];
  const pendingArtifacts = [];
  for (const [table, column] of [['artifacts','bound_task_id'],['artifact_references','task_id']]) {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table))
      pendingArtifacts.push({ table, count: db.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE ${column} IS NOT NULL`).get().count });
  }
  let pendingPublishReceipts = 0;
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='artifact_worker_publish_operations'").get())
    pendingPublishReceipts = db.prepare(`SELECT COUNT(*) AS count FROM artifact_worker_publish_operations p
      LEFT JOIN session_ownership_migration m ON m.source_table='artifact_worker_publish_operations'
      AND m.source_id=json_array(p.actor_scope_id,p.idempotency_key)
      WHERE m.state IS NULL OR m.state<>'applied'`).get().count;
  return { workConflicts, pendingErasures, ready: pendingErasures.length===0 && workConflicts.length === 0 && unresolved.length === 0 && missingSessions.length === 0 && pendingParents.length === 0
    && missingOwnership.length === 0 && pendingArtifacts.every(row => row.count === 0) && pendingPublishReceipts === 0
    && missingMessages.every(row => row.count === 0), unresolved, missingSessions, missingMessages, pendingParents,
    missingOwnership,pendingArtifacts,pendingPublishReceipts };
}

// Database enforcement against accidental new-business dual writes. Does not
// delete old rows or change any cascading FK. Install only in the all-consumer
// cutover transaction; old clients fail explicitly instead of writing Tasks.
export function sealLegacyTaskWrites(db) {
  const audit = inspectSessionOwnershipCutover(db);
  if (!audit.ready) throw new Error('SESSION_OWNERSHIP_ADJUDICATION_REQUIRED');
  db.exec(`DROP TRIGGER IF EXISTS sessions_worker_association_insert_guard;
    DROP TRIGGER IF EXISTS sessions_worker_association_update_guard;`);
  installSessionWork(db);
  for (const action of ['INSERT', 'UPDATE']) {
    db.exec(`CREATE TRIGGER IF NOT EXISTS owned_sessions_project_${action.toLowerCase()}
      BEFORE ${action} ON sessions WHEN NEW.session_kind='worker' BEGIN
      SELECT CASE WHEN NEW.project_id IS NULL OR NOT EXISTS(SELECT 1 FROM projects WHERE id=NEW.project_id)
        THEN RAISE(ABORT,'SESSION_PROJECT_REQUIRED') END;
      END`);
  }
  for (const action of ['INSERT', 'UPDATE', 'DELETE']) {
    db.exec(`CREATE TRIGGER IF NOT EXISTS legacy_tasks_readonly_${action.toLowerCase()}
      BEFORE ${action} ON tasks BEGIN SELECT RAISE(ABORT,'LEGACY_TASK_READ_ONLY'); END`);
  }
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='artifact_worker_publish_operations'").get()) {
    for (const action of ['INSERT','UPDATE','DELETE']) db.exec(`CREATE TRIGGER IF NOT EXISTS legacy_publish_readonly_${action.toLowerCase()}
      BEFORE ${action} ON artifact_worker_publish_operations
      BEGIN SELECT RAISE(ABORT,'LEGACY_PUBLISH_READ_ONLY'); END`);
  }
  for (const [table,column] of [['artifacts','bound_task_id'],['artifact_references','task_id']]) {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) continue;
    for (const action of ['INSERT','UPDATE']) db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_session_owner_${action.toLowerCase()}
      BEFORE ${action} ON ${table} WHEN NEW.${column} IS NOT NULL
      BEGIN SELECT RAISE(ABORT,'LEGACY_TASK_READ_ONLY'); END`);
  }
  for (const table of ['session_items', 'session_events']) {
    db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_owner_required BEFORE INSERT ON ${table}
      WHEN NEW.logical_session_id IS NULL OR NOT EXISTS(SELECT 1 FROM logical_sessions l
        WHERE l.logical_session_id=NEW.logical_session_id AND l.legacy_session_id=NEW.session_id AND l.deleted_at IS NULL)
      BEGIN SELECT RAISE(ABORT,'SESSION_OWNER_REQUIRED'); END`);
    db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_owner_immutable
      BEFORE UPDATE OF logical_session_id,session_id ON ${table}
      WHEN NEW.logical_session_id IS NOT OLD.logical_session_id OR NEW.session_id IS NOT OLD.session_id
      BEGIN SELECT RAISE(ABORT,'SESSION_OWNER_IMMUTABLE'); END`);
  }
  for (const action of ['INSERT', 'UPDATE', 'DELETE']) {
    db.exec(`CREATE TRIGGER IF NOT EXISTS legacy_session_resolution_readonly_${action.toLowerCase()}
      BEFORE ${action} ON legacy_session_resolution BEGIN SELECT RAISE(ABORT,'LEGACY_RESOLUTION_READ_ONLY'); END`);
  }
  db.exec(`CREATE TABLE IF NOT EXISTS session_ownership_state(id INTEGER PRIMARY KEY CHECK(id=1),phase TEXT NOT NULL);
    INSERT INTO session_ownership_state VALUES(1,'active') ON CONFLICT(id) DO UPDATE SET phase='active';`);
  return audit;
}
