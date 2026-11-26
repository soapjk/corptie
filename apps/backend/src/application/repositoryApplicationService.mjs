export class RepositoryNotFoundError extends Error {
  constructor(repositoryId) {
    super(`Repository not found: ${repositoryId}`);
    this.name = "RepositoryNotFoundError";
    this.code = "REPOSITORY_NOT_FOUND";
    this.repositoryId = repositoryId;
  }
}

// Product-level repository orchestration. Agent Sessions may link to a Repository,
// but none of these operations require a Session or Agent Provider.
export class RepositoryApplicationService {
  constructor(options = {}) {
    this.resolveRepository = options.resolveRepository;
    this.inspectWorkspaces = options.inspectWorkspaces;
    this.inspectWorkspacePushStatus = options.inspectWorkspacePushStatus;
    this.inspectDevelopmentService = options.inspectDevelopmentService;
    this.performDevelopmentServiceAction = options.performDevelopmentServiceAction;
    this.performWorkspaceAction = options.performWorkspaceAction;
    for (const method of [
      "resolveRepository",
      "inspectWorkspaces",
      "inspectWorkspacePushStatus",
      "inspectDevelopmentService",
      "performDevelopmentServiceAction",
      "performWorkspaceAction"
    ]) {
      if (typeof this[method] !== "function") {
        throw new TypeError(`RepositoryApplicationService requires ${method}().`);
      }
    }
  }

  async readRepository(repositoryId) {
    const repository = await this.requireRepository(repositoryId);
    return { repository: { id: repository.id, mainWorkspaceId: repository.mainWorkspaceId ?? null,
      mainPath: repository.mainPath, mainBranch: repository.mainBranch ?? null,
      workspaceCount: repository.workspaceCount ?? null,
      pendingWorkspaceCount: repository.pendingWorkspaceCount ?? null } };
  }

  async listWorkspaces(repositoryId, options = {}) {
    const repository = await this.requireRepository(repositoryId);
    const [status, development] = await Promise.all([
      this.inspectWorkspaces(repository, {
        inspectionLevel: "session",
        activeWorkspaceId: options.activeWorkspaceId,
        reason: options.activeWorkspaceId ? "session_detail" : "worktree_management"
      }),
      this.inspectDevelopmentService(repository)
    ]);
    const pushWorkspaceIds = new Set([
      status.mainWorktreeId,
      typeof options.activeWorkspaceId === "string" ? options.activeWorkspaceId.trim() : ""
    ].filter(Boolean));
    const worktrees = await Promise.all((status.worktrees ?? []).map(async (worktree) => ({
      ...worktree,
      gitHubPush: worktree.availability === "available" && pushWorkspaceIds.has(worktree.worktreeId)
        ? await this.inspectWorkspacePushStatus(repository, worktree)
        : null
    })));
    return {
      repositoryId: repository.id,
      inventory: { ...status, worktrees },
      ...development
    };
  }

  async readDevelopmentService(repositoryId) {
    const repository = await this.requireRepository(repositoryId);
    return {
      repositoryId: repository.id,
      ...(await this.inspectDevelopmentService(repository))
    };
  }

  async runWorkspaceAction(repositoryId, workspaceId, action, input = {}, authority) {
    const repository = await this.requireRepository(repositoryId);
    const normalizedWorkspaceId = typeof workspaceId === "string" ? workspaceId.trim() : "";
    if (!normalizedWorkspaceId) throw new TypeError("A workspaceId is required.");
    const result = await this.performWorkspaceAction(repository, normalizedWorkspaceId, action, input, authority);
    return {
      repositoryId: repository.id,
      workspaceId: normalizedWorkspaceId,
      action,
      result,
      inventory: await this.inspectWorkspaces(repository, {
        inspectionLevel: "session", activeWorkspaceId: normalizedWorkspaceId,
        forceFresh: true,
        reason: `workspace_action_${action}_completed`
      })
    };
  }

  async runDevelopmentServiceAction(repositoryId, action, input = {}) {
    const repository = await this.requireRepository(repositoryId);
    const result = await this.performDevelopmentServiceAction(repository, action, input);
    return {
      repositoryId: repository.id,
      action,
      result,
      ...(await this.inspectDevelopmentService(repository))
    };
  }

  async requireRepository(repositoryId) {
    const normalized = typeof repositoryId === "string" ? repositoryId.trim() : "";
    const repository = normalized ? await this.resolveRepository(normalized) : null;
    if (!repository?.id || !repository?.mainPath) throw new RepositoryNotFoundError(normalized);
    return Object.freeze({ ...repository });
  }
}
