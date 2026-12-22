import { primaryWorker } from "./projectWorkspaceDataOwnership.mjs";
import { createHash } from "node:crypto";

function reject(code, message) {
  throw Object.assign(new Error(message), { code, statusCode: 409 });
}

const columns = `project_id AS projectId, repository_id AS repositoryId,
  worktree_id AS worktreeId, substr(maintenance_ref,12) AS branchName, revision, state AS status`;

function getProjectGitBinding(store, id) {
  return store.selectOne(`SELECT ${columns} FROM project_git_bindings WHERE project_id=?`, [id]) ?? null;
}

function getWorktreeProjectId(store, id) {
  // The active route alone may not exist yet during task startup.
  const owners = store.selectAll(`SELECT project_id FROM project_git_bindings WHERE worktree_id=?
    UNION SELECT t.project_id FROM session_delivery_worktrees d JOIN logical_sessions t ON t.logical_session_id=d.worker_session_id AND ${primaryWorker} WHERE d.worktree_id=?
    UNION SELECT project_id FROM logical_sessions WHERE active_workspace_id=? AND project_id IS NOT NULL AND deleted_at IS NULL
    UNION SELECT s.project_id FROM git_worktrees w JOIN project_session_startup_operations s
      ON w.created_by_startup_operation_id=s.startup_operation_id WHERE w.worktree_id=?`, [id,id,id,id]);
  if (owners.length > 1) reject("PROJECT_SCOPE_CONFLICT", "工作树已有多个项目归属，请先修复关联。");
  return owners[0]?.project_id ?? null;
}

// Do not expose sibling projects' directories through a Session's repository inventory.
export function otherProjectWorktrees(store, projectId, repositoryId) {
  return store.selectAll(`SELECT worktree_id AS id FROM project_git_bindings WHERE project_id<>? AND repository_id=?
    UNION SELECT d.worktree_id FROM session_delivery_worktrees d JOIN logical_sessions t ON d.worker_session_id=t.logical_session_id AND ${primaryWorker}
      WHERE t.project_id<>? AND d.repository_id=?
    UNION SELECT active_workspace_id FROM logical_sessions WHERE project_id<>? AND repository_id=? AND deleted_at IS NULL
    UNION SELECT json_extract(payload_json,'$.worktreeId') FROM project_branch_changes WHERE project_id<>? AND repository_id=?`,
    [projectId,repositoryId,projectId,repositoryId,projectId,repositoryId,projectId,repositoryId]).map(row=>row.id).filter(Boolean);
}

function checkTarget(store, { projectId, repositoryId, worktreeId, branchName, workspaceId }) {
  if (!branchName || !worktreeId) reject("PROJECT_BRANCH_MISSING", "请选择长期维护分支。");
  const tree = store.getGitWorktree(worktreeId);
  const path = store.getWorkspace(workspaceId)?.canonicalRootPath;
  if (!tree || tree.repositoryId !== repositoryId || tree.availability !== "available"
    || tree.dedicated || !path || (tree.canonicalPath || tree.path) !== path
    || store.selectOne("SELECT 1 FROM session_delivery_worktrees WHERE worktree_id=?", [worktreeId])) {
    reject("PROJECT_WORKTREE_INVALID", "该工作树不可用或已分配给任务。");
  }
  const owner = getWorktreeProjectId(store, worktreeId);
  if ((owner && owner !== projectId) || store.selectOne(`SELECT 1 FROM project_git_bindings
      WHERE project_id<>? AND ((repository_id=? AND maintenance_ref=?) OR worktree_id=?)`,
      [projectId,repositoryId,"refs/heads/" + branchName,worktreeId])
    || store.selectOne("SELECT 1 FROM projects WHERE workspace_id=? AND id<>?", [workspaceId,projectId])
    || store.selectOne("SELECT 1 FROM project_branch_changes WHERE repository_id=? AND branch_name=? AND project_id<>?",
      [repositoryId,branchName,projectId])) {
    reject("PROJECT_BRANCH_IN_USE", "此维护分支已绑定其他项目。");
  }
  return tree;
}

function registerProjectGitBinding(store, input) {
  const { projectId, repositoryId, worktreeId, branchName, workspaceId } = input;
  return store.runInTransaction(() => {
    if (store.getProject(projectId)?.workspaceId !== workspaceId || getProjectGitBinding(store, projectId))
      reject("PROJECT_BINDING_CHANGED", "项目目录或绑定已变化。");
    if (branchName) checkTarget(store, input);
    store.db.run(`INSERT INTO project_git_bindings(project_id,repository_id,worktree_id,maintenance_ref,state)
      VALUES(?,?,?,?,?)`, [projectId, repositoryId, worktreeId ?? null, branchName ? "refs/heads/" + branchName : null,
      branchName ? "ready" : "unavailable"]);
    return getProjectGitBinding(store, projectId);
  });
}

