import {isWorkspaceOutcomeUnknown,workspaceOutcomeUnknown} from "./projectWorkspaceOutcome.mjs";
import {asyncMap} from "../utils/asyncCollections.mjs";
import { assertGitBindingCurrent, gitTargetError, maintenanceTree, projectGitBinding, sameGitBinding } from "../runtime/projectGitTarget.mjs";

export class RepositoryWorktreeIntegrationError extends Error {
  constructor(code, message, statusCode = 400) {
    super(message);
    this.name = "RepositoryWorktreeIntegrationError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

// Repository-level Git integration stays independent of any Agent Provider. The only
// Agent-facing operation is the explicit conflict-resolution Task callback.
export class RepositoryWorktreeIntegrationService {
  constructor(options = {}) {
    this.store = options.store;
    this.inspectRepository = options.inspectRepository;
    this.mergeWorktree = options.mergeWorktree;
    this.createConflictWorkspace = options.createConflictWorkspace;
    this.createAndLaunchConflictTask = options.createAndLaunchConflictTask;
    this.isSessionActive = options.isSessionActive ?? (() => false);
    this.presentTask = options.presentTask ?? ((task) => task);
    this.onEvent = options.onEvent ?? (() => {});
    this.activeProjects = new Set();
    this.activeConflictRuns = new Set();
    for (const method of [
      "inspectRepository",
      "mergeWorktree",
      "createConflictWorkspace",
      "createAndLaunchConflictTask"
    ]) {
      if (typeof this[method] !== "function") {
        throw new TypeError(`RepositoryWorktreeIntegrationService requires ${method}().`);
      }
    }
  }

  async status(repositoryId, projectId) {
    const scope = await this.#scope(repositoryId, projectId);
    const inspection = await this.#inspect(scope);
    const candidates = (await this.#candidates(scope, inspection));
    const latestRun = (await this.#reconcileResolvedRun(
      (await this.store.getLatestRepositoryIntegrationRun(scope.repositoryId, scope.project.id)),
      inspection
    ));
    return (await this.#present(scope, inspection, candidates, latestRun));
  }

  async integrateCompleted(repositoryId, projectId) {
    const key = String(repositoryId);
    if (this.activeProjects.has(key)) {
      throw new RepositoryWorktreeIntegrationError(
        "INTEGRATION_ALREADY_RUNNING",
        "A Worktree integration is already running for this repository.",
        409
      );
    }
    this.activeProjects.add(key);
    try {
      const scope = await this.#scope(repositoryId, projectId);
      const initial = await this.#inspect(scope, { forceFresh: true, reason: "integration_execute_preflight" });
      const candidates = (await this.#candidates(scope, initial));
      const latest = (await this.#reconcileResolvedRun(
        (await this.store.getLatestRepositoryIntegrationRun(scope.repositoryId, scope.project.id)),
        initial
      ));
      if (latest?.items.some((item) => item.status === "conflict") && await this.#matchesRun(latest, scope.binding)) {
        throw new RepositoryWorktreeIntegrationError(
          "UNRESOLVED_INTEGRATION_CONFLICTS",
          "Resolve the conflicts from the latest Integration Run before starting another one.",
          409
        );
      }
      if (candidates.eligible.length === 0) {
        throw new RepositoryWorktreeIntegrationError(
          "NO_COMPLETED_WORKTREES",
          "There are no completed Worktrees eligible for integration."
        );
      }
      const run = (await this.store.createRepositoryIntegrationRun({
        repositoryId: scope.repositoryId,
        projectId: scope.project.id,
        mainHeadBefore: initial.mainHeadOid,
        items: candidates.eligible.map((candidate, ordinal) => ({
          worktreeId: candidate.worktreeId,
          workerSessionId: candidate.workerSessionId,
          branchName: candidate.branchName,
          sourceHeadOid: candidate.headOid,
          ordinal
        }))
      }));
      // Legacy runs have no plan JSON. Only the latest run for a Project can
      // launch conflict handling under the currently reviewed revision.
      if (scope.binding) await this.store.setRuntimeState(`worktree:integration-target:${scope.project.id}`,
        { runId: run.id, binding: scope.binding });
      this.onEvent("RepositoryWorktreeIntegrationStarted", { run });

      for (const item of run.items) {
        (await this.store.updateRepositoryIntegrationItem(run.id, item.worktreeId, { status: "merging", error: null }));
        try {
          const current = await this.#inspect(scope, { forceFresh: true, worktreeIds: [initial.mainWorktreeId, item.worktreeId], reason: "integration_item_preflight" });
          const worktree = current.worktrees.find((entry) => entry.worktreeId === item.worktreeId);
          if (!worktree || worktree.availability !== "available") {
            throw new RepositoryWorktreeIntegrationError(
              "WORKTREE_UNAVAILABLE",
              `Worktree ${item.branchName ?? item.worktreeId} is unavailable.`
            );
          }
          if (worktree.headOid !== item.sourceHeadOid) {
            throw new RepositoryWorktreeIntegrationError(
              "SOURCE_HEAD_CHANGED",
              `Branch ${item.branchName ?? item.worktreeId} changed after integration started.`
            );
          }
          if (worktree.operationState) {
            throw new RepositoryWorktreeIntegrationError("GIT_OPERATION_IN_PROGRESS",
              `Worktree ${item.branchName ?? item.worktreeId} has an unfinished ${worktree.operationState} operation.`);
          }
          if (worktree.dirty) {
            throw new RepositoryWorktreeIntegrationError(
              "WORKTREE_DIRTY",
              `Worktree ${item.branchName ?? item.worktreeId} has uncommitted changes.`
            );
          }
          if (worktree.mergedIntoMain) {
            (await this.store.updateRepositoryIntegrationItem(run.id, item.worktreeId, {
              status: "already_integrated",
              mergedMainHead: current.mainHeadOid,
              error: null
            }));
            continue;
          }
          const owner=await this.store.getWorkerSession(item.workerSessionId);
          if (!owner || owner.project_id!==scope.project.id || owner.parent_logical_session_id || owner.deletion_status
            || owner.execution_status!=="completed" || !owner.legacy_session_id
            || !worktree.sessions?.some(session=>session.sessionId===owner.legacy_session_id)
            || owner.active_workspace_id && owner.active_workspace_id!==item.worktreeId)
            throw new RepositoryWorktreeIntegrationError("TASK_DELIVERY_BINDING_CHANGED","工作区归属已变化。",409);
          const result = await this.mergeWorktree({
            repositoryId: scope.repositoryId,
            ...(scope.binding ? { projectGitBinding: scope.binding } : {}),
            mainPath: current.mainPath,
            worktreeId: item.worktreeId
          });
          (await this.store.updateRepositoryIntegrationItem(run.id, item.worktreeId, {
            status: "integrated",
            mergedMainHead: result.mainHead,
            error: null
          }));
        } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
          const conflictFiles = conflictFilesFromError(error);
          (await this.store.updateRepositoryIntegrationItem(run.id, item.worktreeId, {
            status: conflictFiles.length > 0 ? "conflict" : "failed",
            conflictFiles,
            error: error.message
          }));
        }
      }

      let finalInspection;
      try {
        finalInspection = await this.#inspect(scope, { forceFresh: true, worktreeIds: [initial.mainWorktreeId, ...run.items.map(item => item.worktreeId)], reason: "integration_completed" });
      } catch (error) {
        if (isWorkspaceOutcomeUnknown(error)) throw error;
        await this.store.updateRepositoryIntegrationRun(run.id, { status: "failed", error: error.message, completedAt: new Date().toISOString() });
        throw error;
      }
      const completed = (await this.store.getRepositoryIntegrationRun(run.id));
      const hasConflicts = completed.items.some((item) => item.status === "conflict");
      const hasFailures = completed.items.some((item) => item.status === "failed");
      const status = hasConflicts
        ? "conflicts_detected"
        : (hasFailures ? "failed" : "integrated");
      const finalized = (await this.store.updateRepositoryIntegrationRun(run.id, {
        status,
        mainHeadAfter: finalInspection.mainHeadOid,
        completedAt: new Date().toISOString()
      }));
      this.onEvent("RepositoryWorktreeIntegrationCompleted", { run: finalized });
      const refreshedCandidates = (await this.#candidates(scope, finalInspection));
      return (await this.#present(scope, finalInspection, refreshedCandidates, finalized));
    } finally {
      this.activeProjects.delete(key);
    }
  }

  async createConflictWorkerSession(repositoryId, projectId, runId, input = {}) {
    const conflictRunKey = String(runId);
    if (this.activeConflictRuns.has(conflictRunKey)) {
      throw new RepositoryWorktreeIntegrationError(
        "CONFLICT_TASK_ALREADY_CREATING",
        "The conflict-resolution Task is already being created.",
        409
      );
    }
    this.activeConflictRuns.add(conflictRunKey);
    try {
    const scope = await this.#scope(repositoryId, projectId);
    let run = (await this.store.getRepositoryIntegrationRun(runId));
    if (!run || run.repositoryId !== scope.repositoryId || run.projectId !== scope.project.id) {
      throw new RepositoryWorktreeIntegrationError("INTEGRATION_NOT_FOUND", "Integration Run not found.", 404);
    }
    if (!await this.#matchesRun(run, scope.binding)) throw gitTargetError();
    const conflicts = run.items.filter((item) => item.status === "conflict");
    if (conflicts.length === 0) {
      throw new RepositoryWorktreeIntegrationError(
        "NO_INTEGRATION_CONFLICTS",
        "This Integration Run has no merge conflicts."
      );
    }
    if (run.conflictWorkerSessionId) {
      const existingTask = (await this.store.getWorkerSession(run.conflictWorkerSessionId));
      if (existingTask) {
        const session=run.conflictSessionId && await this.store.getSession(run.conflictSessionId);
        if (existingTask.project_id!==projectId || existingTask.processing_job_id!==run.id
          || !session || session.workerSessionId!==existingTask.id || session.id!==existingTask.legacy_session_id
          || session.projectId!==projectId || session.deletedAt || existingTask.deletion_status)
          throw new RepositoryWorktreeIntegrationError("CONFLICT_PLAN_SESSION_UNAVAILABLE","冲突处理会话的绑定已变化。",409);
        const inspection = await this.#inspect(scope);
        const presented = (await this.#present(scope, inspection, (await this.#candidates(scope, inspection)), run));
        return {
          run: presented.latestRun,
          task: await this.presentTask(existingTask),
          session,
          reused: true
        };
      }
      run = (await this.store.updateRepositoryIntegrationRun(run.id, {
        status: "conflicts_detected",
        conflictWorkerSessionId: null,
        conflictSessionId: null
      }));
    }
    const agentId = String(input.agentId ?? "").trim();
    const agent = agentId ? (await this.store.getAgent(agentId)) : null;
    if (!agent) {
      throw new RepositoryWorktreeIntegrationError(
        "INTEGRATION_AGENT_REQUIRED",
        "Select an Agent to resolve the conflicts."
      );
    }
    if (!(scope.project.contributorAgentIds ?? []).includes(agent.agentId)) {
      throw new RepositoryWorktreeIntegrationError(
        "INTEGRATION_AGENT_OUT_OF_SCOPE",
        "The selected Agent is not a contributor to this Project."
      );
    }

    const sourceSessionId = await this.store.readIntegrationProjectChatAuthority(scope.project.id);
    await assertGitBindingCurrent(this.store, scope.binding);
    const workspace = run.integrationWorktreeId
      ? {
          worktreeId: run.integrationWorktreeId,
          path: run.integrationWorktreePath,
          branchName: run.integrationBranch
        }
      : await this.createConflictWorkspace({
          repositoryId: scope.repositoryId,
          ...(scope.binding ? { projectGitBinding: scope.binding } : {}),
          runId: run.id,
          mainHead: run.mainHeadAfter ?? run.mainHeadBefore
        });
    if (!run.integrationWorktreeId) {
      run = (await this.store.updateRepositoryIntegrationRun(run.id, {
        status: "conflict_resolution_preparing",
        integrationWorktreeId: workspace.worktreeId,
        integrationWorktreePath: workspace.path,
        integrationBranch: workspace.branchName
      }));
    }
    const tasks = new Map(
      (await this.store.listWorkerSessionsByProject(scope.project.id)).map((item) => [item.id, item])
    );
    const sourceLines = conflicts.map((item) => {
      const task = tasks.get(item.workerSessionId);
      const files = item.conflictFiles.length > 0 ? `；冲突文件：${item.conflictFiles.join(", ")}` : "";
      return `- ${item.branchName ?? item.worktreeId} — ${task?.title ?? item.workerSessionId}${files}`;
    });
    const title = input.title || `处理${conflicts.length}个Worktree集成冲突`;
    const targetBranch = scope.binding?.branchName ?? "main";
    const description = [
      `处理 Integration Run ${run.id} 中遗留的 Worktree 合并冲突。`,
      "",
      `目标 ${targetBranch} 基线：${workspace.headOid ?? run.mainHeadAfter ?? run.mainHeadBefore}`,
      `Integration 分支：${workspace.branchName}`,
      "",
      "来源分支：",
      ...sourceLines,
      "",
      "必须按列表顺序逐个合并并解决冲突；不得删除来源分支，不得推送远端。"
    ].join("\n");
    const acceptanceCriteria = [
      "- 所有指定来源分支的有效修改均已进入 Integration 分支",
      "- 所有 Git 冲突均已按双方语义解决，且不存在冲突标记或未合并文件",
      "- 按当前仓库的项目约定完成相关测试与构建",
      `- Integration 分支已安全合入最新 ${targetBranch}`,
      `- 所有来源分支均成为 ${targetBranch} 的祖先`,
      "- 未执行远程推送，未删除来源 Worktree"
    ].join("\n");
    const prompt = [
      description,
      acceptanceCriteria,
      "",
      "固定执行流程：",
      "1. 确认当前工作目录是系统创建的 Integration Worktree。",
      "2. 按来源分支顺序逐个执行本地合并，分析并解决双方语义冲突。不得简单全选 ours 或 theirs。",
      "3. 每完成一个来源分支就创建一次清晰的本地提交。",
      "4. 完成全部分支后运行相关测试，并执行当前仓库约定的验证。",
      `5. 确认当前项目维护分支仍为 ${targetBranch}，发生变更时停止。将 Integration 分支合入本地 ${targetBranch}，并验证每个来源分支都是其祖先。`,
      "6. 不得推送远端，不得删除任何来源 Worktree 或分支。"
    ].join("\n");
    await assertGitBindingCurrent(this.store, scope.binding);
    const created = await this.createAndLaunchConflictTask({
      project: scope.project,
      repositoryId: scope.repositoryId,
      agent,
      workspace,
      title,
      prompt,
      integrationRunId: run.id,
      sourceSessionId
    });
    const updatedRun = (await this.store.updateRepositoryIntegrationRun(run.id, {
      status: "conflict_resolution_running",
      integrationWorktreeId: workspace.worktreeId,
      integrationWorktreePath: workspace.path,
      integrationBranch: workspace.branchName,
      conflictWorkerSessionId: created.task.id,
      conflictSessionId: created.session.id
    }));
    this.onEvent("RepositoryWorktreeConflictResolutionStarted", {
      run: updatedRun,
      task: created.task,
      session: created.session
    });
    const inspection = await this.#inspect(scope);
    const presented = (await this.#present(scope, inspection, (await this.#candidates(scope, inspection)), updatedRun));
    return { run: presented.latestRun, ...created, reused: false };
    } finally {
      this.activeConflictRuns.delete(conflictRunKey);
    }
  }

  async #scope(repositoryId, projectId) {
    const repository = String(repositoryId ?? "").trim();
    const project = (await this.store.getProject(String(projectId ?? "").trim()));
    if (!project) {
      throw new RepositoryWorktreeIntegrationError("PROJECT_NOT_FOUND", "Project not found.", 404);
    }
    const binding = await projectGitBinding(this.store, repository, project.id);
    if (!repository || !binding && (await this.store.getGitRepositoryForWorkspace(project.workspaceId))?.id !== repository) {
      throw new RepositoryWorktreeIntegrationError(
        "PROJECT_REPOSITORY_MISMATCH",
        "This Repository is not attached to the selected Project."
      );
    }
    return { repositoryId: repository, project, binding };
  }

  async #inspect(scope, options = {}) {
    const { repositoryId, binding } = scope;
    await assertGitBindingCurrent(this.store, binding);
    const inspection = await this.inspectRepository(repositoryId, { ...options,
      ...(binding ? { projectId: binding.projectId, projectGitBinding: binding } : {}) });
    if (!binding) return inspection;
    const main = maintenanceTree(inspection.worktrees, binding);
    if (inspection.mainWorktreeId !== main.worktreeId) throw gitTargetError();
    return { ...inspection, projectGitBinding: binding, mainPath: main.canonicalPath || main.path,
      mainBranch: main.branchName, mainHeadOid: main.headOid };
  }

  async #matchesRun(run, binding) {
    const recorded = await this.store.getRuntimeState?.(`worktree:integration-target:${run.projectId}`);
    if (!binding && recorded?.runId !== run.id) return true;
    return recorded?.runId === run.id && sameGitBinding(recorded.binding, binding);
  }

  async #candidates(scope, inspection) {
    const tasks = (await this.store.listWorkerSessionsByProject(scope.project.id));
    const tasksById = new Map(tasks.map((item) => [item.id, item]));
    const eligible = [];
    const excluded = [];
    for (const worktree of inspection.worktrees ?? []) {
      if (worktree.isMain || worktree.isProjectMaintenance || worktree.worktreeId === scope.binding?.worktreeId) continue;
      if (scope.binding && await this.store.getWorktreeProjectId(worktree.worktreeId) !== scope.project.id) continue;
      const sessions = (await asyncMap(worktree.sessions ?? [],async (binding) => binding.sessionId ? (await this.store.getSession(binding.sessionId)) : null))
        .filter(Boolean);
      const task = tasksById.get(sessions[0]?.workerSessionId);
      const exact = task && task.project_id===scope.project.id && sessions.length === worktree.sessions.length
        && sessions.some(session => session.id===task.legacy_session_id)
        && sessions.every(session => session.workerSessionId === task.id && session.projectId === scope.project.id)
        && (!task.active_workspace_id || task.active_workspace_id === worktree.worktreeId)
        && !task.deletion_status;
      const candidate = {
        worktreeId: worktree.worktreeId,
        path: worktree.path,
        branchName: worktree.branchName,
        headOid: worktree.headOid,
        workerSessionId: task?.id ?? null,
        taskTitle: task?.title ?? null
      };
      let reason = null;
      if (!exact) reason = "not_bound_to_project_task";
      else if (task.parent_logical_session_id) reason = "child_requires_parent_delivery";
      else if (worktree.availability !== "available") reason = "worktree_unavailable";
      else if (worktree.operationState) reason = "git_operation_in_progress";
      else if (worktree.dirty) reason = "worktree_dirty";
      else if (worktree.mergedIntoMain) reason = "already_integrated";
      else if (!worktree.branchName || !worktree.headOid) reason = "branch_unavailable";
      else if (sessions.some((session) => this.isSessionActive(session))) reason = "session_active";
      else if (task.execution_status !== "completed") reason = "execution_not_completed";
      (reason ? excluded : eligible).push(reason ? { ...candidate, reason } : candidate);
    }
    eligible.sort((left, right) => {
      const leftItem = tasksById.get(left.workerSessionId);
      const rightItem = tasksById.get(right.workerSessionId);
      return String(leftItem?.updated_at ?? "").localeCompare(String(rightItem?.updated_at ?? ""));
    });
    return { eligible, excluded };
  }

  async #present(scope, inspection, candidates, run) {
    const tasks = new Map(
      (await this.store.listWorkerSessionsByProject(scope.project.id)).map((item) => [item.id, item])
    );
    const agents = (await asyncMap(scope.project.contributorAgentIds ?? [],async (agentId) => (await this.store.getAgent(agentId))))
      .filter(Boolean)
      .map((agent) => ({
        agentId: agent.agentId,
        name: agent.name
      }));
    const presentedRun = presentRepositoryIntegrationRun(run, {
      resolveTask: (workerSessionId) => tasks.get(workerSessionId)
    });
    return {
      repositoryId: scope.repositoryId,
      project: { id: scope.project.id, name: scope.project.name },
      mainHeadOid: inspection.mainHeadOid,
      eligibleWorktrees: candidates.eligible,
      excludedWorktrees: candidates.excluded,
      eligibleAgents: agents,
      latestRun: presentedRun
    };
  }

  async #reconcileResolvedRun(run, inspection) {
    if (run && !await this.#matchesRun(run, inspection.projectGitBinding)) return null;
    if (!run || !["conflict_resolution_preparing", "conflict_resolution_running"].includes(run.status)) {
      return run;
    }
    const conflictItems = run.items.filter((item) => item.status === "conflict");
    if (conflictItems.length === 0) return run;
    const worktrees = new Map((inspection.worktrees ?? []).map((worktree) => [worktree.worktreeId, worktree]));
    if (!conflictItems.every((item) => worktrees.get(item.worktreeId)?.mergedIntoMain === true)) {
      return run;
    }
    for (const item of conflictItems) {
      (await this.store.updateRepositoryIntegrationItem(run.id, item.worktreeId, {
        status: "integrated",
        mergedMainHead: inspection.mainHeadOid,
        conflictFiles: [],
        error: null
      }));
    }
    const reconciled = (await this.store.updateRepositoryIntegrationRun(run.id, {
      status: "integrated",
      mainHeadAfter: inspection.mainHeadOid,
      completedAt: new Date().toISOString(),
      error: null
    }));
    this.onEvent("RepositoryWorktreeConflictResolutionCompleted", { run: reconciled });
    return reconciled;
  }
}

export function conflictFilesFromError(error) {
  const text = [error?.message, error?.stderr, error?.stdout].filter(Boolean).join("\n");
  const files = new Set();
  for (const line of text.split(/\r?\n/)) {
    const conflict = line.match(/CONFLICT \([^)]*\): .*? in (.+)$/);
    if (conflict?.[1]) files.add(conflict[1].trim());
  }
  return [...files];
}

export function integrationCounts(items = []) {
  const count = (states) => items.filter((item) => states.includes(item.status)).length;
  return {
    total: items.length,
    integrated: count(["integrated", "already_integrated"]),
    conflicts: count(["conflict"]),
    failed: count(["failed"]),
    pending: count(["pending", "merging"])
  };
}

// One provider-neutral wire contract is shared by the repository integration API
// and the revisioned control-plane snapshot. Store rows deliberately omit
// derived labels/counts, so they must never be exposed directly to clients.
export function presentRepositoryIntegrationRun(run, options = {}) {
  if (!run) return null;
  const resolveTask = options.resolveTask ?? (() => null);
  const items = (run.items ?? []).map((item) => ({
    ...item,
    taskTitle: resolveTask(item.workerSessionId)?.title
      ?? item.taskTitle
      ?? item.workerSessionId
  }));
  return {
    ...run,
    items,
    counts: integrationCounts(items)
  };
}
