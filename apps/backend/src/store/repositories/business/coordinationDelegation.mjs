import { ordinaryWorker } from "../../coordinationWorkerSession.mjs";
export function createCoordinationDelegationRecords(store) {
  return {
    requestForShadow(logicalSessionId) {
      return store.selectOne("SELECT main_session_id,parent_worker_session_id,request_id,status FROM coordination_requests WHERE shadow_session_id=?", [logicalSessionId]);
    },

    summaryForShadow(logicalSessionId) {
      return store.selectOne("SELECT main_session_id,parent_worker_session_id,state,scope_json FROM coordination_shadow_sessions WHERE shadow_session_id=?", [logicalSessionId]);
    },

    relatedWorktrees(id, project_id, projectId) {
      return store.selectAll(`WITH RECURSIVE family(id) AS (
    SELECT t.logical_session_id FROM logical_sessions t WHERE t.logical_session_id=? AND t.project_id=? AND ${ordinaryWorker()} AND t.deleted_at IS NULL
    UNION SELECT t.logical_session_id FROM logical_sessions t JOIN family f ON t.parent_logical_session_id=f.id
      WHERE t.project_id=? AND ${ordinaryWorker()} AND t.deleted_at IS NULL AND t.archived=0 AND COALESCE(t.deletion_status,'')=''
  ), related(worktree_id) AS (
    SELECT d.worktree_id FROM family f JOIN session_delivery_worktrees d ON d.worker_session_id=f.id
    UNION SELECT l.active_workspace_id FROM family f JOIN logical_sessions l ON l.logical_session_id=f.id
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
