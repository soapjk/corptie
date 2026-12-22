export class WorkerSessionExecutionOrchestratorError extends Error {
  constructor(code, message, statusCode = 400) {
    super(message);
    this.name = "WorkerSessionExecutionOrchestratorError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

// Owns the product-level start/recovery sequence. Git preparation is kept
// provider-neutral; only an existing Session's route transition and resume are
// delegated to the shared Agent Provider contracts.
export class WorkerSessionExecutionOrchestrator {
  constructor(options = {}) {
    this.getWorkerSession = options.getWorkerSession;
    this.getSession = options.getSession;
    this.getSessionRoute = options.getSessionRoute;
    this.ensureWorkspace = options.ensureWorkspace;
    this.switchWorkspace = options.switchWorkspace;
    this.restoreSessionRoute = options.restoreSessionRoute ?? (() => {});
    this.resumeSession = options.resumeSession;
    this.onChanged = options.onChanged ?? (() => {});
    for (const method of [
      "getWorkerSession",
      "getSession",
      "getSessionRoute",
      "ensureWorkspace",
      "switchWorkspace",
      "resumeSession"
    ]) {
      if (typeof this[method] !== "function") {
        throw new TypeError(`WorkerSessionExecutionOrchestrator requires ${method}().`);
      }
    }
  }

  prepareWorkspace(task, session = null) {
    return this.ensureWorkspace({ task, session });
  }

  async restore(workerSessionId) {
    const task = await this.getWorkerSession(requiredText(workerSessionId, "workerSessionId"));
    if (!task) {
      throw new WorkerSessionExecutionOrchestratorError(
        "TASK_NOT_FOUND",
        `Task not found: ${workerSessionId}`,
        404
      );
    }
    const sessionId = requiredOptionalText(task.legacy_session_id);
    const session = sessionId ? await this.getSession(sessionId) : null;
    if (!session) {
      throw new WorkerSessionExecutionOrchestratorError(
        "TASK_SESSION_REQUIRED",
        "The Session is no longer available for workspace recovery.",
        409
      );
    }

    if (!session.rawStatus?.workspaceRetired || session.workerSessionId !== task.id || task.deletion_status || session.deletedAt) {
      throw new WorkerSessionExecutionOrchestratorError(
        "WORKSPACE_NOT_RETIRED", "Only a Session with a reclaimed Worktree can rebuild its workspace.", 409
      );
    }
    const route = await this.getSessionRoute(session.id);
    if (!route?.activeBinding) {
      throw new WorkerSessionExecutionOrchestratorError(
        "TASK_SESSION_ROUTE_REQUIRED",
        "The bound Session has no recoverable Workspace route.",
        409
      );
    }
    const workspace = await this.ensureWorkspace({ task, session });

    let transition = null;
    const activePath = requiredOptionalText(route.activeBinding.boundCwd);
    if (workspace.requiresSessionTransition === true
      || route.activeWorkspaceId !== workspace.worktreeId
      || activePath !== workspace.path) {
      transition = await this.switchWorkspace(session.id, workspace.worktreeId);
      if (transition?.status === "waitingForTurn") {
        throw new WorkerSessionExecutionOrchestratorError(
          "TASK_SESSION_BUSY",
          "The bound Session is still processing. Wait for it to become idle before restoring its workspace.",
          409
        );
      }
    }

    await this.restoreSessionRoute(session.id);
    const resumedSession = await this.resumeSession(session.id);
    const updatedWorkerSession = await this.getWorkerSession(task.id);
    this.onChanged("WorkerSessionChanged", {
      action: "execution-restored",
      entity: updatedWorkerSession
    });
    return { task: updatedWorkerSession, session: resumedSession, workspace, transition };
  }
}

function requiredText(value, field) {
  const text = requiredOptionalText(value);
  if (!text) throw new TypeError(`${field} is required.`);
  return text;
}

function requiredOptionalText(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}
