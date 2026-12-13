export function createCoordinationDelegationRecords(store) {
  return {
    requestForShadow(logicalSessionId) {
      return store.selectOne("SELECT main_session_id,parent_task_id,request_id,status FROM coordination_requests WHERE shadow_session_id=?", [logicalSessionId]);
    },

    summaryForShadow(logicalSessionId) {
      return store.selectOne("SELECT main_session_id,parent_task_id,state FROM coordination_shadow_sessions WHERE shadow_session_id=?", [logicalSessionId]);
    },

    relatedWorktrees(id, project_id, projectId) {
      return store.selectAll(`WITH RECURSIVE family(id) AS (
    SELECT id FROM tasks WHERE id=? AND project_id=?
    UNION SELECT t.id FROM tasks t JOIN family f ON t.parent_task_id=f.id
      WHERE t.project_id=? AND t.archived=0 AND COALESCE(t.deletion_status,'')=''
  ), related(worktree_id) AS (
    SELECT d.worktree_id FROM family f JOIN task_delivery_worktrees d ON d.task_id=f.id
    UNION SELECT l.active_workspace_id FROM family f JOIN tasks t ON t.id=f.id
      JOIN logical_sessions l ON l.logical_session_id=t.current_session_id
  ) SELECT DISTINCT w.worktree_id AS id, w.path FROM related JOIN git_worktrees w USING(worktree_id) WHERE w.availability='available' ORDER BY w.worktree_id`, [id, project_id, projectId]);
    },

    requestById(requestId) {
      return store.selectOne("SELECT * FROM coordination_requests WHERE request_id=?", [requestId]);
    },

    shadowForMain(shadowOwnerSessionId) {
      return store.selectOne("SELECT * FROM coordination_shadow_sessions WHERE main_session_id=?", [shadowOwnerSessionId]);
    },

    hasRequest(logicalSessionId) {
      return store.selectOne("SELECT 1 FROM coordination_requests WHERE shadow_session_id=?", [logicalSessionId]);
    },

    hasShadow(logicalSessionId) {
      return store.selectOne("SELECT 1 FROM coordination_shadow_sessions WHERE shadow_session_id=?", [logicalSessionId]);
    }
  };
}
