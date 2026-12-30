import { DesktopRepositoryDelivery } from "./desktopRepositoryDelivery.mjs";
import { deviceError } from "./clientDeviceAuthority.mjs";
import { integrationCandidate, startIntegrationJob } from "./repositoryWorkspaceHttpApi.mjs";

const WORKSPACE_ACTIONS = new Set([
  "commit", "commit-message", "commit-prepare", "merge", "push", "restart", "synchronize", "git-operation"
]);
const SERVICE_ACTIONS = new Set(["initialize", "update", "profile", "start", "restart", "stop"]);
const JOB_ACTIONS = new Set([
  "cancel", "confirm", "decide-collision", "resolve-conflict", "retry", "commit-policy-prepare", "commit-policy-decisions",
  "commit-policy-residue", "cancel-preview", "rollback", "resume"
]);

/**
 * Provider-neutral Worktree management facade for paired devices. It invokes the
 * same repository services as the desktop routes but exposes only an explicit,
 * permission-gated action allowlist; it never forwards arbitrary HTTP paths.
 */
export class ClientWorktreeManagementAPI {
  constructor({ worktrees, repositoryApplicationService, emit = () => {} }) {
    this.worktrees = worktrees;
    this.repositoryApplicationService = repositoryApplicationService;
    this.emit = emit;
    this.desktop = new DesktopRepositoryDelivery({ worktrees, repositoryApplicationService, emit });
  }

  async repositories() {
    return { repositories: await this.worktrees.repositories() };
  }

  async repository(repositoryId, { forceFresh = false } = {}) {
    return this.worktrees.repository(validId(repositoryId, "INVALID_REPOSITORY_ID"), { forceFresh });
  }

  async diff(repositoryId, worktreeId, path) {
    if (path !== null && (typeof path !== "string" || !path || path.includes("\0") || path.startsWith("/") ||
        path.split("/").some(part => part === ".." || part === "." || !part))) {
      throw deviceError("INVALID_WORKTREE_PATH", 400);
    }
    return this.worktrees.worktreeDiff(validId(repositoryId, "INVALID_REPOSITORY_ID"),
      validId(worktreeId, "INVALID_WORKTREE_ID"), path);
  }

  async gitHubPushStatus(repositoryId, worktreeId) {
    return this.worktrees.worktreeGitHubPushStatus(
      validId(repositoryId, "INVALID_REPOSITORY_ID"),
      validId(worktreeId, "INVALID_WORKTREE_ID")
    );
  }

  async localState(repositoryId, worktreeId, input = null) {
    if (input !== null && (!input || Array.isArray(input) || Object.keys(input).length)) {
      throw deviceError("INVALID_PROJECT_COMMAND", 400);
    }
    const result = await this.worktrees.worktreeLocalState(validId(repositoryId, "INVALID_REPOSITORY_ID"),
      validId(worktreeId, "INVALID_WORKTREE_ID"), { repair: input !== null });
    return { schemaVersion: 1, state: result.state, scope: result.scope, gitStatus: result.gitStatus ?? null, code: result.code ?? null };
  }

  async developmentService(repositoryId) {
    return this.repositoryApplicationService.readDevelopmentService(validId(repositoryId, "INVALID_REPOSITORY_ID"));
  }

  async job(jobId) {
    return { job: await this.worktrees.get(validId(jobId, "INVALID_JOB_ID")) };
  }

  async createPlan(repositoryId, input) {
    return { job: await this.worktrees.preflight(validId(repositoryId, "INVALID_REPOSITORY_ID"), input) };
  }

  async branches(repositoryId, target, { readOnly = false } = {}) {
    const service = this.worktrees.repositoryBranches;
    return target === null ? service.list(repositoryId, { readOnly }) : service.compareToTarget(repositoryId, target);
  }

