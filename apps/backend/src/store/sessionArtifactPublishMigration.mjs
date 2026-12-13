// Run under the stopped-writer lease after migrating files and references.
// Historical path-based versions have no digest column. Preserve the exact
// request fingerprint in the existing ownership receipt journal. It covers
// the digest of the original bytes, which a retry must reproduce.
export function migrateSessionArtifactPublishReceipts(db, { limit = 500 } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10000) throw new Error('INVALID_BATCH_LIMIT');
  const result = { applied: 0, ambiguous: 0 };
  const table = 'artifact_worker_publish_operations';
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table)) return result;
  const rows = db.prepare(`SELECT p.*,json_array(p.actor_scope_id,p.idempotency_key) AS source_id
    FROM artifact_worker_publish_operations p LEFT JOIN session_ownership_migration m
      ON m.source_table=? AND m.source_id=json_array(p.actor_scope_id,p.idempotency_key)
    WHERE m.state IS NULL OR m.state='pending'
    ORDER BY p.actor_scope_id,p.idempotency_key LIMIT ?`).all(table, limit);
  if (!rows.length) return result;
  const owners = db.prepare(`SELECT l.logical_session_id
    FROM legacy_session_resolution m JOIN logical_sessions l ON l.logical_session_id=m.logical_session_id
    JOIN artifacts a ON a.artifact_id=? AND a.project_id=l.project_id
      AND a.bound_session_id=l.legacy_session_id AND a.bound_task_id IS NULL
      AND a.scope='session' AND a.visibility='session_private'
    JOIN artifact_references r ON r.reference_id=? AND r.artifact_id=a.artifact_id AND r.project_id=l.project_id
      AND r.session_id=l.legacy_session_id AND r.task_id IS NULL AND r.version_policy='fixed'
    JOIN artifact_versions v ON v.artifact_id=a.artifact_id AND v.version=?
    WHERE m.source_kind='task' AND m.source_id=? AND l.project_id=?`);
  const occupied = db.prepare(`SELECT 1 FROM artifact_session_publish_operations
      WHERE (actor_scope_id=? AND idempotency_key=?) OR (artifact_id=? AND version=?)
    UNION ALL SELECT 1 FROM artifact_ownership_operations WHERE session_id=? AND idempotency_key=? LIMIT 1`);
  const save = db.prepare(`INSERT INTO artifact_ownership_operations
    (session_id,idempotency_key,request_hash,receipt_json) VALUES (?,?,?,?)`);
  const record = db.prepare(`INSERT INTO session_ownership_migration
    (source_table,source_id,target_logical_session_id,rule,evidence_json,state,updated_at) VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(source_table,source_id) DO UPDATE SET target_logical_session_id=excluded.target_logical_session_id,
      rule=excluded.rule,evidence_json=excluded.evidence_json,state=excluded.state,updated_at=excluded.updated_at`);
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const row of rows) {
      const candidates = owners.all(row.artifact_id,row.reference_id,row.version,row.task_id,row.project_id);
      const principal = 'artifact-publish:' + row.actor_scope_id;
      const conflict = !!occupied.get(row.actor_scope_id,row.idempotency_key,row.artifact_id,row.version,principal,row.idempotency_key);
      const owner = !conflict && candidates.length === 1 && /^[a-f0-9]{64}$/.test(row.request_fingerprint)
        ? candidates[0].logical_session_id : null;
      if (owner) save.run(principal,row.idempotency_key,row.request_fingerprint,JSON.stringify({
        logical_session_id: owner, legacy_task_id: row.task_id, project_id: row.project_id,
        artifact_id: row.artifact_id, reference_id: row.reference_id, version: row.version,
        operation_status: row.operation_status, created_at: row.created_at
      }));
      const state = owner ? 'applied' : 'ambiguous';
      record.run(table,row.source_id,owner, owner ? 'exact-publish-owner-v1' : 'publish-receipt-adjudication-required',
        JSON.stringify({ taskId: row.task_id, artifactId: row.artifact_id, referenceId: row.reference_id,
          version: row.version, conflict, candidates: candidates.map(c => c.logical_session_id) }),state,new Date().toISOString());
      result[state]++;
    }
    db.exec('COMMIT');
    return result;
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}
