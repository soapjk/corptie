import { workerSessionSQL } from "../storedSessionProjection.mjs";
import { randomUUID } from "node:crypto";
import { createdAtFromOrNow } from "../../utils/timestamps.mjs";
import { associationError, validateProjectInput } from "../../domain/projectTaskValidation.mjs";
import { parseJson } from "../storedJson.mjs";

// The repository's primary worktree determines the main target. A project may
// own a linked worktree in the same repository. Never infer this from its name.
const projectSource = `FROM projects p
  LEFT JOIN project_git_bindings b ON b.project_id=p.id
  LEFT JOIN git_worktrees w ON w.worktree_id=b.worktree_id AND w.repository_id=b.repository_id`;
const maintenanceColumns = `substr(b.maintenance_ref,12) AS maintenanceBranch, w.is_main AS maintenanceBranchIsMain`;
const projectSelect = `SELECT p.*, ${maintenanceColumns} ${projectSource}`;
export const clientProjectSelect = `SELECT p.id, p.name, p.status, p.avatar_path, p.updated_at,
  p.auto_cleanup_sessions, p.auto_advance_sessions, p.automation_revision, ${maintenanceColumns}
  ${projectSource} WHERE p.status='active'`;

export function projectMaintenanceFields(row) {
  return {
    sessionAutomation: {
      autoCleanupSessions: row.auto_cleanup_sessions === 1,
      autoAdvanceSessions: row.auto_advance_sessions === 1,
      revision: row.automation_revision
    },
    ...row.maintenanceBranch && {
      maintenanceBranch: row.maintenanceBranch,
      maintenanceBranchIsMain: row.maintenanceBranchIsMain === 1
    }
  };
}

export class ProjectRepository {
  constructor({ getDatabase, selectAll, selectOne, assertAssignableAgent, getWorkspace, createWorkspace, runInTransaction, scheduleSave }) {
    this.getDatabase = getDatabase;
    this.selectAll = selectAll;
    this.selectOne = selectOne;
    this.assertAssignableAgent = assertAssignableAgent;
    this.getWorkspace = getWorkspace;
    this.createWorkspace = createWorkspace;
    this.runInTransaction = runInTransaction;
    this.scheduleSave = scheduleSave;
  }

  get db() {
    return this.getDatabase();
  }