  async branchAction(repositoryId, input) {
    repositoryId = validId(repositoryId, "INVALID_REPOSITORY_ID");
    let request;
    if (input?.action === "checkout" && typeof input.branch === "string") {
      request = { action: "checkout", branch: input.branch };
    } else if (input?.action === "delete_merged") {
      request = { action: "delete_merged", target: input.target, branches: input.branches };
    } else throw deviceError("INVALID_ACTION", 400);
    const result = await this.worktrees.repositoryBranches.perform(repositoryId, request);
    this.emit("WorktreeGitOperationChanged", { repositoryId, branch: request.branch, action: request.action });
    return result;
  }

  async createCandidate(repositoryId, input) {
    return integrationCandidate(this.worktrees, validId(repositoryId, "INVALID_REPOSITORY_ID"), input);
  }

  async startCandidate(repositoryId, input) {
    return startIntegrationJob(this.worktrees, validId(repositoryId, "INVALID_REPOSITORY_ID"), input);
  }

  async deleteWorktree(repositoryId, worktreeId, input = {}) {
    repositoryId = validId(repositoryId, "INVALID_REPOSITORY_ID");
    worktreeId = validId(worktreeId, "INVALID_WORKTREE_ID");
    const result = await this.worktrees.deleteWorktree(repositoryId, worktreeId, input);
    this.emit("WorktreeDeleted", { repositoryId, worktreeId, result });
    return { result };
  }

  async workspaceAction(repositoryId, worktreeId, action, input) {
    repositoryId = validId(repositoryId, "INVALID_REPOSITORY_ID");
    worktreeId = validId(worktreeId, "INVALID_WORKTREE_ID");
    if (!WORKSPACE_ACTIONS.has(action)) throw deviceError("ROUTE_NOT_AVAILABLE", 404);
    if (action === "git-operation") {
      const result = await this.worktrees.handleWorktreeGitOperation(repositoryId, worktreeId, input);
      this.emit("WorktreeGitOperationChanged", { repositoryId, worktreeId, result });
      return { result };
    }
    const result = await this.repositoryApplicationService.runWorkspaceAction(repositoryId, worktreeId, action, input, {kind:"paired_device"});
    this.emit("RepositoryWorkspaceChanged", { repositoryId, workspaceId: worktreeId, action, result });
    return result;
  }

  async developmentServiceAction(repositoryId, action, input) {
    repositoryId = validId(repositoryId, "INVALID_REPOSITORY_ID");
    if (!SERVICE_ACTIONS.has(action)) throw deviceError("ROUTE_NOT_AVAILABLE", 404);
    const result = await this.repositoryApplicationService.runDevelopmentServiceAction(repositoryId, action, input);
    this.emit("RepositoryDevelopmentServiceChanged", { repositoryId, action, result });
    return result;
  }

  async jobAction(jobId, action, input) {
    jobId = validId(jobId, "INVALID_JOB_ID");
    if (!JOB_ACTIONS.has(action)) throw deviceError("ROUTE_NOT_AVAILABLE", 404);
    if (action === "cancel-preview") return this.worktrees.prepareRollback(jobId);
    const job = action === "decide-collision" ? await this.worktrees.decideCollision(jobId,input)
      : action === "resume" ? await this.worktrees.resumeRollbackReview(jobId)
      : action === "rollback" ? await this.worktrees.confirmRollback(jobId, input) : action === "confirm"
      ? await this.worktrees.confirm(jobId, input)
      : action === "cancel"
        ? await this.worktrees.cancel(jobId, input)
        : action === "commit-policy-decisions"
          ? await this.worktrees.resolveCommitPolicy(jobId, input)
        : action === "commit-policy-prepare"
          ? await this.worktrees.prepareCommitPolicyResolution(jobId)
        : action === "commit-policy-residue"
          ? await this.worktrees.resolveCommitPolicyResidue(jobId, input)
        : action === "resolve-conflict"
          ? await this.worktrees.resolveConflictWithAgent(jobId)
          : await this.worktrees.retry(jobId);
    return { job };
  }
}

function validId(value, code) {
  if (typeof value !== "string" || !value || value.length > 512) throw deviceError(code, 400);
  return value;
}
