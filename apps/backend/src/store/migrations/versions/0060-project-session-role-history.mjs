// One private suggestion per project. It neither grants access nor changes
// project metadata, and survives archiving or removing individual sessions.
export function apply(db) {
  db.run(`CREATE TABLE project_session_role_history (
      project_id TEXT PRIMARY KEY NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      role_id TEXT NOT NULL REFERENCES agents(agent_id) ON DELETE CASCADE
    );

    WITH starts AS (
      SELECT project_id, worker_session_id, assignee_agent_id AS role_id, ready_at
      FROM project_session_startup_operations WHERE state='ready' AND ready_at IS NOT NULL
      UNION ALL
      SELECT e.project_id, e.worker_session_id, s.agent_id, e.ready_at
      FROM execution_spaces e JOIN sessions s ON s.id=e.session_id
      WHERE e.strategy='managedSandbox' AND e.ready_at IS NOT NULL
    ), ranked AS (
      SELECT r.project_id, r.role_id, row_number() OVER (
        PARTITION BY r.project_id ORDER BY r.ready_at DESC, l.rowid DESC
      ) AS position
      FROM starts r
      JOIN logical_sessions l ON l.logical_session_id=r.worker_session_id AND l.project_id=r.project_id
      JOIN session_creation_origins o ON o.worker_session_id=r.worker_session_id
      WHERE l.session_kind='worker' AND l.creation_state='ready' AND o.origin_type='direct_user'
        AND l.parent_logical_session_id IS NULL AND l.processing_source IS NULL
        AND NOT EXISTS (SELECT 1 FROM session_fork_operations WHERE target_session_id=r.worker_session_id)
    )
    INSERT INTO project_session_role_history(project_id, role_id)
    SELECT r.project_id, r.role_id FROM ranked r JOIN agents a ON a.agent_id=r.role_id
    WHERE r.position=1;`);
}

export function verify(db) {
  return db.get(`SELECT count(*) AS n FROM pragma_table_info('project_session_role_history')
    WHERE (name='project_id' AND pk=1) OR (name='role_id' AND [notnull]=1)`).n === 2
    && !db.get("PRAGMA foreign_key_check(project_session_role_history)");
}
