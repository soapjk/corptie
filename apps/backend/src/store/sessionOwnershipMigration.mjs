import { randomUUID } from 'node:crypto';
import { installSessionOwnershipSchema } from './migrations/sessionOwnershipSchema.mjs';

// Before provider creation a reserved product Session can lack a route.
// Only a matching, still unconsumed reservation is creation authority.
// The ordinary Session pass below installs metadata and historical aliases.
export function migrateStartupReservations(db, { limit = 500 } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10000) throw new Error('INVALID_BATCH_LIMIT');
  const rows = db.prepare(`SELECT s.id,s.task_id,s.project_id,s.created_at,s.updated_at,s.title
    FROM task_start_sessions r
    JOIN sessions s ON s.id=r.session_id AND s.task_id=r.task_id
    JOIN tasks t ON t.id=r.task_id AND t.project_id=s.project_id
    WHERE s.session_kind='worker' AND s.deleted_at IS NULL AND t.current_session_id IS NULL
      AND COALESCE(t.deletion_status,'')=''
      AND CASE WHEN json_valid(s.raw_json) THEN json_extract(s.raw_json,'$.awaitingStartupBinding') END=1
      AND NOT EXISTS(SELECT 1 FROM logical_sessions l WHERE l.legacy_session_id=s.id)
      AND NOT EXISTS(SELECT 1 FROM logical_sessions l WHERE l.resource_id=t.id AND l.deleted_at IS NULL)
      AND NOT EXISTS(SELECT 1 FROM sessions other WHERE other.task_id=t.id AND other.id<>s.id AND other.deleted_at IS NULL)
      AND NOT EXISTS(SELECT 1 FROM session_ownership_migration m WHERE m.source_table='sessions' AND m.source_id=s.id)
    ORDER BY r.task_id LIMIT ?`).all(limit);
  if (!rows.length) return { applied: 0, ambiguous: 0 };
  db.exec('BEGIN IMMEDIATE');
  try {
    const create = db.prepare(`INSERT INTO logical_sessions(logical_session_id,legacy_session_id,
      project_id,title,session_kind,lifecycle_state,created_at,updated_at) VALUES(?,?,?,?,'worker','todo',?,?)`);
    const record = db.prepare(`INSERT INTO session_ownership_migration
      (source_table,source_id,target_logical_session_id,rule,evidence_json,state,updated_at)
      VALUES('task_start_sessions',?,?,'exact-unbound-startup-reservation-v1',?,'applied',?)`);
    for (const row of rows) {
      const target = `logical:${randomUUID()}`;
      create.run(target,row.id,row.project_id,row.title,row.created_at,row.updated_at);
      record.run(row.task_id,target,JSON.stringify({sessionId:row.id,projectId:row.project_id}),new Date().toISOString());
    }
    db.exec('COMMIT');
    return { applied: rows.length, ambiguous: 0 };
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

// Operates on a stopped-writer SQLite connection (node:sqlite DatabaseSync).
// Never reads current_session_id as evidence of historical ownership.
export function migrateSessionOwnership(db, { limit = 500, schemaInstalled = false } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10000) throw new Error('INVALID_BATCH_LIMIT');
  if (!schemaInstalled) installSessionOwnershipSchema(db);
  const rows = db.prepare(`SELECT l.logical_session_id, s.* FROM logical_sessions l
    JOIN sessions s ON s.id=l.legacy_session_id
    LEFT JOIN session_ownership_migration m ON m.source_table='sessions' AND m.source_id=s.id
    WHERE m.source_id IS NULL OR m.state='pending' ORDER BY s.id LIMIT ?`).all(limit);
  const result = { applied: 0, ambiguous: 0 };
  for (const row of rows) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const task = row.task_id ? db.prepare('SELECT * FROM tasks WHERE id=?').get(row.task_id) : null;
      const duplicateDiscussion = row.session_kind === 'projectChat' && !row.deleted_at && db.prepare(`SELECT 1 FROM sessions
        WHERE session_kind='projectChat' AND project_id=? AND id<>? AND deleted_at IS NULL`).get(row.project_id, row.id);
      const invalidScope = row.session_kind==='assistantChat' && (row.project_id || row.task_id)
        || row.session_kind==='projectChat' && (!row.project_id || row.task_id)
        || row.session_kind==='worker' && (!row.project_id || !row.task_id);
      const mismatch = invalidScope || (row.task_id && (!task || task.project_id !== row.project_id)) || duplicateDiscussion;
      const evidence = JSON.stringify({ legacySessionId: row.id, taskId: row.task_id,
        projectId: row.project_id, taskProjectId: task?.project_id });
      const state = mismatch ? 'ambiguous' : 'applied';
      const rule = invalidScope ? 'session-kind-scope-conflict' : duplicateDiscussion ? 'duplicate-project-discussion' : mismatch ? 'task-project-conflict' : 'explicit-session-logical-route-v1';
      if (!mismatch) {
        db.prepare(`UPDATE logical_sessions SET project_id=?,title=?,lifecycle_state=?,session_kind=?,
          priority=?,role_id=?,auto_title_enabled=?,coordination_enabled=?,archived=?,pinned=?,deleted_at=COALESCE(deleted_at,?),
          resource_id=COALESCE(resource_id,?),historical_task_id=?,historical_parent_task_id=?
          WHERE logical_session_id=?`).run(row.project_id, row.title,
          task?.lifecycle_state ?? 'in_progress', row.session_kind,
          task?.priority ?? 'medium', row.agent_id ?? task?.main_agent_id ?? null,
          task?.auto_title_enabled ?? 1, task?.coordination_enabled ?? row.super_agent_enabled ?? 0,
          task?.archived ?? row.archived ?? 0,row.pinned ?? 0,row.deleted_at ?? null,
          row.task_id ?? row.id, row.task_id ?? null, task?.parent_task_id ?? null, row.logical_session_id);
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
export function migrateSessionTimelineOwnership(db, { limit = 500, cursor = {} } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10000) throw new Error('INVALID_BATCH_LIMIT');
  const result = { applied: 0, ambiguous: 0 };
  for (const table of ['session_items', 'session_events']) {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all();
    if (!columns.some(row => row.name === 'logical_session_id')) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN logical_session_id TEXT`);
    }
    const order = table === 'session_events' ? 'sequence' : 'created_at,id';
    db.exec(`CREATE INDEX IF NOT EXISTS idx_${table}_logical_page ON ${table}(logical_session_id,${order})`);
    // Timeline item IDs are unique only within a Session. Never join a v1
    // item ledger entry by its bare ID, even on a resumed migration.
    const key = table === 'session_items' ? 'json_array(r.session_id,r.id)' : 'CAST(r.id AS TEXT)';
    const rows = db.prepare(`SELECT r.rowid AS ordinal,r.id,r.session_id,l.logical_session_id,r.logical_session_id AS recorded,
      ${key} AS source_id FROM ${table} r
      LEFT JOIN logical_sessions l ON l.legacy_session_id=r.session_id
      LEFT JOIN session_ownership_migration m ON m.source_table=? AND m.source_id=${key}
      WHERE r.rowid>=? AND (m.source_id IS NULL OR m.state='pending'
        OR (m.state='applied' AND (r.logical_session_id IS NULL OR r.logical_session_id IS NOT l.logical_session_id)))
      ORDER BY r.rowid LIMIT ?`).all(table, cursor[table] ?? -9223372036854775808n, limit);
    for (const row of rows) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const conflict = row.recorded != null && row.recorded !== row.logical_session_id;
        const state = row.logical_session_id && !conflict ? 'applied' : 'ambiguous';
        if (state === 'applied' && row.recorded == null)
          db.prepare(`UPDATE ${table} SET logical_session_id=? WHERE session_id=? AND id=? AND logical_session_id IS NULL`)
            .run(row.logical_session_id, row.session_id, row.id);
        db.prepare(`INSERT INTO session_ownership_migration
          (source_table,source_id,target_logical_session_id,rule,evidence_json,state,updated_at)
          VALUES (?,?,?,?,?,?,?) ON CONFLICT(source_table,source_id) DO UPDATE SET
          target_logical_session_id=excluded.target_logical_session_id,rule=excluded.rule,
          evidence_json=excluded.evidence_json,state=excluded.state,updated_at=excluded.updated_at`)
          .run(table, row.source_id, state === 'applied' ? row.logical_session_id : null,
            conflict ? 'message-owner-conflict' : row.logical_session_id ? 'explicit-message-session-route-v2' : 'missing-message-session-route',
            JSON.stringify({ sessionId: row.session_id, id: row.id, recorded:row.recorded, expected:row.logical_session_id }), state, new Date().toISOString());
        db.exec('COMMIT');
        // Only an in-process scan optimization. Durable resumption reuses
        // ledger keys; it never assumes physical rowids survive a backup.
        cursor[table]=BigInt(row.ordinal)+1n;
        result[state]++;
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    }
  }
  return result;
}

// A pending creation with an unconsumed title has no Session yet. Only
// materialize that explicit creation intent. Missing execution evidence for
// other live resources remains a durable adjudication item.
export function migrateUnstartedWork(db,{limit=500}={}) {
  if (!Number.isSafeInteger(limit) || limit<1 || limit>10000) throw new Error('INVALID_BATCH_LIMIT');
  const rows=db.prepare(`SELECT t.*,i.requested_title FROM tasks t
    LEFT JOIN task_start_title_inputs i ON i.task_id=t.id
    LEFT JOIN session_ownership_migration m ON m.source_table='tasks' AND m.source_id=t.id
    WHERE COALESCE(t.deletion_status,'')<>'deleted' AND (m.source_id IS NULL OR m.state='pending')
      AND NOT EXISTS(SELECT 1 FROM sessions s WHERE s.task_id=t.id)
    ORDER BY t.id LIMIT ?`).all(limit);
  const result={applied:0,ambiguous:0};
  for (const row of rows) {
    const target=row.requested_title && !row.current_session_id && row.lifecycle_state==='todo' ? `logical:${randomUUID()}` : null;
    const state=target ? 'applied' : 'ambiguous';
    db.exec('BEGIN IMMEDIATE');
    try {
      if (target) {
        db.prepare(`INSERT INTO logical_sessions(logical_session_id,resource_id,historical_task_id,historical_parent_task_id,
          project_id,title,session_kind,lifecycle_state,priority,auto_title_enabled,coordination_enabled,role_id,archived,created_at,updated_at)
          VALUES(?,?,?,?,?,?,'worker','todo',?,?,?,?,?,?,?)`).run(target,row.id,row.id,row.parent_task_id,
          row.project_id,row.requested_title,row.priority,row.auto_title_enabled,row.coordination_enabled,
          row.main_agent_id,row.archived,row.created_at,row.updated_at);
        db.prepare("INSERT INTO legacy_session_resolution VALUES('task',?,?,'unconsumed-start-title-v1')").run(row.id,target);
      }
      db.prepare(`INSERT INTO session_ownership_migration VALUES('tasks',?,?,?,?,?,?)
        ON CONFLICT(source_table,source_id) DO UPDATE SET target_logical_session_id=excluded.target_logical_session_id,
        rule=excluded.rule,evidence_json=excluded.evidence_json,state=excluded.state,updated_at=excluded.updated_at`)
        .run(row.id,target,target?'unconsumed-start-title-v1':'missing-task-source',
          JSON.stringify({projectId:row.project_id,lifecycle:row.lifecycle_state}),state,new Date().toISOString());
      db.exec('COMMIT');
      result[state]++;
    } catch(error) { db.exec('ROLLBACK'); throw error; }
  }
  return result;
}

// Run only after all session-edge batches finish. Parentage is never inferred
// from a Task's most recently registered/current Session.
export function migrateSessionParentOwnership(db, { limit = 500 } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10000) throw new Error('INVALID_BATCH_LIMIT');
  const rows = db.prepare(`SELECT l.logical_session_id,t.id AS task_id,t.parent_task_id
    FROM logical_sessions l JOIN tasks t ON t.id=l.historical_task_id
    LEFT JOIN session_ownership_migration m ON m.source_table='session_parent' AND m.source_id=l.logical_session_id
    WHERE t.parent_task_id IS NOT NULL AND (m.source_id IS NULL OR m.state='pending')
    ORDER BY l.logical_session_id LIMIT ?`).all(limit);
  const result = { applied: 0, ambiguous: 0 };
  for (const row of rows) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const parent = resolveLegacySession(db, 'task', row.parent_task_id);
      let state = parent.status === 'resolved' ? 'applied' : 'ambiguous';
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
    WHERE l.resource_id IS NULL AND EXISTS(SELECT 1 FROM session_ownership_migration m
      WHERE m.source_table='sessions' AND m.source_id=s.id AND m.state='applied')
    ORDER BY l.logical_session_id LIMIT ?`).all(limit);
  for (const row of rows) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`UPDATE logical_sessions SET resource_id=?,historical_task_id=?,historical_parent_task_id=?
        WHERE logical_session_id=? AND resource_id IS NULL`)
        .run(row.task_id ?? row.id,row.task_id ?? null,row.parent_task_id ?? null,row.logical_session_id);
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
