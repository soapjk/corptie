// A shadow has its own logical identity, even if its execution projection
// is a worker. Business rows are always selected under the alias t.
export const primaryWorker = `t.session_kind='worker'
  AND NOT EXISTS (SELECT 1 FROM coordination_shadow_sessions sh WHERE sh.shadow_session_id=t.logical_session_id)
  AND NOT EXISTS (SELECT 1 FROM coordination_requests rq WHERE rq.shadow_session_id=t.logical_session_id)`;

export const projectWorkers = `${primaryWorker} AND t.project_id=? AND t.deleted_at IS NULL
  AND t.deletion_status IS NOT 'deleted' AND t.creation_state='ready'`;
