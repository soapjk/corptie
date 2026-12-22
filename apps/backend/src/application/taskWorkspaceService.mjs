// Product-level Workspace preparation for Task execution. A first execution
// has no Session route to recover, so it can go straight to the validating,
// idempotent Worktree ensure operation. Existing Sessions still require a full
// inventory because their previous logical route may be reusable or repairable.
import { measureStartup } from "../utils/startupTiming.mjs";
import { assertTaskWorktree, maintenancePath, projectGitBinding } from "../runtime/projectGitTarget.mjs";

export class WorkerSessionWorkspaceService {
  constructor(options = {}) {
    this.store = options.store;
    this.requireRepository = options.requireRepository;
    this.inspectRepository = options.inspectRepository;
    this.ensureWorktree = options.ensureWorktree;
    this.restoreMissingWorktree = options.restoreMissingWorktree;
    this.accessWorkspace = options.accessWorkspace ?? ((path) => access(path, constants.R_OK | constants.W_OK));
    for (const method of ["requireRepository", "inspectRepository", "ensureWorktree", "restoreMissingWorktree"]) {
      if (typeof this[method] !== "function") {
        throw new TypeError(`WorkerSessionWorkspaceService requires ${method}().`);
      }
    }
    if (!this.store || typeof this.store.getLogicalSessionByLegacySessionId !== "function") {
      throw new TypeError("WorkerSessionWorkspaceService requires a Store with logical Session routes.");
    }
  }

  async ensure({ task, session = null, baseContext = null, startupTiming = null, startupOperationId = null, onDirectoryReady }) {
    if (task.parent_logical_session_id && !session?.id) {
      return { ...(await this.ensureWorktree({ workerSessionId: task.id, startupTiming, ...(startupOperationId ? {startupOperationId} : {}) })), requiresSessionTransition: false };
    }
    const context = (await this.store.getWorkerSessionWorkspaceContext(task));
    if (!context?.workspace) throw workspaceRequiredError();
    const projectId = task.project_id ?? task.projectId ?? context.project?.id;
    // A linked maintenance directory can have a different workspace ID
    // from the repository's original registration.
    const linked = !context.repository && projectId ? await this.store.getProjectGitBinding?.(projectId) : undefined;
    const repositoryId = context.repository?.id ?? linked?.repositoryId;
    if (!repositoryId) throw workspaceCapabilityUnavailableError(context.workspace.workspaceId);
    const binding = await projectGitBinding(this.store, repositoryId, projectId, linked);
    const scope = binding ? { projectId, projectGitBinding: binding } : {};
    let mainPath;
    try {
      mainPath = await measureStartup(startupTiming, "workspace.require-project", async () => binding
        ? maintenancePath(this.store, binding) : (await this.requireRepository(repositoryId)).mainPath);
    } catch (error) {
      if (error?.code !== "REPOSITORY_NOT_FOUND") throw error;
      throw workspaceBindingInvalidError(repositoryId);
    }
    try {
      await measureStartup(startupTiming, "workspace.access-main", () => this.accessWorkspace(mainPath));
    } catch (error) {
      throw workspaceUnavailableError(mainPath, error);
    }

    // The ensure operation independently validates repository identity, main
    // Worktree availability, deterministic branch/path collisions, and the
    // resulting Worktree. A management-grade status scan cannot affect the
    // first-execution decision and previously duplicated that Git work.
    if (!session?.id) {
      return {
        ...(await measureStartup(startupTiming, "workspace.ensure-task-worktree", span => this.ensureWorktree({
          repositoryId,
          workingDirectory: mainPath, ...scope,
          workerSessionId: task.id, ...(span ? { startupTiming: span } : {}),
          ...(onDirectoryReady ? { onDirectoryReady } : {}),
          ...(baseContext ? { baseContext } : {})
        }))),
        requiresSessionTransition: false
      };
    }

    const route = (await this.store.getLogicalSessionByLegacySessionId(session.id));
    const inspection = await this.inspectRepository(mainPath, repositoryId, {
      ...scope,
      inspectionLevel: "session", activeWorkspaceId: route?.activeWorkspaceId
    });
    const previous = route?.activeWorkspaceId
      ? inspection.worktrees.find((candidate) => candidate.worktreeId === route.activeWorkspaceId)
      : null;
    const dedicated = previous && !previous.isMain && previous.worktreeId !== binding?.worktreeId;
    if (dedicated) await assertTaskWorktree(this.store, repositoryId, previous, projectId);
    if (dedicated && previous.availability === "available") {
      return {
        worktreeId: previous.worktreeId,
        path: previous.canonicalPath || previous.path,
        branchName: previous.branchName,
        headOid: previous.headOid,
        reused: true,
        requiresSessionTransition: false
      };
    }
    if (dedicated && route?.logicalSessionId) {
      try {
        const rebuilt = await this.restoreMissingWorktree({ logicalSessionId: route.logicalSessionId });
        return {
          worktreeId: rebuilt.restored.worktreeId,
          path: rebuilt.restored.canonicalPath || rebuilt.restored.path,
          branchName: rebuilt.restored.branchName,
          headOid: rebuilt.restored.headOid,
          reused: false,
          rebuilt: true,
          requiresSessionTransition: true
        };
      } catch (error) {
        throw worktreeRebuildError(task.id, error);
      }
    }
    try {
      return {
        ...(await this.ensureWorktree({
          repositoryId,
          workingDirectory: mainPath, ...scope,
          workerSessionId: task.id,
          ...(baseContext ? { baseContext } : {})
        })),
        rebuilt: true,
        requiresSessionTransition: true
      };
    } catch (error) {
      throw worktreeRebuildError(task.id, error);
    }
  }
}

function workspaceRequiredError() {
  const error = new Error("Task 所属项目的文件空间不存在，无法执行。");
  error.code = "WORKSPACE_REQUIRED";
  error.statusCode = 409;
  return error;
}

function workspaceCapabilityUnavailableError(workspaceId) {
  const error = new Error(`文件空间 ${workspaceId} 没有 Git 能力，不能使用 Git Worktree 执行策略。`);
  error.code = "WORKSPACE_CAPABILITY_UNAVAILABLE";
  error.statusCode = 409;
  return error;
}

function workspaceBindingInvalidError(repositoryId) {
  const error = new Error(`已绑定的 Workspace 记录 ${repositoryId} 已失效。请重新绑定一个已登记的 Git 仓库。`);
  error.code = "WORKSPACE_BINDING_INVALID";
  error.statusCode = 409;
  return error;
}

function workspaceUnavailableError(path, cause) {
  const error = new Error(`已绑定的 Workspace 当前不可访问：${path}。请检查目录、磁盘挂载和读写权限后重试。`);
  error.code = "WORKSPACE_UNAVAILABLE";
  error.statusCode = 409;
  error.cause = cause;
  return error;
}

function worktreeRebuildError(workerSessionId, cause) {
  const detail = typeof cause?.message === "string" && cause.message.trim()
    ? cause.message.trim()
    : "Git did not provide a failure reason.";
  const error = new Error(`无法基于 Task ${workerSessionId} 的任务分支重建 Worktree：${detail}`);
  error.code = "WORKTREE_REBUILD_FAILED";
  error.statusCode = 409;
  error.cause = cause;
  return error;
}
import { constants } from "node:fs";
import { access } from "node:fs/promises";
