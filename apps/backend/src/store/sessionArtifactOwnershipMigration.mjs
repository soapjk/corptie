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
        const existing = table === 'artifacts' ? row.bound_session_id : row.session_id;
        const owner = eligible.length === 1 && eligible[0].project_id === row.project_id
          && (existing == null || existing === eligible[0].legacy_session_id || existing === eligible[0].logical_session_id)
          ? eligible[0] : null;
        const rule = !owner ? 'artifact-owner-adjudication-required'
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
