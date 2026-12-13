// Build the complete change set before mutating any references. A creator is
// evidence only for its own artifact, never for an unrelated task reference.
export function planArtifactOwnership(db, byTask, issues) {
  const changes = [];
  for (const [table, key, task, session] of [
    ['artifacts','artifact_id','bound_task_id','bound_session_id'],
    ['artifact_references','reference_id','task_id','session_id']
  ]) {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table)) continue;
    const source = table === 'artifacts' ? 'source_session_id' : `(
      SELECT a.source_session_id FROM artifacts a
      WHERE a.artifact_id=artifact_references.artifact_id AND a.project_id=artifact_references.project_id
        AND a.bound_task_id=artifact_references.task_id AND a.source_session_id=artifact_references.authorized_by_actor_id
    )`;
    for (const row of db.prepare(`SELECT ${key} AS id, project_id, ${task} AS task,
      ${session} AS owner, ${source} AS creator FROM ${table} WHERE ${task} IS NOT NULL`).iterate()) {
      const candidates = (byTask.get(row.task) ?? []).filter(s => s.project_id === row.project_id);
      const exact = row.owner ?? (candidates.length > 1 ? row.creator : null);
      const matches = exact ? candidates.filter(s => s.id === exact || s.logical === exact) : candidates;
      if (matches.length !== 1) {
        issues.push({ table, id: row.id, task: row.task, code: 'ARTIFACT_OWNER_UNRESOLVED',
          candidates: candidates.map(s => s.logical) });
      } else changes.push({ table, id: row.id, logical: matches[0].logical });
    }
  }
  return changes;
}

export function migrateSessionArtifactOwnership(db, changes) {
  const statements = new Map();
  for (const { table, id, logical } of changes) {
    if (!statements.has(table)) statements.set(table, db.prepare(table === 'artifacts'
      ? `UPDATE artifacts SET bound_task_id=NULL,bound_session_id=?,
         scope=CASE WHEN scope='task' THEN 'session' ELSE scope END,
         visibility=CASE WHEN visibility='task_private' THEN 'session_private' ELSE visibility END WHERE artifact_id=?`
      : 'UPDATE artifact_references SET task_id=NULL,session_id=? WHERE reference_id=?'));
    if (statements.get(table).run(logical,id).changes !== 1) throw new Error('ARTIFACT_OWNER_CHANGED');
  }
  return changes.length;
}
