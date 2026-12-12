// Offline, stopped-writer migration. Keep versions, storage keys, references,
// audit history and old receipts intact; no file operations or Task deletion.
// One-time cost per source row: 1 candidate SELECT, at most 1 ownership UPDATE,
// 1 ledger UPSERT, 1 transaction. Each phase adds table-existence and batch reads.
// No version/blob query, content rewrite, file copy, or normal-runtime mapping.
export function migrateSessionArtifactOwnership(db, { limit = 500 } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10000) throw new Error('INVALID_BATCH_LIMIT');
  const result = { applied: 0, ambiguous: 0 };
  for (const [table, key, taskColumn] of [
    ['artifacts', 'artifact_id', 'bound_task_id'], ['artifact_references', 'reference_id', 'task_id']
  ]) {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) continue;
    const rows = db.prepare(`SELECT r.* FROM ${table} r
      LEFT JOIN session_ownership_migration m ON m.source_table=? AND m.source_id=r.${key}
      WHERE r.${taskColumn} IS NOT NULL AND (m.source_id IS NULL OR m.state='pending')
      ORDER BY r.${key} LIMIT ?`).all(table, limit);
    for (const row of rows) {
      db.exec('BEGIN IMMEDIATE');
      try {
        // A task reference does not imply the Artifact's creator Session owns
        // that reference. Only an unambiguous recorded Task edge can convert it.
        const candidates = db.prepare(`SELECT l.logical_session_id,l.legacy_session_id,l.project_id
          FROM legacy_session_resolution r JOIN logical_sessions l ON l.logical_session_id=r.logical_session_id
          WHERE r.source_kind='task' AND r.source_id=? ORDER BY l.logical_session_id`).all(row[taskColumn]);
        let eligible = candidates;
        if (table === 'artifacts' && row.source_session_id)
          eligible = candidates.filter(c => c.legacy_session_id === row.source_session_id || c.logical_session_id === row.source_session_id);
        // A pre-existing Session edge is evidence too. Never overwrite it merely
        // because the Task has one registered Session (or a different creator).
        const existingSessionId = table === 'artifacts' ? row.bound_session_id : row.session_id;
        if (existingSessionId)
          eligible = eligible.filter(c => c.legacy_session_id === existingSessionId || c.logical_session_id === existingSessionId);
        // A pending work item can already own a logical route without a
        // product Session. Clearing its last binding would orphan the file.
        const candidate = eligible.length === 1 && eligible[0].project_id === row.project_id ? eligible[0] : null;
        const owner = candidate?.legacy_session_id ? candidate : null;
        const rule = candidate && !owner ? 'artifact-product-session-required'
          : !owner ? 'artifact-owner-adjudication-required'
          : table === 'artifacts' && row.source_session_id ? 'explicit-artifact-source-session-v1' : 'unique-artifact-task-edge-v1';
        if (owner) {
          if (table === 'artifacts') db.prepare(`UPDATE artifacts SET bound_task_id=NULL,bound_session_id=?,
            scope=CASE WHEN scope='task' THEN 'session' ELSE scope END,
            visibility=CASE WHEN visibility='task_private' THEN 'session_private' ELSE visibility END
            WHERE artifact_id=?`).run(owner.legacy_session_id, row.artifact_id);
          else db.prepare('UPDATE artifact_references SET task_id=NULL,session_id=? WHERE reference_id=?')
            .run(owner.legacy_session_id, row.reference_id);
        }
        const state = owner ? 'applied' : 'ambiguous';
        db.prepare(`INSERT INTO session_ownership_migration
          (source_table,source_id,target_logical_session_id,rule,evidence_json,state,updated_at)
          VALUES(?,?,?,?,?,?,?) ON CONFLICT(source_table,source_id) DO UPDATE SET
          target_logical_session_id=excluded.target_logical_session_id,rule=excluded.rule,
          evidence_json=excluded.evidence_json,state=excluded.state,updated_at=excluded.updated_at`)
          .run(table, row[key], owner?.logical_session_id ?? null, rule,
            JSON.stringify({ taskId: row[taskColumn], sourceSessionId: row.source_session_id ?? null,
              candidates: candidates.map(c => c.logical_session_id), previousSessionId: row.bound_session_id ?? row.session_id ?? null }),
            state, new Date().toISOString());
        db.exec('COMMIT');
        result[state]++;
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    }
  }
  return result;
}