function projectBranchImpact(store, id) {
  const binding = getProjectGitBinding(store,id);
  if (!binding) reject("PROJECT_NOT_BOUND", "项目没有 Git 分支绑定。");
  const { repositoryId, worktreeId } = binding;
  const rows = store.selectAll(`SELECT l.logical_session_id,l.active_workspace_id,l.routing_version
    FROM logical_sessions l LEFT JOIN sessions s ON s.id=l.legacy_session_id
    WHERE COALESCE(l.project_id,s.project_id)=? AND l.deleted_at IS NULL AND s.deleted_at IS NULL
    ORDER BY l.logical_session_id`, [id]);
  const trees = new Set([worktreeId, ...rows.map(row => row.active_workspace_id)].filter(Boolean));
  const jobs = store.selectAll(`SELECT id, status, details_json FROM worktree_integration_jobs
    WHERE repository_id=? AND status IN ('awaiting_confirmation','queued','running','paused','cancellation_requested','replanning')`, [repositoryId])
    .filter(job => {
      const plan = JSON.parse(job.details_json).plan;
      return plan?.projectId === id || trees.has(plan?.targetWorktreeId ?? plan?.mainWorktreeId)
        || plan?.items?.some(item => trees.has(item.worktreeId));
    });
  if (jobs.some(job => job.status !== "awaiting_confirmation") ||
    store.selectOne(`SELECT 1 FROM project_session_startup_operations WHERE project_id=?
      AND state IN ('allocated','worktree_prepared','session_bound','provider_bound','compensating') LIMIT 1`, [id])
    || store.selectOne(`SELECT 1 FROM logical_sessions t WHERE ${primaryWorker} AND project_id=? AND deletion_status='deleting' LIMIT 1`, [id])
    || store.selectOne("SELECT 1 FROM repository_integration_runs WHERE project_id=? AND completed_at IS NULL AND status NOT IN ('completed','failed','cancelled','canceled') LIMIT 1",[id])) {
    reject("PROJECT_BUSY", "项目正在启动任务、清理或执行 Git 作业，请在完成后重试。");
  }
  const plans = jobs.map(job => job.id).sort();
  const follow = Object.values(store.getRuntimeState("worktree:auto-follow:v1") ?? {})
    .filter(entry=>entry.enabled && entry.mainWorktreeId===worktreeId && trees.has(entry.worktreeId))
    .map(entry=>[entry.worktreeId,entry.revision]).sort();
  return {sessionCount:rows.length, followCount:follow.length, plans,
    signature:createHash("sha256").update(JSON.stringify([rows,plans,follow])).digest("hex")};
}

function ownedDiscussion(store, route, projectId) {
  if (!route?.legacySessionId || route.archived || route.deletedAt || route.activeBinding?.state !== "active") return false;
  const discussion = store.getProjectChatSession(projectId);
  return discussion?.id === route.legacySessionId && discussion.projectId === projectId
    && discussion.sessionKind === "projectChat" && !discussion.deletedAt && !discussion.archived;
}

function beginProjectBranchChange(store, change) {
  return store.runInTransaction(() => {
    const { projectId, repositoryId, branchName, operationId, previous } = change;
    const current = getProjectGitBinding(store, projectId);
    if (!current || current.repositoryId !== repositoryId || current.revision !== previous.revision ||
      current.status === "switching" || projectBranchImpact(store,projectId).signature !== change.impact.signature)
      reject("PROJECT_BINDING_CHANGED", "项目或会话已变化，请重新预览。");
    const route = store.getLogicalSession(change.logicalSessionId);
    if (!ownedDiscussion(store, route, projectId) || route.activeBinding.boundCwd!==change.oldPath || route.transitionState || store.hasUnsettledSessionRuntimeWork(route.legacySessionId)
      || store.getProject(projectId)?.status!=="active")
      reject("PROJECT_CHAT_BUSY","项目或讨论会话已变化，请重新预览。");
    checkTarget(store, change);
    store.db.run("INSERT INTO project_branch_changes VALUES(?,?,?,?,?)",
      [operationId,projectId,repositoryId,branchName,JSON.stringify(change)]);
    store.db.run("UPDATE project_git_bindings SET state='switching' WHERE project_id=?",[projectId]);
    return true;
  });
}