  createProject(input = {}, options = {}) {
    const normalized = validateProjectInput(input, "create", options);
    const id = normalized.id ?? `project:${randomUUID()}`;
    for (const [index, agentId] of normalized.contributorAgentIds.entries()) {
      this.assertAssignableAgent(agentId, `contributorAgentIds[${index}]`);
    }
    const workspace = normalized.workspaceId
      ? this.getWorkspace(normalized.workspaceId)
      : this.createWorkspace();
    if (!workspace) {
      throw associationError(
        "WORKSPACE_NOT_FOUND", "workspaceId", "existing Workspace ID", normalized.workspaceId,
        `Workspace not found: ${normalized.workspaceId}`
      );
    }
    const inputWithWorkspace = { ...normalized, workspaceId: workspace.workspaceId };
    this.assertProjectAssociations(inputWithWorkspace, { projectId: id });
    const now = createdAtFromOrNow();
    this.runInTransaction(() => {
      this.db.run(
        `INSERT INTO projects (
          id, workspace_id, name, description, avatar_path, status, profile,
          tags_json, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          workspace.workspaceId,
          normalized.name,
          normalized.description ?? "",
          normalized.avatarPath ?? null,
          normalized.status ?? "active",
          normalized.profile ?? "general",
          JSON.stringify(normalized.tags ?? []),
          now,
          now,
        ]
      );
      this.replaceProjectContributors(
        id,
        normalized.contributorAgentIds,
        normalized.primaryAgentId ?? normalized.contributorAgentIds[0],
        now
      );
    });
    this.scheduleSave();
    return this.getProject(id);
  }

  listProjects() {
    return this.selectAll(`${projectSelect} ORDER BY p.created_at DESC`)
      .map((row) => projectFromRow(row, this.listProjectContributors(row.id)));
  }

  listClientProjectPage({ limit, cursor }) {
    const rows = this.selectAll(
      `${clientProjectSelect}
       ${cursor ? "AND (p.updated_at < ? OR (p.updated_at = ? AND p.id < ?))" : ""}
       ORDER BY p.updated_at DESC, p.id DESC LIMIT ?`,
      [...(cursor ? [cursor.updatedAt, cursor.updatedAt, cursor.id] : []), limit + 1]);
    const items = rows.slice(0, limit), tail = items.at(-1), hasMore = rows.length > limit;
    return { items, hasMore, nextCursor: hasMore ? { id: tail.id, updatedAt: tail.updated_at } : null };
  }

  getProject(id) {
    const row = this.selectOne(`${projectSelect} WHERE p.id = ?`, [id]);
    return row ? projectFromRow(row, this.listProjectContributors(id)) : null;
  }

  listProjectContributors(projectId) {
    return this.selectAll(
      `SELECT project_id, agent_id, role, is_primary, created_at
       FROM project_contributors
       WHERE project_id = ?
       ORDER BY is_primary DESC, created_at ASC, agent_id ASC`,
      [projectId]
    ).map((row) => ({
      projectId: row.project_id,
      agentId: row.agent_id,
      role: row.role,
      isPrimary: row.is_primary === 1,
      createdAt: row.created_at
    }));
  }

  replaceProjectContributors(projectId, agentIds, primaryAgentId, timestamp = createdAtFromOrNow()) {
    const uniqueAgentIds = [...new Set(agentIds ?? [])];
    if (uniqueAgentIds.length === 0) {
      throw associationError(
        "PROJECT_CONTRIBUTOR_REQUIRED", "contributorAgentIds", "at least one assignable Agent ID", agentIds,
        "A Project requires at least one contributor Agent."
      );
    }
    const primary = primaryAgentId && uniqueAgentIds.includes(primaryAgentId)
      ? primaryAgentId
      : uniqueAgentIds[0];
    this.db.run("DELETE FROM project_contributors WHERE project_id = ?", [projectId]);
    for (const agentId of uniqueAgentIds) {
      this.db.run(
        `INSERT INTO project_contributors (project_id, agent_id, role, is_primary, created_at)
         VALUES (?, ?, 'contributor', ?, ?)`,
        [projectId, agentId, agentId === primary ? 1 : 0, timestamp]
      );
    }
  }

  updateProject(id, patch = {}) {
    const current = this.getProject(id);
    if (!current) return null;
    const normalized = validateProjectInput(patch, "update");
    const prospectiveContributorIds = normalized.contributorAgentIds ?? current.contributorAgentIds;
    const prospectivePrimaryAgentId = Object.prototype.hasOwnProperty.call(normalized, "primaryAgentId")
      ? normalized.primaryAgentId
      : prospectiveContributorIds.includes(current.primaryAgentId)
        ? current.primaryAgentId
        : prospectiveContributorIds[0] ?? null;
    const prospective = {
      ...current,
      ...normalized,
      contributorAgentIds: prospectiveContributorIds,
      primaryAgentId: prospectivePrimaryAgentId
    };

    const has = (key) => Object.prototype.hasOwnProperty.call(patch, key);
    const now = createdAtFromOrNow();
    this.runInTransaction(() => {
      this.assertProjectAssociations(prospective, { projectId: id, validateWorkerSessionScope: true });
      if (prospective.workspaceId !== current.workspaceId) {
        if (this.selectOne("SELECT 1 FROM project_git_bindings WHERE project_id=?", [id])) {
          throw associationError("PROJECT_SCOPE_CONFLICT", "workspaceId", "maintenance branch change", id,
            "请使用长期维护分支设置更换目标，不能直接替换 Git 项目的目录。");
        }
        const target = this.getWorkspace(prospective.workspaceId);
        if (target.status !== "ready" || !target.canonicalRootPath || target.location?.transport === "ssh") {
          throw associationError("PROJECT_DIRECTORY_REQUIRED", "workspaceId", "ready local Workspace",
            prospective.workspaceId, "Select a ready local folder for this Project.");
        }
        const activeWorkerSession = this.selectOne(
          `SELECT t.logical_session_id AS id FROM logical_sessions t
           WHERE t.project_id=? AND t.session_kind='worker' AND t.deleted_at IS NULL
             AND COALESCE(t.deletion_status, '') <> 'deleted' AND (
               t.active_workspace_id IS NOT NULL OR t.active_thread_id IS NOT NULL
               OR EXISTS (SELECT 1 FROM session_delivery_worktrees d WHERE d.worker_session_id=t.logical_session_id)
               OR EXISTS (SELECT 1 FROM project_session_startup_operations o WHERE o.worker_session_id=t.logical_session_id
                 AND o.state IN ('allocated','worktree_prepared','session_bound','provider_bound','compensating','ready'))
               OR EXISTS (SELECT 1 FROM execution_spaces e WHERE e.worker_session_id=t.logical_session_id
                 AND e.status NOT IN ('released','prepareFailed'))
             ) LIMIT 1`, [id]
        );
        if (activeWorkerSession) {
          throw associationError("PROJECT_SCOPE_CONFLICT", "workspaceId", "no Session using the old folder",
            activeWorkerSession.id, `仍有会话在使用原文件夹，请先释放对应工作区。`);
        }
      }
      this.db.run(
        `UPDATE projects SET workspace_id=?, name=?, description=?, avatar_path=?, status=?, profile=?, tags_json=?, updated_at=? WHERE id=?`,
        [
          prospective.workspaceId,
          has("name") ? normalized.name : current.name,
          has("description") ? normalized.description : current.description,
          has("avatarPath") ? normalized.avatarPath : current.avatarPath,
          has("status") ? normalized.status : current.status,
          has("profile") ? normalized.profile : current.profile,
          has("tags") ? JSON.stringify(normalized.tags) : JSON.stringify(current.tags ?? []),
          now,
          id,
        ]
      );
      if (has("contributorAgentIds") || has("primaryAgentId")) {
        const contributorAgentIds = has("contributorAgentIds")
          ? normalized.contributorAgentIds
          : current.contributorAgentIds;
        const primaryAgentId = prospectivePrimaryAgentId;
        this.replaceProjectContributors(id, contributorAgentIds, primaryAgentId, now);
      }
    });
    this.scheduleSave();
    return this.getProject(id);
  }

  deleteProject(id) {
    const project = this.getProject(id);
    if (!project) return false;
    const workspace = this.getWorkspace(project.workspaceId);
    this.runInTransaction(() => {
      if (this.selectOne("SELECT 1 FROM project_branch_changes WHERE project_id=?", [id])) throw associationError("PROJECT_SCOPE_CONFLICT", "workspaceId", "idle", id, "维护分支正在更换。");
      this.db.run(`DELETE FROM projects WHERE id = ?`, [id]);
      if (workspace?.ownership === "corptieManaged" && !this.selectOne("SELECT 1 FROM git_repositories WHERE workspace_id=?", [workspace.workspaceId])) {
        this.db.run("DELETE FROM workspaces WHERE workspace_id = ?", [workspace.workspaceId]);
      }
    });
    this.scheduleSave();
    return true;
  }


  assertProjectAssociations(input, options = {}) {
    const projectId = options.projectId ?? input.id ?? null;
    const workspaceId = input.workspaceId ?? null;
    const contributorAgentIds = input.contributorAgentIds ?? [];
    if (!workspaceId || !this.getWorkspace(workspaceId)) {
      throw associationError(
        "WORKSPACE_NOT_FOUND", "workspaceId", "existing Workspace ID", workspaceId,
        `Workspace not found: ${workspaceId}`
      );
    }
    const workspaceOwner = this.selectOne(
      "SELECT id FROM projects WHERE workspace_id = ? AND id <> ? LIMIT 1",
      [workspaceId, projectId]
    );
    if (workspaceOwner) {
      throw associationError(
        "WORKSPACE_ALREADY_BOUND", "workspaceId", "unbound Workspace ID", workspaceId,
        `Workspace is already bound to Project ${workspaceOwner.id}.`
      );
    }
    for (const [index, agentId] of contributorAgentIds.entries()) {
      this.assertAssignableAgent(agentId, `contributorAgentIds[${index}]`);
    }
    if (input.primaryAgentId && !contributorAgentIds.includes(input.primaryAgentId)) {
      throw associationError(
        "PRIMARY_AGENT_OUTSIDE_PROJECT", "primaryAgentId", "Agent in Project contributors",
        input.primaryAgentId, "Project primaryAgentId must identify one of its contributors."
      );
    }

    if (!options.validateWorkerSessionScope || !projectId) return;
    const assigned = this.selectOne(`SELECT w.logical_session_id, w.role_id FROM logical_sessions w
      WHERE w.project_id=? AND ${workerSessionSQL("w")} AND w.deleted_at IS NULL
      AND w.deletion_status IS NOT 'deleted' AND w.creation_state IN ('ready','pending')
      AND w.role_id IS NOT NULL AND w.role_id NOT IN (SELECT value FROM json_each(?)) LIMIT 1`,
    [projectId, JSON.stringify(contributorAgentIds)]);
    if (assigned) {
      throw associationError(
        "PROJECT_SCOPE_CONFLICT", "contributorAgentIds", "must include every assigned worker role",
        assigned.role_id, `Role is still assigned to Session ${assigned.logical_session_id}.`
      );
    }
  }
}

function projectFromRow(row, contributors = []) {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    ...projectMaintenanceFields(row),
    name: row.name,
    description: row.description ?? "",
    avatarPath: row.avatar_path ?? null,
    status: row.status,
    profile: row.profile ?? "general",
    tags: parseJson(row.tags_json, []),
    contributorAgentIds: contributors.map((item) => item.agentId),
    primaryAgentId: contributors.find((item) => item.isPrimary)?.agentId ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}
