import { installSessionOwnershipSchema } from './migrations/sessionOwnershipSchema.mjs';

// Operates on a stopped-writer SQLite connection (node:sqlite DatabaseSync).
// Never reads current_session_id as evidence of historical ownership.
export function migrateSessionOwnership(db, { limit = 500 } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10000) throw new Error('INVALID_BATCH_LIMIT');
  installSessionOwnershipSchema(db);
  const rows = db.prepare(`SELECT l.logical_session_id,l.resource_id,l.historical_task_id,l.project_id AS owner_project_id,
    l.parent_logical_session_id,l.session_kind AS owner_kind,s.* FROM logical_sessions l
    JOIN sessions s ON s.id=l.legacy_session_id
    LEFT JOIN session_ownership_migration m ON m.source_table='sessions' AND m.source_id=s.id
    WHERE m.source_id IS NULL OR m.state='pending' ORDER BY s.id LIMIT ?`).all(limit);
  const result = { applied: 0, ambiguous: 0 };
  for (const row of rows) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const task = row.task_id ? db.prepare('SELECT * FROM tasks WHERE id=?').get(row.task_id) : null;
      const duplicateDiscussion = row.session_kind === 'projectChat' && db.prepare(`SELECT 1 FROM sessions
        WHERE session_kind='projectChat' AND project_id=? AND id<>?`).get(row.project_id, row.id);
      const explicitConflict = row.owner_project_id != null && row.owner_project_id !== row.project_id
        || row.historical_task_id != null && row.historical_task_id !== row.task_id
        || row.resource_id != null && row.resource_id !== (row.task_id ?? row.id)
        || row.session_kind === 'worker' && !row.project_id
        || row.session_kind === 'worker' && !row.task_id && !row.resource_id
        || row.session_kind === 'projectChat' && (!row.project_id || row.task_id || row.parent_logical_session_id)
        || row.parent_logical_session_id != null && row.session_kind !== 'worker';
      const mismatch = explicitConflict || (row.task_id && (!task || task.project_id !== row.project_id)) || duplicateDiscussion;
      const evidence = JSON.stringify({ legacySessionId: row.id, taskId: row.task_id,
        projectId: row.project_id, taskProjectId: task?.project_id });
      const state = mismatch ? 'ambiguous' : 'applied';
      const native = !row.task_id && row.resource_id === row.id && row.owner_kind === row.session_kind;
      const rule = duplicateDiscussion ? 'duplicate-project-discussion' : explicitConflict ? 'session-owner-conflict'
        : mismatch ? 'task-project-conflict' : native ? 'existing-session-owner-v1' : 'explicit-session-logical-route-v1';
      if (!mismatch) {
        if (!native) db.prepare(`UPDATE logical_sessions SET project_id=?,title=?,lifecycle_state=?,session_kind=?,
          priority=?,role_id=?,auto_title_enabled=?,coordination_enabled=?,
          resource_id=COALESCE(resource_id,?),historical_task_id=?
          WHERE logical_session_id=?`).run(row.project_id, row.title,
          task?.lifecycle_state ?? 'in_progress', row.session_kind,
          task?.priority ?? 'medium', row.agent_id ?? task?.main_agent_id ?? null,
          task?.auto_title_enabled ?? 1, task?.coordination_enabled ?? row.super_agent_enabled ?? 0,
          row.task_id ?? row.id, row.task_id ?? null, row.logical_session_id);
        const insert = db.prepare(`INSERT OR IGNORE INTO legacy_session_resolution
          (source_kind,source_id,logical_session_id,rule) VALUES (?,?,?,?)`);
        insert.run('session', row.id, row.logical_session_id, rule);
        if (row.task_id) insert.run('task', row.task_id, row.logical_session_id, 'explicit-session-task-edge-v1');
      }
      db.prepare(`INSERT INTO session_ownership_migration
        (source_table,source_id,target_logical_session_id,rule,evidence_json,state,updated_at)
        VALUES ('sessions',?,?,?,?,?,?) ON CONFLICT(source_table,source_id) DO UPDATE SET
        target_logical_session_id=excluded.target_logical_session_id,rule=excluded.rule,
        evidence_json=excluded.evidence_json,state=excluded.state,updated_at=excluded.updated_at`)
        .run(row.id, mismatch ? null : row.logical_session_id, rule, evidence, state, new Date().toISOString());
      db.exec('COMMIT');
      result[state]++;
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  return result;
}