function finishProjectBranchChange(store, operationId, commit) {
  return store.runInTransaction(() => {
    const row = store.selectOne("SELECT payload_json FROM project_branch_changes WHERE operation_id=?", [operationId]);
    if (!row) reject("PROJECT_BINDING_CHANGED","分支切换已结束。");
    const change = JSON.parse(row.payload_json);
    const { projectId, worktreeId, branchName, workspaceId, previous } = change;
    if (commit) {
      const tree = checkTarget(store, change);
      const discussion = store.getLogicalSession(change.logicalSessionId);
      if (!ownedDiscussion(store, discussion, projectId) || discussion.activeBinding.boundCwd !== change.path)
        reject("PROJECT_CHAT_MISMATCH","项目讨论目录与新维护工作树不一致。");
      const now = new Date().toISOString();
      store.db.run("UPDATE projects SET workspace_id=?, updated_at=? WHERE id=?", [workspaceId, now, projectId]);
      store.db.run(`UPDATE project_git_bindings SET worktree_id=?, maintenance_ref=?, revision=revision+1, state='ready'
        WHERE project_id=?`, [worktreeId,"refs/heads/" + branchName,projectId]);
      for (const id of change.impact.plans) {
        store.db.run("UPDATE worktree_integration_jobs SET status='canceled',phase='superseded',error=?,updated_at=?,completed_at=? WHERE id=? AND status='awaiting_confirmation'",
          ["项目维护分支已更换，请重新预览。",now,now,id]);
      }
      const key = "worktree:auto-follow:v1";
      const entries = store.getRuntimeState(key) ?? {};
      const nextBinding = getProjectGitBinding(store,projectId);
      let updated = false;
      for (const entry of Object.values(entries)) {
        if (entry.mainWorktreeId !== previous.worktreeId) continue;
        const sessionId = store.getLogicalSession(entry.sessionId)?.legacySessionId ?? entry.sessionId;
        const session = store.getSession(sessionId);
        if (session?.projectId !== projectId) continue;
        Object.assign(entry, { projectId,projectGitBinding:nextBinding,mainWorktreeId:worktreeId, targetBranch:branchName, jobId:null, revision:entry.revision + 1,
          status:entry.enabled ? "waiting" : "off", reason:null });
        updated = true;
      }
      if (updated) store.setRuntimeState(key,entries);
      store.setRuntimeState("project-local-state:" + projectId, change.localState);
      store.setRuntimeState(operationId, { fingerprint:change.fingerprint, result:{
        schemaVersion:1,ok:true,revision:previous.revision+1,maintenanceBranchIsMain:tree.isMain
      } });
    } else {
      store.db.run("UPDATE project_git_bindings SET state=? WHERE project_id=?", [previous.status,projectId]);
    }
    store.db.run("DELETE FROM project_branch_changes WHERE operation_id=?", [operationId]);
    return store.getProject(projectId);
  });
}

export const projectGitHandlers = {
  getProjectGitBinding, getWorktreeProjectId, otherProjectWorktrees, registerProjectGitBinding, projectBranchImpact,
  beginProjectBranchChange, finishProjectBranchChange,
  retirePreparedProjectWorkspace(store,{workspaceId,worktreeId,path}) {
    return store.runInTransaction(()=>{
      if (getWorktreeProjectId(store,worktreeId)) return false;
      store.db.run("UPDATE git_worktrees SET availability='missing' WHERE worktree_id=? AND canonical_path=?",[worktreeId,path]);
      if (workspaceId) store.db.run(`DELETE FROM workspaces WHERE workspace_id=? AND canonical_root_path=?
          AND NOT EXISTS (SELECT 1 FROM projects WHERE workspace_id=?)
          AND NOT EXISTS (SELECT 1 FROM git_repositories WHERE workspace_id=?)`,[workspaceId,path,workspaceId,workspaceId]);
      return true;
    });
  },
  projectWorkerSessionCheckoutPaths(store,projectId,repositoryId) {
    return store.selectAll(`SELECT DISTINCT COALESCE(w.canonical_path,w.path) AS path
      FROM session_delivery_worktrees d JOIN logical_sessions t ON t.logical_session_id=d.worker_session_id AND ${primaryWorker} JOIN git_worktrees w ON w.worktree_id=d.worktree_id
      WHERE t.project_id=? AND d.repository_id=? AND w.repository_id=d.repository_id AND w.availability='available' AND t.deleted_at IS NULL
        AND COALESCE(t.deletion_status,'')='' AND t.parent_logical_session_id IS NULL`,[projectId,repositoryId]).map(row=>row.path);
  },
  listProjectGitBindings: (store,id) => store.selectAll(`SELECT ${columns} FROM project_git_bindings WHERE repository_id=?`,[id]),
  listProjectBranchChanges: store => store.selectAll("SELECT payload_json FROM project_branch_changes").map(row=>JSON.parse(row.payload_json)),
  listUnboundGitProjects: store => store.selectAll(`SELECT p.id AS projectId,p.workspace_id AS workspaceId,
    r.repository_id AS repositoryId,w.canonical_root_path AS path
    FROM projects p JOIN git_repositories r ON r.workspace_id=p.workspace_id JOIN workspaces w ON w.workspace_id=p.workspace_id
    WHERE NOT EXISTS (SELECT 1 FROM project_git_bindings b WHERE b.project_id=p.id)`)
};