// Receipt migration runs after Artifact/reference ownership. Preserve the old
// fingerprint verbatim: its Task field is audit data, never a write authority.
// Cost: one batch read, two reads per receipt, one insert and one ledger write.
// No content files are opened or copied.
export function migrateSessionArtifactPublishReceipts(db, { limit = 500 } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10000) throw new Error('INVALID_BATCH_LIMIT');
  const result = { applied: 0, ambiguous: 0 };
  const table = 'artifact_worker_publish_operations';
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table)) return result;
  const columns = db.prepare('PRAGMA table_info(artifact_session_publish_operations)').all();
  if (!columns.length) throw new Error('SESSION_PUBLISH_SCHEMA_REQUIRED');
  if (!columns.some(column => column.name === 'legacy_task_id'))
    db.exec('ALTER TABLE artifact_session_publish_operations ADD COLUMN legacy_task_id TEXT');
  const rows = db.prepare(`SELECT p.*,json_array(p.actor_scope_id,p.idempotency_key) AS source_id
    FROM artifact_worker_publish_operations p LEFT JOIN session_ownership_migration m
    ON m.source_table=? AND m.source_id=json_array(p.actor_scope_id,p.idempotency_key)
    WHERE m.source_id IS NULL OR m.state='pending'
    ORDER BY p.actor_scope_id,p.idempotency_key LIMIT ?`).all(table, limit);
  for (const row of rows) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const candidates = db.prepare(`SELECT l.logical_session_id,v.content_hash
        FROM legacy_session_resolution map JOIN logical_sessions l ON l.logical_session_id=map.logical_session_id
        JOIN artifact_references r ON r.reference_id=? AND r.artifact_id=? AND r.session_id=l.legacy_session_id
        JOIN artifacts a ON a.artifact_id=r.artifact_id AND a.bound_session_id=l.legacy_session_id
        JOIN artifact_versions v ON v.artifact_id=a.artifact_id AND v.version=?
        WHERE map.source_kind='task' AND map.source_id=? AND l.project_id=?
        AND a.project_id=l.project_id AND r.project_id=l.project_id`).all(
        row.reference_id,row.artifact_id,row.version,row.task_id,row.project_id);
      const existing = db.prepare(`SELECT 1 FROM artifact_session_publish_operations
        WHERE (actor_scope_id=? AND idempotency_key=?) OR (artifact_id=? AND version=?)`).get(
        row.actor_scope_id,row.idempotency_key,row.artifact_id,row.version);
      const owner = candidates.length === 1 && candidates[0].content_hash && !existing ? candidates[0] : null;
      if (owner) db.prepare(`INSERT INTO artifact_session_publish_operations
        (actor_scope_id,project_id,logical_session_id,content_hash,idempotency_key,request_fingerprint,
         artifact_id,reference_id,version,operation_status,created_at,legacy_task_id)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(row.actor_scope_id,row.project_id,owner.logical_session_id,
        owner.content_hash,row.idempotency_key,row.request_fingerprint,row.artifact_id,row.reference_id,
        row.version,row.operation_status,row.created_at,row.task_id);
      const state = owner ? 'applied' : 'ambiguous';
      db.prepare(`INSERT INTO session_ownership_migration
        (source_table,source_id,target_logical_session_id,rule,evidence_json,state,updated_at)
        VALUES(?,?,?,?,?,?,?) ON CONFLICT(source_table,source_id) DO UPDATE SET
        target_logical_session_id=excluded.target_logical_session_id,rule=excluded.rule,
        evidence_json=excluded.evidence_json,state=excluded.state,updated_at=excluded.updated_at`).run(
        table,row.source_id,owner?.logical_session_id ?? null,
        owner ? 'exact-publish-reference-owner-v1' : 'publish-receipt-adjudication-required',
        JSON.stringify({ taskId:row.task_id,artifactId:row.artifact_id,referenceId:row.reference_id,
          version:row.version,conflict:Boolean(existing),candidates:candidates.map(c=>c.logical_session_id) }),state,new Date().toISOString());
      db.exec('COMMIT');
      result[state]++;
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  return result;
}