export function recordMissingSessionRoutes(db) {
  db.prepare(`INSERT OR IGNORE INTO session_ownership_migration
    (source_table,source_id,target_logical_session_id,rule,evidence_json,state,updated_at)
    SELECT 'sessions',s.id,NULL,'missing-explicit-logical-route',
      json_object('sessionId',s.id,'taskId',s.task_id),'ambiguous',?
    FROM sessions s LEFT JOIN logical_sessions l ON l.legacy_session_id=s.id
    WHERE l.logical_session_id IS NULL`).run(new Date().toISOString());
}

// Historical entry/audit only; callers must not use this for each timeline item.
export function resolveLegacySession(db, sourceKind, sourceId) {
  const rows = db.prepare(`SELECT logical_session_id FROM legacy_session_resolution
    WHERE source_kind=? AND source_id=? ORDER BY logical_session_id`).all(sourceKind, sourceId);
  return { status: rows.length === 1 ? 'resolved' : rows.length ? 'ambiguous' : 'missing',
    logicalSessionId: rows.length === 1 ? rows[0].logical_session_id : null,
    candidates: rows.map(row => row.logical_session_id) };
}

// Add ownership in place: IDs, event sequence, timestamps, reply metadata and
// attachment references stay byte-for-byte untouched. No media is copied.
export function migrateSessionTimelineOwnership(db, { limit = 500 } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10000) throw new Error('INVALID_BATCH_LIMIT');
  const result = { applied: 0, ambiguous: 0 };
  for (const table of ['session_items', 'session_events']) {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all();
    if (!columns.some(row => row.name === 'logical_session_id')) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN logical_session_id TEXT`);
    }
    const order = table === 'session_events' ? 'sequence' : 'created_at,id';
    db.exec(`CREATE INDEX IF NOT EXISTS idx_${table}_logical_page ON ${table}(logical_session_id,${order})`);
    const key = table === 'session_items' ? 'json_array(r.session_id,r.id)' : 'CAST(r.id AS TEXT)';
    const rows = db.prepare(`SELECT r.id,r.session_id,${key} AS ledger_id,owner.target_logical_session_id AS logical_session_id FROM ${table} r
      LEFT JOIN logical_sessions l ON l.legacy_session_id=r.session_id
      LEFT JOIN session_ownership_migration owner ON owner.source_table='sessions' AND owner.source_id=r.session_id
        AND owner.state='applied' AND owner.target_logical_session_id=l.logical_session_id
      LEFT JOIN session_ownership_migration m ON m.source_table=? AND m.source_id=${key}
      WHERE r.logical_session_id IS NULL AND (m.source_id IS NULL OR m.state='pending')
      ORDER BY r.id LIMIT ?`).all(table, limit);
    for (const row of rows) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const state = row.logical_session_id ? 'applied' : 'ambiguous';
        if (row.logical_session_id) db.prepare(`UPDATE ${table} SET logical_session_id=? WHERE session_id=? AND id=? AND logical_session_id IS NULL`)
          .run(row.logical_session_id, row.session_id, row.id);
        db.prepare(`INSERT INTO session_ownership_migration
          (source_table,source_id,target_logical_session_id,rule,evidence_json,state,updated_at)
          VALUES (?,?,?,?,?,?,?) ON CONFLICT(source_table,source_id) DO UPDATE SET
          target_logical_session_id=excluded.target_logical_session_id,rule=excluded.rule,
          evidence_json=excluded.evidence_json,state=excluded.state,updated_at=excluded.updated_at`)
          .run(table, row.ledger_id, row.logical_session_id ?? null,
            row.logical_session_id ? 'explicit-message-session-route-v1' : 'missing-message-session-route',
            JSON.stringify({ sessionId: row.session_id }), state, new Date().toISOString());
        db.exec('COMMIT');
        result[state]++;
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    }
  }
  return result;
}

// Run only after all session-edge batches finish. Parentage is never inferred
// from a Task's most recently registered/current Session.
export function ordinarySessionFilter(db) {
  const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type='table'
    AND name IN ('coordination_shadow_sessions','coordination_requests')`).all();
  return tables.map(({name}) => ` AND NOT EXISTS (SELECT 1 FROM ${name} shadow
    WHERE shadow.shadow_session_id=l.logical_session_id)`).join('');
}

export function migrateSessionParentOwnership(db, { limit = 500 } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10000) throw new Error('INVALID_BATCH_LIMIT');
  const ordinary = ordinarySessionFilter(db);
  // An unresolved or deleted sibling route is evidence against uniqueness.
  // Filtering it out first would silently authorize the remaining candidate.
  const candidates = db.prepare(`SELECT l.logical_session_id,r.logical_session_id AS resolved,
      l.deleted_at,l.project_id,l.session_kind
    FROM sessions s LEFT JOIN logical_sessions l ON l.legacy_session_id=s.id
    LEFT JOIN legacy_session_resolution r ON r.source_kind='task' AND r.source_id=s.task_id
      AND r.logical_session_id=l.logical_session_id
    WHERE s.task_id=? AND s.session_kind='worker' ${ordinary} ORDER BY s.id`);
  const rows = db.prepare(`SELECT l.logical_session_id,l.project_id,s.task_id,t.parent_task_id
    FROM logical_sessions l JOIN sessions s ON s.id=l.legacy_session_id
    JOIN tasks t ON t.id=s.task_id
    LEFT JOIN session_ownership_migration m ON m.source_table='session_parent' AND m.source_id=l.logical_session_id
    WHERE t.parent_task_id IS NOT NULL AND l.parent_logical_session_id IS NULL
      AND l.session_kind='worker' AND l.deleted_at IS NULL ${ordinary}
      AND EXISTS (SELECT 1 FROM session_ownership_migration owner
        WHERE owner.source_table='sessions' AND owner.source_id=s.id AND owner.state='applied')
      AND (m.source_id IS NULL OR m.state='pending')
    ORDER BY l.logical_session_id LIMIT ?`).all(limit);
  const result = { applied: 0, ambiguous: 0 };
  for (const row of rows) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const found = candidates.all(row.parent_task_id);
      const unique = found.length === 1 ? found[0] : null;
      const parent = { candidates: found.map(candidate => candidate.logical_session_id),
        logicalSessionId: unique?.project_id === row.project_id && !unique?.deleted_at
          && unique?.session_kind === 'worker' ? unique.resolved : null };
      let state = parent.logicalSessionId ? 'applied' : 'ambiguous';
      let rule = state === 'applied' ? 'unique-explicit-parent-task-edge-v1' : 'ambiguous-parent-task-edge';
      if (state === 'applied') {
        try {
          db.prepare('UPDATE logical_sessions SET parent_logical_session_id=? WHERE logical_session_id=?')
            .run(parent.logicalSessionId, row.logical_session_id);
        } catch (error) {
          if (!/SESSION_(PARENT|CHILD)_/.test(error.message)) throw error;
          state = 'ambiguous'; rule = error.message;
        }
      }
      db.prepare(`INSERT INTO session_ownership_migration
        (source_table,source_id,target_logical_session_id,rule,evidence_json,state,updated_at)
        VALUES ('session_parent',?,?,?,?,?,?) ON CONFLICT(source_table,source_id) DO UPDATE SET
        target_logical_session_id=excluded.target_logical_session_id,rule=excluded.rule,
        evidence_json=excluded.evidence_json,state=excluded.state,updated_at=excluded.updated_at`)
        .run(row.logical_session_id, state === 'applied' ? parent.logicalSessionId : null, rule,
          JSON.stringify({ taskId: row.task_id, parentTaskId: row.parent_task_id, candidates: parent.candidates }),
          state, new Date().toISOString());
      db.exec('COMMIT'); result[state]++;
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  return result;
}

// One batch SELECT and two writes per resource row; no files are read/copied.
// Separate ledger phase also upgrades databases prepared by an earlier version
// of this migration. Product resource keys are immutable history, not routing.
export function migrateSessionResourceIdentity(db, { limit = 500 } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10000) throw new Error('INVALID_BATCH_LIMIT');
  const rows = db.prepare(`SELECT l.logical_session_id,s.id,s.task_id,t.parent_task_id
    FROM logical_sessions l JOIN sessions s ON s.id=l.legacy_session_id LEFT JOIN tasks t ON t.id=s.task_id
    WHERE l.resource_id IS NULL AND EXISTS (SELECT 1 FROM session_ownership_migration m
      WHERE m.source_table='sessions' AND m.source_id=s.id AND m.state='applied'
        AND m.target_logical_session_id=l.logical_session_id)
    ORDER BY l.logical_session_id LIMIT ?`).all(limit);
  for (const row of rows) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`UPDATE logical_sessions SET resource_id=?,historical_task_id=?
        WHERE logical_session_id=? AND resource_id IS NULL`)
        .run(row.task_id ?? row.id,row.task_id ?? null,row.logical_session_id);
      db.prepare(`INSERT OR IGNORE INTO session_ownership_migration
        (source_table,source_id,target_logical_session_id,rule,evidence_json,state,updated_at)
        VALUES('session_resource_identity',?,?,? ,?,'applied',?)`)
        .run(row.logical_session_id,row.logical_session_id,'preserve-original-resource-id-v1',
          JSON.stringify({resourceId:row.task_id ?? row.id,taskId:row.task_id ?? null,parentTaskId:row.parent_task_id ?? null}),new Date().toISOString());
      db.exec('COMMIT');
    } catch(error) { db.exec('ROLLBACK');throw error; }
  }
  return {applied:rows.length,ambiguous:0};
}
