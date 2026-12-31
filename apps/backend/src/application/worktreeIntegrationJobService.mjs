import { integrationWriteWorktreeIds } from "../domain/worktreeCreationScope.mjs";
import { isSessionDelivery } from "../domain/childDeliveryActor.mjs";
import {asyncMap} from "../utils/asyncCollections.mjs";
import {withWorktreeOperationLock} from "../runtime/worktreeOperationLock.mjs";
import {isWorkspaceOutcomeUnknown} from "./projectWorkspaceOutcome.mjs";
import { createHash, randomUUID } from "node:crypto";
import { readWorktreeFileDiff } from "../runtime/worktreeFileDiff.mjs";
import { inspectGitWorkspace } from "../utils/gitWorktreeInventory.mjs";
import { hasUnmergedEntries } from "../utils/gitWorktreeOperationState.mjs";
import { ensureRepositoryLocalState, inspectRepositoryLocalState, rollbackRepositoryLocalState, verifyRepositoryLocalState } from "../runtime/repositoryLocalStateDirectory.mjs";
import { deliveryMergeTarget, deliveryOwnsWorktree, TaskWorktreeHierarchyService } from "./taskWorktreeHierarchyService.mjs";
import { WorktreeIntegrationGraph } from "./worktreeIntegrationGraph.mjs";
import { unresolvedMergeTarget } from "./worktreeExecutionBarrier.mjs";
import { MARKDOWN_COMMIT_ACTIONS, validateDecisions } from "./markdownCommitPolicyService.mjs";
import { redactInlineSecrets } from "../utils/providerRawMetadata.mjs";
import { integrationRollbackTargets } from "../domain/integrationRollbackPlan.mjs";
import { assertGitBindingCurrent, assertTaskWorktree, gitTargetError, gitWriteBinding, maintenanceBinding,
  maintenanceTree, projectGitBinding, sameGitBinding, sourceGitBinding } from "../runtime/projectGitTarget.mjs";

const ACTIVE_JOB_STATUSES = Object.freeze([
  "queued", "running", "paused", "cancellation_requested", "replanning"
]);
const DEFAULT_CANDIDATE_TTL_MS = 120_000;
const MAX_CANDIDATE_TTL_MS = 300_000;
const MAX_CACHED_CANDIDATES = 128;
const MAX_CACHED_CANDIDATES_PER_REPOSITORY = 8;
const PLAN_FINGERPRINT_VERSION = 1;
const START_REQUEST_FINGERPRINT_VERSION = 1;

export class WorktreeIntegrationJobError extends Error {
  constructor(code, message, statusCode = 400, details = {}) {
    super(message);
    this.name = "WorktreeIntegrationJobError";
    this.code = code;
    this.statusCode = statusCode;
    Object.assign(this, details);
  }
}

// Repository-wide Git integration is a repository capability. It deliberately has
// no Agent Provider dependency: Sessions and Tasks are presentation links.
export class WorktreeIntegrationJobService {
  constructor(options = {}) {
    this.store = options.store;
    this.reclaimConflictWorkerSession = options.reclaimConflictWorkerSession;
    this.stopConflictWorkerSession = options.stopConflictWorkerSession;
    this.repositoryBranches = options.repositoryBranches;
    this.conflictCleanupRuns = new Map();
    this.conflictCleanupTimers = new Map();
    this.conflictJobsBySession = new Map();
    this.assertRepositoryWritable=options.assertRepositoryWritable ?? (()=>{});
    this.hierarchy = new TaskWorktreeHierarchyService({store:this.store});
    this.integrationGraph = new WorktreeIntegrationGraph({ store: this.store, hierarchy: this.hierarchy });
    this.inspectRepository = options.inspectRepository;
    this.inspectRepositorySummary = options.inspectRepositorySummary ?? options.inspectRepository;
    this.inspectGitHubPushStatus = options.inspectGitHubPushStatus ?? null;
    this.recoverGitOperation = options.recoverGitOperation;
    this.commitChanges = options.commitChanges;
    this.inspectCommitPolicyFiles = options.inspectCommitPolicyFiles;
    this.ignoreCommitPolicyFile = options.ignoreCommitPolicyFile;
    this.deleteCommitPolicyFile = options.deleteCommitPolicyFile;
    this.convertCommitPolicyFileToArtifact = options.convertCommitPolicyFileToArtifact;
    this.allowCommitPolicyFileTracking = options.allowCommitPolicyFileTracking;
    this.resolveCommitPolicyResidueFile = options.resolveCommitPolicyResidueFile ?? null;
    this.inspectCommitProtection = options.inspectCommitProtection;
    this.mergeSource = options.mergeSource;
    this.reconcileMergeEffect = options.reconcileMergeEffect;
    this.readMergeText = options.readMergeText;
    this.abortMerge = options.abortMerge;
    this.captureRollbackBaseline = options.captureRollbackBaseline;
    this.inspectRollbackTarget = options.inspectRollbackTarget ?? null;
    this.rollbackTarget = options.rollbackTarget ?? null;
    this.rollbackReviews = new Map();
    this.activeRollbacks = new Set();
    this.verifySyncResult = options.verifySyncResult;
    this.abortSyncSource = options.abortSyncSource;
    this.rebaseSource = options.rebaseSource ?? null;
    this.inspectSyncWorktree = options.inspectSyncWorktree ?? null;
    this.syncConcurrency = Math.max(1, Math.min(4, Math.floor(Number(options.syncConcurrency) || 3)));
    this.fastForwardSource = options.fastForwardSource ?? null;
    this.prepareConvergence = options.prepareConvergence ?? null;
    this.cleanupConvergence = options.cleanupConvergence ?? null;
    this.allocateConflictSessionWorkspace = options.allocateConflictSessionWorkspace;
    this.notifyConflictPreparationFailure = options.notifyConflictPreparationFailure;
    this.inspectLegacyConflict = options.inspectLegacyConflict;
    this.prepareConflictResolution = options.prepareConflictResolution;
    this.inspectConflictResolution = options.inspectConflictResolution;
    this.missingMergeHeads = options.missingMergeHeads;
    this.inspectMainIntegrationCompletion = options.inspectMainIntegrationCompletion ?? null;
    this.launchConflictResolution = options.launchConflictResolution;
    this.removeWorktree = options.removeWorktree;
    this.removeStaleRegistration = options.removeStaleRegistration;
    this.isSessionActive = options.isSessionActive ?? (() => false);
    this.onDeletionFailure = options.onDeletionFailure ?? (() => {});
    this.onEvent = options.onEvent ?? (() => {});
    this.authorizeAutomaticFollow = options.authorizeAutomaticFollow ?? (() => false);
    this.activeJobs = new Map();
    this.writingTrees = new Set();
    this.itemUpdates = new Map();
    this.dispatchSafetyChecks = new Map();
    this.activeConflictResolutions = new Map();
    this.integrationCandidates = new Map();
    this.repositoryStartOperations = new Map();
    this.candidateTtlMs = Math.max(1_000, Math.min(
      Number(options.candidateTtlMs) || DEFAULT_CANDIDATE_TTL_MS,
      MAX_CANDIDATE_TTL_MS
    ));
    this.now = options.now ?? (() => Date.now());
    this.maxConflictFallbackAttempts = Math.max(1, Math.min(Number(options.maxConflictFallbackAttempts) || 3, 10));
    for (const name of [
      "inspectRepository",
      "inspectCommitProtection",
      "commitChanges",
      "inspectCommitPolicyFiles",
      "ignoreCommitPolicyFile",
      "deleteCommitPolicyFile",
      "convertCommitPolicyFileToArtifact",
      "allowCommitPolicyFileTracking",
      "recoverGitOperation",
      "mergeSource",
      "abortMerge",
      "prepareConflictResolution",
      "inspectConflictResolution",
      "launchConflictResolution"
    ]) {
      if (typeof this[name] !== "function") throw new TypeError(`${name}() is required.`);
    }
    for (const name of [
      "getWorktreeIntegrationJobByIdempotencyKey",
      "createWorktreeIntegrationJobIdempotently"
    ]) {
      if (typeof this.store?.[name] !== "function") throw new TypeError(`store.${name}() is required.`);
    }
  }

  async repositories() {
    return this.store.listWorktreeRepositorySummaries();
  }

  async repository(repositoryId, options = {}) {
    const repository = (await this.#requireRepository(repositoryId));
    const binding = await projectGitBinding(this.store, repository.id, options.projectId, options.projectGitBinding);
    if (binding) options = { ...options, projectGitBinding: binding };
    const inspection = await this.inspectRepositorySummary(repository.id, options);
    const associated = await this.#associate(inspection, { userFacing: true });
    const inventory = this.store.getWorkerSessionDeliveryBinding
      ? await this.hierarchy.decorateInspection({ ...associated, repositoryId }) : associated;
    return {
      repository: { ...(await this.store.listWorktreeRepositorySummaries(repository.id))[0],
        ...(binding ? { mainPath: inventory.mainPath, mainWorktreeId: binding.worktreeId, mainBranch: binding.branchName } : {}) },
      // GitHub inspection executes many Git commands per Worktree. Keep the
      // management inventory fast and load push state only for the Worktree
      // the user actually selects.
      inventory: {
        ...inventory,
        worktrees: inventory.worktrees.map((worktree) => ({ ...worktree, gitHubPush: null }))
      },
      latestJob: (await (async () => {
        const latest = (await this.store.getLatestWorktreeIntegrationJob(repository.id));
        if (options.projectId && !sameGitBinding(latest?.details?.plan?.projectGitBinding, binding)) return null;
        if (options.readOnly) return latest ? presentJob(latest) : null;
        if (latest && canReconcileMerge(latest)) {
          const targetId = latest.details.plan.targetWorktreeId ?? latest.details.plan.mainWorktreeId;
          const target = inventory.worktrees.find(tree => tree.worktreeId === targetId);
          if (target && !target.conflictFiles?.length && !target.operationState) {
            try { return await this.get(latest.id); }
            catch (error) {
              if (error.code === "INTEGRATION_JOB_NOT_FOUND") return null;
              throw error;
            }
          }
        }
        return latest ? presentJob(await this.#reconcileConflictResolution(latest)) : null;
      })())
    };
  }

  async worktreeDiff(repositoryId, worktreeId, path) {
    const tree = await this.store.getGitWorktree(worktreeId, repositoryId);
    if (tree?.availability !== "available") {
      throw new WorktreeIntegrationJobError("WORKTREE_UNAVAILABLE", "Worktree unavailable.", 409);
    }
    const identity = await inspectGitWorkspace(tree.path);
    if (identity.repositoryId !== repositoryId || identity.worktreeId !== worktreeId) {
      throw new WorktreeIntegrationJobError("WORKTREE_IDENTITY_CHANGED", "Worktree binding changed.", 409);
    }
    return readWorktreeFileDiff(identity.canonicalPath, path);
  }

  async worktreeLocalState(repositoryId, worktreeId, { repair = false } = {}) {
    const repository = (await this.#requireRepository(repositoryId));
    const inventory = await this.inspectRepository(repository.id, { forceFresh: true, worktreeIds: [worktreeId] });
    const tree = inventory.worktrees.find(item => item.worktreeId === worktreeId);
    if (!tree || tree.availability !== "available") {
      throw new WorktreeIntegrationJobError("WORKTREE_UNAVAILABLE", "The selected Worktree is unavailable.", 409);
    }
    const identity = await inspectGitWorkspace(tree.path);
    if (identity.repositoryId !== repository.id || identity.worktreeId !== worktreeId) {
      throw new WorktreeIntegrationJobError("WORKTREE_IDENTITY_CHANGED", "Worktree binding changed. Refresh before retrying.", 409);
    }
    const scope = tree.isMain ? "projectShared" : "worktreeLocal";
    if (!repair) return inspectRepositoryLocalState(identity.canonicalPath, { scope });
    let prepared;
    try {
      prepared = await ensureRepositoryLocalState(identity.canonicalPath, { scope });
      const current = await inspectGitWorkspace(identity.canonicalPath);
      (await this.#requireRepository(repositoryId));
      if (current.repositoryId !== repository.id || current.worktreeId !== worktreeId) {
        throw new WorktreeIntegrationJobError("WORKTREE_IDENTITY_CHANGED", "Worktree identity changed during repair.", 409);
      }
      return await verifyRepositoryLocalState(prepared);
    } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
      let recovery = error.localStateRecovery;
      if (prepared) {
        try {
          if (rollbackRepositoryLocalState(prepared).retained) recovery = { code: "LOCAL_STATE_ADOPTED" };
        } catch (cleanup) {
      if(isWorkspaceOutcomeUnknown(cleanup))throw cleanup; recovery = { code: cleanup.code }; }
      }
      if (recovery) {
        error.recoveryCode = recovery.code;
        (await this.store.setRuntimeState?.(`worktree-local-state-recovery:${repositoryId}:${worktreeId}`,
          { root: identity.canonicalPath, code: recovery.code }));

      }
      throw error;
    }
  }

  async worktreeGitHubPushStatus(repositoryId, worktreeId) {
    const repository = (await this.#requireRepository(repositoryId));
    const worktree = await this.store.getGitWorktree(worktreeId, repository.id);
    if (!worktree) {
      throw new WorktreeIntegrationJobError(
        "WORKTREE_NOT_FOUND",
        "The selected Worktree no longer exists.",
        404
      );
    }
    return {
      repositoryId: repository.id,
      worktreeId: worktree.worktreeId,
      gitHubPush: await this.#gitHubPushStatus(worktree)
    };
  }

  async handleWorktreeGitOperation(repositoryId, worktreeId, input = {}) {
    const repository = (await this.#requireRepository(repositoryId));
    const inspection = await this.inspectRepository(repository.id, { forceFresh: true, worktreeIds: [worktreeId] });
    const worktree = inspection.worktrees.find((entry) => entry.worktreeId === worktreeId);
    if (!worktree) {
      throw new WorktreeIntegrationJobError("WORKTREE_NOT_FOUND", "The selected Worktree no longer exists.", 404);
    }
    if (worktree.availability !== "available") {
      throw new WorktreeIntegrationJobError("WORKTREE_UNAVAILABLE", "The selected Worktree is unavailable.", 409);
    }
    if (!worktree.operationState) {
      throw new WorktreeIntegrationJobError(
        "GIT_OPERATION_NOT_FOUND",
        "The Git operation has already finished or was aborted. Refreshing will clear this state.",
        409
      );
    }
    const action = String(input.action ?? "").trim();
    const expectedOperation = String(input.expectedOperation ?? "").trim();
    if (!["continue", "abort"].includes(action)) {
      throw new WorktreeIntegrationJobError("GIT_OPERATION_ACTION_INVALID", "Choose continue or abort.", 400);
    }
    if (!expectedOperation || expectedOperation !== worktree.operationState) {
      throw new WorktreeIntegrationJobError(
        "GIT_OPERATION_CHANGED",
        "The Git operation changed after it was displayed. Refresh before acting.",
        409
      );
    }
    try {
      for (const job of await this.store.listWorktreeIntegrationJobsForWorktree?.(repository.id, worktreeId) ?? []) {
        if (ACTIVE_JOB_STATUSES.includes(job.status)) await this.#assertPlanBinding(job.details.plan);
      }
      const result = await this.recoverGitOperation({
        repositoryId: repository.id,
        ...(worktree.projectGitBinding ? { projectGitBinding: worktree.projectGitBinding } : {}),
        path: worktree.path,
        action,
        expectedOperation,
        expectedHead: input.expectedHead
      });
      // A completed Git operation must not look retryable if refreshing its job fails.
      try {
        const jobs = await this.store.listWorktreeIntegrationJobsForWorktree?.(repository.id, worktreeId) ?? [];
        for (const job of jobs) if (job.status === "paused") await this.reconcileDispatchSafety(job.id);
      } catch (error) {
        console.warn("[worktree-integration] post-operation reconciliation deferred", error.code ?? error.message);
      }
      return result;
    } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
      if (error instanceof WorktreeIntegrationJobError) throw error;
      throw new WorktreeIntegrationJobError(
        error?.code ?? "GIT_OPERATION_RECOVERY_FAILED",
        error?.message ?? "The Git operation could not be updated.",
        409,
        { conflictFiles: error?.conflictFiles }
      );
    }
  }

  async deleteWorktree(repositoryId, worktreeId, input = {}) {
    const requestedRepositoryId = String(repositoryId ?? "").trim();
    const requestedWorktreeId = String(worktreeId ?? "").trim();
    try {
      const repository = (await this.#requireRepository(requestedRepositoryId));
      if (typeof this.removeWorktree !== "function") {
        throw new TypeError("removeWorktree() is required for Worktree deletion.");
      }
      const inspection = await this.inspectRepository(repository.id, { forceFresh: true, worktreeIds: [requestedWorktreeId] });
      const inspectedWorktree = inspection.worktrees.find((entry) => entry.worktreeId === requestedWorktreeId);
      if (!inspectedWorktree) {
        throw new WorktreeIntegrationJobError("WORKTREE_NOT_FOUND", "The selected Worktree no longer exists.", 404);
      }
      await assertTaskWorktree(this.store, repository.id, inspectedWorktree, input.projectId);
      const deletionState = (await this.#deletionState(inspectedWorktree));
      const { worktree, blocker } = deletionState;
      if (blocker) {
        throw new WorktreeIntegrationJobError(blocker.code, blocker.reason, 409);
      }
      const registrationOnly = input.action === "remove_stale_registration";
      if ((input.action != null && !["remove_worktree", "remove_stale_registration"].includes(input.action))
        || registrationOnly !== (worktree.cleanupAction?.kind === "remove_stale_registration" && worktree.cleanupAction.available === true)) {
        throw new WorktreeIntegrationJobError("WORKTREE_SCOPE_CHANGED", "The cleanup action changed. Refresh and review it again.", 409);
      }
      const remove = registrationOnly ? this.removeStaleRegistration : this.removeWorktree;
      if (typeof remove !== "function") throw new WorktreeIntegrationJobError("CLEANUP_NOT_SUPPORTED", "This cleanup action is unavailable.", 409);
      const removal = await remove({
        repositoryId: repository.id,
        ...(worktree.projectGitBinding ? { projectGitBinding: worktree.projectGitBinding } : {}),
        mainPath: inspection.mainPath,
        worktreeId: worktree.worktreeId,
        ignoreLogicalSessionIds: deletionState.releasableLogicalSessionIds
      });
      for (const id of deletionState.releasableLogicalSessionIds) {
        await this.store.retireLogicalSessionWorkspace(id, worktree.worktreeId);
      }
      return deletionResult(worktree, "removed", null, null, removal);
    } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
      const reportedError = !(error instanceof WorktreeIntegrationJobError) && isDeletionBlockerCode(error?.code)
        ? new WorktreeIntegrationJobError(error.code, error.message, 409)
        : error;
      this.#reportDeletionFailure(requestedRepositoryId, requestedWorktreeId, reportedError);
      throw reportedError;
    }
  }

  async cleanupMergedWorktrees(repositoryId, input = {}) {
    const repository = (await this.#requireRepository(repositoryId));
    if (typeof this.removeWorktree !== "function") {
      throw new TypeError("removeWorktree() is required for Worktree cleanup.");
    }
    const inspection = await this.inspectRepository(repository.id, { forceFresh: true, worktreeIds: input.worktreeIds ?? [],
      ...(input.projectId ? { projectId: input.projectId } : {}) });
    const removed = [];
    const skipped = [];
    const failed = [];
    const confirmedWorktreeIds = new Set(Array.isArray(input.worktreeIds)
      ? input.worktreeIds.map((value) => String(value).trim()).filter(Boolean)
      : []);
    const candidates = (await asyncMap(inspection.worktrees
      .filter((worktree) => !worktree.isMain),async (worktree) => (await this.#deletionState(worktree))))
      .sort((left, right) => `${left.worktree.branchName ?? ""}\0${left.worktree.path}`
        .localeCompare(`${right.worktree.branchName ?? ""}\0${right.worktree.path}`));
    for (const deletionState of candidates) {
      const { worktree, blocker } = deletionState;
      if (blocker) {
        skipped.push(deletionResult(worktree, "skipped", blocker.code, blocker.reason));
        continue;
      }
      if (worktree.cleanupAction?.kind === "remove_stale_registration" || !confirmedWorktreeIds.has(worktree.worktreeId)) {
        skipped.push(deletionResult(worktree, "skipped", "NOT_IN_CONFIRMED_SCOPE", "This Worktree was not included in the confirmed cleanup scope."));
        continue;
      }
      try {
        await assertTaskWorktree(this.store, repository.id, worktree, input.projectId);
        await assertGitBindingCurrent(this.store, worktree.projectGitBinding);
        const removal = await this.removeWorktree({
          repositoryId: repository.id,
          ...(worktree.projectGitBinding ? { projectGitBinding: worktree.projectGitBinding } : {}),
          mainPath: inspection.mainPath,
          worktreeId: worktree.worktreeId,
          ignoreLogicalSessionIds: deletionState.releasableLogicalSessionIds
        });
        for (const id of deletionState.releasableLogicalSessionIds) {
          await this.store.retireLogicalSessionWorkspace(id, worktree.worktreeId);
        }
        removed.push(deletionResult(worktree, "removed", null, null, removal));
      } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
        this.#reportDeletionFailure(repository.id, worktree.worktreeId, error);
        const target = isDeletionBlockerCode(error?.code) ? skipped : failed;
        target.push(deletionResult(
          worktree,
          target === skipped ? "skipped" : "failed",
          error?.code ?? "WORKTREE_DELETE_FAILED",
          error?.message ?? "The Worktree could not be removed."
        ));
      }
    }
    return {
      removed,
      skipped,
      failed,
      counts: { removed: removed.length, skipped: skipped.length, failed: failed.length }
    };
  }

  async preflight(repositoryId, options = {}, replacesReplanningJobId = null) {
    const repository = (await this.#requireRepository(repositoryId));
    const built = await this.#buildPlan(repository, options);
    await this.assertRepositoryWritable(repository.id, this.#writeScope({details:built}));
    if (options.automaticFollow && !await this.authorizeAutomaticFollow({ repositoryId: repository.id,
      details: { plan: built.plan, automaticFollow: options.automaticFollow } })) {
      throw new WorktreeIntegrationJobError("AUTO_FOLLOW_NOT_AUTHORIZED", "Automatic follow is disabled or its binding changed.", 409);
    }
    let job = (await this.store.createWorktreeIntegrationJob({
      repositoryId: repository.id,
      replacesReplanningJobId,
      planFingerprint: built.planFingerprint,
      fingerprintVersion: PLAN_FINGERPRINT_VERSION,
      status: built.noWorkRequired ? "completed" : "awaiting_confirmation",
      phase: built.noWorkRequired ? "completed" : "preflight_complete",
      details: {
        rollbackBaselines: {},
        plan: built.plan,
        ...(options.automaticFollow ? { automaticFollow: options.automaticFollow } : {}),
        currentWorktreeId: null,
        progress: progressFor(built.plan.items),
        audit: [{
          at: new Date().toISOString(),
          event: built.noWorkRequired ? "preflight_no_changes" : "preflight_created",
          planFingerprint: built.planFingerprint
        }]
      }
    }));
    if (built.noWorkRequired) {
      job = (await this.store.transitionWorktreeIntegrationJob(job, { completedAt: new Date().toISOString() }));
      await this.store.retireWorktreeIntegrationJob?.(job.id);
    }
    return presentJob(job);
  }

  async #buildPlan(repository, options = {}, inspectionOptions = {}) {
    const sourceIds = Array.isArray(options.sourceWorktreeIds) ? options.sourceWorktreeIds : [];
    const root = options.taskScope?.rootWorkerSessionId && await this.store.getWorkerSession?.(options.taskScope.rootWorkerSessionId);
    const projectId = root?.project_id ?? options.projectId;
    if (options.projectId && projectId !== options.projectId) throw gitTargetError("PROJECT_GIT_SCOPE_MISMATCH");
    // A one-click selection can consist entirely of unowned local branches.
    // The explicit target then supplies the project and its reviewed revision.
    const participants = options.operationType === "integrate" ? [options.targetWorktreeId, ...sourceIds] : sourceIds;
    const binding = await sourceGitBinding(this.store, repository.id, participants, projectId, options.projectGitBinding);
    const child = ["merge_children", "sync_children"].includes(options.taskScope?.action);
    if (binding) {
      if (options.operationType && !child && options.operationType !== "converge") {
        // Never silently redirect an explicit, possibly stale target.
        if (options.targetWorktreeId && options.targetWorktreeId !== binding.worktreeId) throw gitTargetError();
        options = { ...options, targetWorktreeId: binding.worktreeId };
      }
      inspectionOptions = { ...inspectionOptions, projectId: binding.projectId, projectGitBinding: binding };
    }
    const built = await this.#buildScopedPlan(repository, options, inspectionOptions);
    if (binding) {
      built.plan.projectGitBinding = binding;
      built.plan.projectId = binding.projectId;
      built.planFingerprint = fingerprint(built.plan);
    }
    await this.#assertPlanBinding(built.plan);
    return built;
  }

  async #planInspection(repository, options, selected = null) {
    const inspection = await this.inspectRepository(repository.id, options);
    const binding = options.projectGitBinding;
    const bindings = await this.store.listProjectGitBindings?.(repository.id) ?? [];
    if (!binding && !bindings.length) return this.#associate(inspection);
    const main = maintenanceTree(inspection.worktrees, binding);
    if (binding && inspection.projectGitBinding && !sameGitBinding(inspection.projectGitBinding, binding)) throw gitTargetError();
    if (!selected && !binding && main && maintenanceBinding(bindings, main)) throw gitTargetError("PROJECT_GIT_SCOPE_MISMATCH");
    const worktrees = [];
    for (const tree of inspection.worktrees) {
      if (selected && !selected.has(tree.worktreeId)) continue;
      const protectedBy = maintenanceBinding(bindings, tree);
      const owner = protectedBy?.projectId ?? tree.projectId ?? await this.store.getWorktreeProjectId?.(tree.worktreeId);
      const ownTarget = binding && tree.worktreeId === binding.worktreeId;
      const unboundSource = owner === null && options.integrationSourceIds?.includes(tree.worktreeId);
      const foreign = binding ? !unboundSource && (owner !== binding.projectId || tree.isMain)
        : bindings.some(row => row.projectId === owner);
      if (!ownTarget && (protectedBy || foreign)) {
        if (selected) throw gitTargetError(protectedBy ? "PROJECT_MAINTENANCE_WORKTREE" : "PROJECT_GIT_SCOPE_MISMATCH");
        continue;
      }
      worktrees.push(tree);
    }
    return this.#associate({ ...inspection, worktrees, ...(binding ? { projectGitBinding: binding,
      mainWorktreeId: main.worktreeId, mainHeadOid: main.headOid, mainBranch: main.branchName, mainPath: main.path } : {}) });
  }

  async #assertPlanBinding(plan, { checkOwners = false, sourceId } = {}) {
    const binding = plan.projectGitBinding;
    await assertGitBindingCurrent(this.store, binding);
    const bindings = await this.store.listProjectGitBindings?.(plan.repositoryId) ?? [];
    if (!binding && !bindings.length) return;
    const targetId = plan.orchestration?.mainWorktreeId ?? plan.targetWorktreeId ?? plan.mainWorktreeId;
    for (const item of plan.items) {
      const protection = maintenanceBinding(bindings, item);
      if (protection && (item.worktreeId !== targetId || item.worktreeId !== binding?.worktreeId
        || item.branchName !== binding.branchName || !sameGitBinding(protection, binding)
        || plan.operationType === "converge")) throw gitTargetError();
      if ((!binding || checkOwners || item.worktreeId === sourceId) && this.store.getWorktreeProjectId
        && item.worktreeId !== binding?.worktreeId) {
        const owner = await this.store.getWorktreeProjectId(item.worktreeId);
        if (owner === null && plan.orchestration?.requestedWorktreeIds?.includes(item.worktreeId)) continue;
        if (binding ? owner !== binding.projectId : owner && bindings.some(row => row.projectId === owner)) throw gitTargetError();
      }
    }
  }

  async #buildScopedPlan(repository, options, inspectionOptions) {
    if (options.operationType === "integrate") return (await this.#buildIntegrationGraphPlan(repository, options, inspectionOptions));
    const branchOperation = normalizeBranchOperation(options);
    if (branchOperation) {
      const plan = await this.#buildBranchOperationPlan(repository, branchOperation, inspectionOptions);
      return { plan, planFingerprint: fingerprint(plan), noWorkRequired: false };
    }
    const inspection = await this.#planInspection(repository, inspectionOptions);
    (await this.store.assertStandaloneWorktreeMutation?.({worktreeIds:inspection.worktrees.map(w=>w.worktreeId)}));
    const ordered = inspection.worktrees.map(tree => inspection.projectGitBinding
      ? { ...tree, actualIsMain: tree.isMain, isMain: tree.worktreeId === inspection.mainWorktreeId } : tree).sort((left, right) => {
      if (left.isMain !== right.isMain) return left.isMain ? -1 : 1;
      return `${left.branchName ?? ""}\0${left.path}`.localeCompare(`${right.branchName ?? ""}\0${right.path}`);
    });
    const blockingRisks = [];
    let mergeOrdinal = 0;
    const items = [];
    const requiredWorktrees = ordered.filter((worktree) => (
      requiresIntegration(worktree) || risksFor(worktree).length > 0
    ));
    const includeMainContext = requiredWorktrees.some((worktree) => !worktree.isMain);
    const plannedWorktrees = ordered.filter((worktree) => (
      requiredWorktrees.some((required) => required.worktreeId === worktree.worktreeId)
        || (worktree.isMain && includeMainContext)
    ));
    for (const worktree of plannedWorktrees) {
      const ordinal = worktree.isMain ? 0 : ++mergeOrdinal;
      const risks = risksFor(worktree);
      // Only source Worktrees receive planned commits.
      const shouldCommit = !worktree.isMain && worktree.dirty === true;
      const commitProtection = shouldCommit
        ? withProtectedPathsDigest(await this.inspectCommitProtection(worktree.path))
        : null;
      if ((commitProtection?.localSymlinkPaths ?? []).length > 0) {
        risks.push({
          code: "GIT_LOCAL_AGENT_SYMLINK_NOT_COMMITTABLE",
          message: `Local Agent configuration links cannot be committed: ${commitProtection.localSymlinkPaths.join(", ")}.`
        });
      }
      blockingRisks.push(...risks.map((risk) => ({ worktreeId: worktree.worktreeId, ...risk })));
      const label = worktree.branchName ?? worktree.path.split("/").filter(Boolean).at(-1) ?? "Worktree";
      items.push({
        ordinal,
        worktreeId: worktree.worktreeId,
        path: worktree.path,
        branchName: worktree.branchName,
        isMain: worktree.isMain,
        ...(inspection.projectGitBinding ? { actualIsMain: worktree.actualIsMain, isTarget: worktree.isMain } : {}),
        availability: worktree.availability,
        sourceHeadBefore: worktree.headOid,
        statusSummary: worktree.statusSummary ?? "",
        changedFiles: worktree.changedFiles ?? [],
        dirty: worktree.dirty === true,
        aheadOfMain: worktree.aheadOfMain,
        behindMain: worktree.behindMain,
        mergedIntoMain: worktree.mergedIntoMain,
        associations: worktree.associations,
        risks,
        commitProtection,
        commitMessage: shouldCommit ? `Corptie: preserve changes in ${label}`.slice(0, 120) : null,
        commitStatus: shouldCommit ? "pending" : "not_needed",
        commitHead: null,
        // A dirty branch needs merging even when its current HEAD is already an
        // ancestor of main: the planned local commit will create a new source HEAD.
        mergeStatus: worktree.isMain
          ? "not_needed"
          : (worktree.dirty === true || worktree.mergedIntoMain !== true ? "pending" : "not_needed"),
        mergeMainHead: null,
        resolutionHead: null,
        conflictFiles: [...(worktree.conflictFiles ?? [])],
        error: null
      });
    }
    const plan = {
      repositoryId: repository.id,
      mainWorktreeId: inspection.mainWorktreeId,
      mainPath: inspection.mainPath,
      mainHeadBefore: inspection.mainHeadOid,
      inventoryVersion: inspection.inventoryVersion,
      validationSnapshot: planValidationSnapshot(inspection),
      mergeOrder: items.filter((item) => !item.isMain && item.mergeStatus === "pending").map((item) => item.worktreeId),
      blockingRisks,
      items
    };
    return {
      plan,
      planFingerprint: fingerprint(plan),
      noWorkRequired: items.length === 0
    };
  }

  async #buildIntegrationGraphPlan(repository, options, inspectionOptions) {
    const requested = options.sourceWorktreeIds;
    if (!options.targetWorktreeId) throw new WorktreeIntegrationJobError("TARGET_WORKTREE_REQUIRED", "Choose an integration target.");
    const ancestors = requested.length ? await this.store.readWorktreeIntegrationAncestors(requested) : [];
    const worktreeIds = [...requested, options.targetWorktreeId, ...ancestors.map(row => row.worktree_id)].filter(Boolean);
    const inspection = await this.#planInspection(repository, { ...inspectionOptions, worktreeIds,
      integrationSourceIds: requested }, new Set(worktreeIds));
    inspection.repositoryId = repository.id;
    const notices=[];
    const graph = await this.integrationGraph.build(inspection, options.sourceWorktreeIds, {targetWorktreeId: options.targetWorktreeId, onNotice:notice=>notices.push(notice)});
    const target = inspection.worktrees.find(tree => tree.worktreeId === options.targetWorktreeId);
    const selected = new Set([target.worktreeId, ...graph.includedWorktreeIds]);
    // Reuse the existing item/protection builder, but only for the confirmed
    // closure. Unselected Worktrees must not enter validation or risk checks.
    const scopedInspection = { ...inspection, worktrees: inspection.worktrees.filter(tree => selected.has(tree.worktreeId)) };
    const items = [];
    const blockingRisks = [];
    for (const tree of scopedInspection.worktrees.sort((a, b) => Number(b.worktreeId === target.worktreeId) - Number(a.worktreeId === target.worktreeId) || a.worktreeId.localeCompare(b.worktreeId))) {
      const risks = risksFor(tree);
      const isTarget = tree.worktreeId === target.worktreeId;
      const shouldCommit = !isTarget && tree.dirty === true;
      const protection = shouldCommit ? withProtectedPathsDigest(await this.inspectCommitProtection(tree.path)) : null;
      if (protection?.localSymlinkPaths?.length) risks.push({ code: "GIT_LOCAL_AGENT_SYMLINK_NOT_COMMITTABLE", message: "Local Agent configuration links cannot be committed." });
      blockingRisks.push(...risks.map(risk => ({ worktreeId: tree.worktreeId, ...risk })));
      items.push({ ordinal: items.length, worktreeId: tree.worktreeId, path: tree.path, branchName: tree.branchName,
        isTarget, isMain: isTarget, actualIsMain: tree.isMain, availability: tree.availability, sourceHeadBefore: tree.headOid,
        statusSummary: tree.statusSummary ?? "", changedFiles: tree.changedFiles ?? [], dirty: tree.dirty === true,
        aheadOfMain: tree.aheadOfMain, behindMain: tree.behindMain, mergedIntoMain: tree.mergedIntoMain,
        associations: tree.associations ?? [], risks, commitProtection: protection,
        commitMessage: shouldCommit ? `Corptie: preserve changes in ${tree.branchName}`.slice(0, 120) : null,
        commitStatus: shouldCommit ? "pending" : "not_needed", commitHead: null,
        mergeStatus: isTarget ? "not_needed" : "pending", mergeMainHead: null, resolutionHead: null,
        conflictFiles: [...(tree.conflictFiles ?? [])], error: null });
    }
    const plan = { repositoryId: repository.id, operationType: "integrate", targetWorktreeId: target.worktreeId,
      targetBranchName: target.branchName, sourceWorktreeIds: options.sourceWorktreeIds,
      mainWorktreeId: target.worktreeId, mainPath: target.path, mainHeadBefore: target.headOid,
      inventoryVersion: fingerprint(planValidationSnapshot(scopedInspection)), validationSnapshot: planValidationSnapshot(scopedInspection),
      mergeOrder: graph.includedWorktreeIds, blockingRisks, items, orchestration: graph,
      reservedWorktreeIds: [...selected], writeWorktreeIds: [...selected] };
    return { plan, planFingerprint: fingerprint(plan), noWorkRequired: graph.steps.length === 0, notices };
  }

  async #buildBranchOperationPlan(repository, operation, inspectionOptions = {}) {
    const worktreeIds = [operation.targetWorktreeId, ...operation.sourceWorktreeIds].filter(Boolean);
    const inspection = await this.#planInspection(repository, { ...inspectionOptions, worktreeIds }, new Set(worktreeIds));
    if (inspection.projectGitBinding && operation.sourceWorktreeIds.includes(inspection.projectGitBinding.worktreeId)) {
      throw gitTargetError("PROJECT_MAINTENANCE_WORKTREE");
    }
    const byId = new Map(inspection.worktrees.map((worktree) => [worktree.worktreeId, worktree]));
    const selectedIds = operation.type === "converge"
      ? operation.sourceWorktreeIds
      : [...operation.sourceWorktreeIds, operation.targetWorktreeId];
    const hierarchyPlan=await this.hierarchy.resolveOperationScope(repository.id,{...operation,operationType:operation.type},inspection);
    const uniqueIds = [...new Set(selectedIds)];
    if (uniqueIds.some(id => !byId.has(id))) {
      throw new WorktreeIntegrationJobError("WORKTREE_NOT_FOUND", "所选工作树已不在仓库中，请刷新列表后重新选择。", 404);
    }
    const target = byId.get(operation.targetWorktreeId);
    if (operation.type === "converge" && target && target.worktreeId === inspection.projectGitBinding?.worktreeId) {
      throw gitTargetError("PROJECT_MAINTENANCE_WORKTREE");
    }
    if (!target || target.isDetached || !target.branchName) {
      throw new WorktreeIntegrationJobError("TARGET_BRANCH_AMBIGUOUS", "Choose an available Worktree with a local branch as the target.", 409);
    }
    const sourceIds = operation.sourceWorktreeIds.filter((id) => id !== target.worktreeId);
    if (sourceIds.length === 0) {
      throw new WorktreeIntegrationJobError("SOURCE_WORKTREE_REQUIRED", "Select at least one source Worktree.");
    }
    const ordered = [target, ...sourceIds.map((id) => byId.get(id))];
    const blockingRisks = [];
    const items = [];
    for (const [index, worktree] of ordered.entries()) {
      const isTarget = worktree.worktreeId === target.worktreeId;
      const risks = risksForBranchOperation(worktree, { isTarget, operationType: operation.type });
      const shouldCommit = operation.type !== "sync" && !isTarget && worktree.dirty === true;
      const commitProtection = shouldCommit
        ? withProtectedPathsDigest(await this.inspectCommitProtection(worktree.path))
        : null;
      if ((commitProtection?.localSymlinkPaths ?? []).length > 0) {
        risks.push({
          code: "GIT_LOCAL_AGENT_SYMLINK_NOT_COMMITTABLE",
          message: `Local Agent configuration links cannot be committed: ${commitProtection.localSymlinkPaths.join(", ")}.`
        });
      }
      if (operation.type !== "sync" || isTarget) blockingRisks.push(...risks.map((risk) => ({ worktreeId: worktree.worktreeId, ...risk })));
      const label = worktree.branchName ?? worktree.path.split("/").filter(Boolean).at(-1) ?? "Worktree";
      items.push({
        ordinal: isTarget ? 0 : index,
        worktreeId: worktree.worktreeId,
        path: worktree.path,
        branchName: worktree.branchName,
        isMain: isTarget,
        actualIsMain: worktree.isMain === true,
        isTarget,
        availability: worktree.availability,
        sourceHeadBefore: worktree.headOid,
        statusSummary: worktree.statusSummary ?? "",
        changedFiles: worktree.changedFiles ?? [],
        dirty: worktree.dirty === true,
        aheadOfMain: worktree.aheadOfMain,
        behindMain: worktree.behindMain,
        mergedIntoMain: worktree.mergedIntoMain,
        associations: worktree.associations,
        risks,
        commitProtection,
        commitMessage: shouldCommit ? `Corptie: preserve changes in ${label}`.slice(0, 120) : null,
        commitStatus: shouldCommit ? "pending" : "not_needed",
        commitHead: null,
        mergeStatus: isTarget ? "not_needed" : "pending",
        mergeMainHead: null,
        resolutionHead: null,
        convergenceStatus: operation.type === "converge" ? "pending" : "not_needed",
        conflictFiles: [...(worktree.conflictFiles ?? [])],
        error: null
      });
    }
    const plan = {
      repositoryId: repository.id,
      operationType: operation.type,
      ...(hierarchyPlan ?? {}),
      syncMode: operation.type === "sync" ? "one_way" : (operation.type === "converge" ? "converge" : null),
      targetWorktreeId: target.worktreeId,
      targetBranchName: target.branchName,
      sourceWorktreeIds: sourceIds,
      mainWorktreeId: target.worktreeId,
      mainPath: target.path,
      mainHeadBefore: target.headOid,
      inventoryVersion: inspection.inventoryVersion,
      validationSnapshot: planValidationSnapshot(inspection),
      mergeOrder: sourceIds,
      blockingRisks,
      items
    };
    return plan;
  }

  async createAcceptedChildDelivery(operation) {
    const row=(await this.store.readApprovedChildDeliveryRow(operation.operationId));
    if(!row || row.state!=="running" || row.phase!=="code") throw new WorktreeIntegrationJobError("CHILD_DELIVERY_APPROVAL_INVALID","No active approved child delivery.",403);
    const snapshot=JSON.parse(row.snapshot_json), approval=row.approval;
    const shadowReview = (isSessionDelivery(JSON.parse(row.actor_json)) || row.nativeReclamation) && (await this.authorizeShadowDelivery?.(operation.operationId)) === true;
    if((!shadowReview && (approval?.result!=="succeeded" || approval.workerSessionId!==row.child_worker_session_id || approval.details?.childDelivery?.workerSessionId!==row.child_worker_session_id))
      || !snapshot.git || row.child_worker_session_id!==snapshot.workerSessionId
      || row.parent_worker_session_id!==snapshot.parentWorkerSessionId
      || operation.workerSessionId!==snapshot.workerSessionId || operation.parentWorkerSessionId!==snapshot.parentWorkerSessionId
      || !shadowReview && approval.details.childDelivery.parentWorkerSessionId!==snapshot.parentWorkerSessionId)
      throw new WorktreeIntegrationJobError("CHILD_DELIVERY_APPROVAL_INVALID","Delivery evidence does not bind this child version.",403);
    const key=`child-delivery:${operation.operationId}:merge:${snapshot.git.headOid}`;
    const prior=(await this.store.getWorktreeIntegrationJobByIdempotencyKey(snapshot.git.repositoryId,key));
    if(prior) return (await this.get(prior.id));
    const [root,child,binding,sourceBinding]=await Promise.all([
      this.store.getWorkerSession(snapshot.parentWorkerSessionId), this.store.getWorkerSession(snapshot.workerSessionId),
      this.store.getWorkerSessionDeliveryBinding(snapshot.parentWorkerSessionId), this.store.getWorkerSessionDeliveryBinding(snapshot.workerSessionId)
    ]);
    if (!root || !child || root.archived || child.archived || root.deletion_status || child.deletion_status
      || root.project_id!==snapshot.projectId || child.project_id!==root.project_id || child.parent_logical_session_id!==root.id
      || !binding || !sourceBinding || binding.worktree_id===sourceBinding.worktree_id
      || binding.repository_id!==snapshot.git.repositoryId || sourceBinding.repository_id!==snapshot.git.repositoryId
      || binding.worktree_id!==snapshot.git.parentWorktreeId || sourceBinding.worktree_id!==snapshot.git.worktreeId
      || binding.binding_revision!==snapshot.git.parentBindingRevision || sourceBinding.binding_revision!==snapshot.git.bindingRevision)
      throw new WorktreeIntegrationJobError("TASK_DELIVERY_BINDING_CHANGED","The approved child or parent Worktree changed.",409);
    const options={operationType:"merge",sourceWorktreeIds:[snapshot.git.worktreeId],targetWorktreeId:binding.worktree_id,
      taskScope:{version:1,rootWorkerSessionId:root.id,action:"merge_children",expectedHierarchyRevision:root.hierarchy_revision,
        expectedBindingRevision:binding.binding_revision}};
    return deliveryMergeTarget.run({target:binding.worktree_id, stoppedSource:snapshot.version === 3 ? snapshot.git.worktreeId : null}, async()=>{
    const candidate=await this.createCandidate(snapshot.git.repositoryId,options);
    const source=candidate.plan.items.find(item=>item.worktreeId===snapshot.git.worktreeId);
    if(snapshot.version !== 3 && (source?.sourceHeadBefore!==snapshot.git.headOid || source.dirty)) throw new WorktreeIntegrationJobError("CHILD_DELIVERY_VERSION_CHANGED","The accepted source version changed.");
    return (await this.startCandidate(snapshot.git.repositoryId,{...options,candidateId:candidate.id,
      candidateFingerprint:candidate.planFingerprint,idempotencyKey:key}));
    });
  }

  async retireDeliveredJobs(operation, containsSource) {
    const git = operation.snapshot.git;
    const jobs = await this.store.listWorktreeIntegrationJobsForWorktree(git.repositoryId, git.worktreeId);
    for (const job of jobs) {
      if (job.status !== "paused" || this.activeJobs.has(job.id)) continue;
      const match = /^child-delivery:(.+):merge:([a-f0-9]+)$/.exec(job.idempotencyKey ?? "");
      const plan = job.details.plan;
      if (!match || plan.targetWorktreeId !== git.parentWorktreeId || plan.sourceWorktreeIds?.length !== 1
          || plan.sourceWorktreeIds[0] !== git.worktreeId) continue;
      const row = await this.store.readApprovedChildDeliveryRow(match[1]);
      if (row?.child_worker_session_id !== operation.workerSessionId || row.parent_worker_session_id !== operation.parentWorkerSessionId
          || (row.operation_id !== operation.operationId && row.state !== "superseded")) continue;
      // Only retire pre-write contention and collisions rejected by Git. A
      // preserved merge, rollback, or unresolved external effect has its own recovery.
      const diagnostic = job.details.failureDiagnostic;
      const contention = job.phase === "awaiting_repository_commit" || diagnostic?.code === "REPOSITORY_BUSY"
        || diagnostic?.rootCauseCode === "REPOSITORY_BUSY"
        || diagnostic?.causes?.some(cause => cause.code === "REPOSITORY_BUSY")
        || /a standalone commit is running/i.test(job.error ?? "");
      const collision = diagnostic?.code === "UNTRACKED_MERGE_DECISION_REQUIRED"
        || /untracked working tree files would be overwritten by merge/i.test(job.error ?? "");
      if ((!contention && !collision) || job.details.conflictResolution?.sessionId || job.details.conflictAutomation?.workerSessionId
          || job.details.operationOutcome || job.phase.startsWith("rollback_")) continue;
      if (match[2] !== git.headOid && !await containsSource(match[2])) continue;
      if (this.activeJobs.has(job.id)) continue;
      await this.#update(job, {status:"canceled", phase:"superseded", completedAt:new Date().toISOString(),
        details:{...job.details, supersededByDeliveryId:operation.operationId},
        auditEvent:"superseded_by_delivered_source", auditData:{deliveryOperationId:operation.operationId, sourceHead:match[2]}});
      await this.store.retireWorktreeIntegrationJob?.(job.id);
    }
  }

  async createCandidate(repositoryId, options = {}) {
    const repository = (await this.#requireRepository(repositoryId));
    const input = requestObject(options);
    const normalizedOptions = candidateOptions(input);
    const built = await this.#buildPlan(repository, normalizedOptions, {
      forceFresh: true,
      reason: "integration_candidate_generation"
    });
    return this.#cacheCandidate(repository.id, normalizedOptions, built);
  }

  async startCandidate(repositoryId, input = {}) {
    const repository = (await this.#requireRepository(repositoryId));
    input = requestObject(input);
    const idempotencyKey = requiredBoundedText(input.idempotencyKey, "IDEMPOTENCY_KEY_REQUIRED", 512);
    const requestedOptions = candidateOptions(input, { canonicalOnly: true });
    const commitProtectionDecisions = normalizeCommitProtectionDecisions(input.commitProtectionDecisions);
    const startRequestFingerprint = startRequestFingerprintFor(
      repository.id,
      input,
      requestedOptions,
      commitProtectionDecisions
    );
    return (await this.#serializeCandidateStart(
      repository.id,
      idempotencyKey,
      startRequestFingerprint,
      async () => (await this.#startCandidate(
        repository,
        input,
        requestedOptions,
        idempotencyKey,
        startRequestFingerprint,
        commitProtectionDecisions
      ))
    ));
  }

  async #startCandidate(
    repository,
    input,
    requestedOptions,
    idempotencyKey,
    startRequestFingerprint,
    commitProtectionDecisions
  ) {
    const existing = (await this.store.getWorktreeIntegrationJobByIdempotencyKey?.(repository.id, idempotencyKey));
    if (existing) return presentJob(assertIdempotentReplay(existing, startRequestFingerprint));

    const candidateId = String(input.candidateId ?? input.id ?? "").trim();
    const cached=this.integrationCandidates.get(candidateId);
    const options=requestedOptions.operationType || !branchCandidateId(candidateId) ? requestedOptions : cached?.options;
    if(!options) throw new WorktreeIntegrationJobError("CANDIDATE_OPTIONS_REQUIRED","The operation type and selected Worktrees are missing.",409);
    const reviewed = cached?.candidate?.plan;
    if (reviewed) await this.#assertPlanBinding(reviewed);
    const built = await this.#buildPlan(repository, { ...options,
      projectId: options.projectId ?? reviewed?.projectId, projectGitBinding: reviewed?.projectGitBinding
    }, { forceFresh: true, reason: "integration_current_plan" });
    if (reviewed && !sameGitBinding(reviewed.projectGitBinding, built.plan.projectGitBinding)) throw gitTargetError();
    // A cold cache must still distinguish a new revision of the same branch.
    if (!reviewed && (built.plan.projectGitBinding || candidateId.includes(":project:"))
      && (input.candidateFingerprint ?? input.planFingerprint) !== built.planFingerprint) throw gitTargetError();
    const candidateFingerprint = built.planFingerprint;
    if ((built.plan.blockingRisks ?? []).length > 0) {
      throw new WorktreeIntegrationJobError(
        "PREFLIGHT_RISKS_UNRESOLVED",
        "Resolve the blocking Worktree risks and generate a new candidate.",
        409
      );
    }
    validateCommitProtectionDecisionBindings(
      built.plan,
      commitProtectionDecisions,
      candidateFingerprint,
      { requireBindings: true }
    );
    const boundCommitProtectionDecisions = bindCommitProtectionDecisions(
      built.plan,
      commitProtectionDecisions,
      candidateFingerprint
    );
    assertCommitProtectionDecisions(built.plan, boundCommitProtectionDecisions);
    await this.assertRepositoryWritable(repository.id, this.#writeScope({details:built}));
    // No await between this check and admission of the queued job. A message
    // claimed before admission must finish; later messages wait behind the job.
    if (built.plan.operationType !== "sync") await this.hierarchy.assertIdle(built.plan.reservedWorktreeIds ?? built.plan.items.map(item => item.worktreeId), true);

    const now = new Date(this.now()).toISOString();
    const noWorkRequired = built.noWorkRequired;
    const jobInput = {
      repositoryId: repository.id,
      planFingerprint: built.planFingerprint,
      fingerprintVersion: PLAN_FINGERPRINT_VERSION,
      idempotencyKey,
      startRequestFingerprint,
      startRequestFingerprintVersion: START_REQUEST_FINGERPRINT_VERSION,
      status: noWorkRequired ? "completed" : "queued",
      phase: noWorkRequired ? "completed" : "queued",
      confirmedAt: now,
      completedAt: noWorkRequired ? now : null,
      details: {
        rollbackBaselines: {},
        plan: built.plan,
        currentWorktreeId: null,
        progress: progressFor(built.plan.items),
        commitProtectionDecisions: boundCommitProtectionDecisions,
        audit: [{
          at: now,
          event: noWorkRequired ? "candidate_confirmed_no_changes" : "candidate_confirmed",
          planFingerprint: built.planFingerprint,
          idempotencyKey
        }]
      }
    };
    let job;
    try {
      job = this.store.createWorktreeIntegrationJobIdempotently
        ? (await this.store.createWorktreeIntegrationJobIdempotently(jobInput))
        : (await this.store.createWorktreeIntegrationJob(jobInput));
    } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
      if (error?.code === "IDEMPOTENCY_KEY_REUSED") {
        throw new WorktreeIntegrationJobError(
          "IDEMPOTENCY_KEY_REUSED",
          "This idempotency key was already used for a different integration start request.",
          409
        );
      }
      if (error?.code === "INTEGRATION_JOB_ACTIVE" || /idx_worktree_integration_jobs_active/i.test(error?.message ?? "")) {
        throw new WorktreeIntegrationJobError(
          "INTEGRATION_JOB_ACTIVE",
          "Resolve or complete the existing Worktree integration task first.",
          409
        );
      }
      throw error;
    }
    this.integrationCandidates.delete(candidateId);
    if (!noWorkRequired) this.#schedule(job.id);
    else await this.store.retireWorktreeIntegrationJob?.(job.id);
    return presentJob(job);
  }

  async #serializeCandidateStart(
    repositoryId,
    idempotencyKey,
    startRequestFingerprint,
    operation
  ) {
    const inFlight = this.repositoryStartOperations.get(repositoryId);
    if (inFlight) {
      if (inFlight.idempotencyKey === idempotencyKey
        && inFlight.startRequestFingerprint === startRequestFingerprint) {
        return inFlight.promise;
      }
      await inFlight.promise.catch(()=>{});
      return (await this.#serializeCandidateStart(repositoryId,idempotencyKey,startRequestFingerprint,operation));
    }
    const promise = Promise.resolve().then(operation);
    this.repositoryStartOperations.set(repositoryId, {
      idempotencyKey,
      startRequestFingerprint,
      promise
    });
    try {
      return await promise;
    } finally {
      if (this.repositoryStartOperations.get(repositoryId)?.promise === promise) {
        this.repositoryStartOperations.delete(repositoryId);
      }
    }
  }

  #cacheCandidate(repositoryId, options, built) {
    const generatedAtMs = this.now();
    const candidate = {
      id: `integration_candidate:${options.operationType ?? "default"}:${built.plan.projectGitBinding ? "project:" : ""}${randomUUID()}`,
      repositoryId,
      planFingerprint: built.planFingerprint,
      fingerprint: built.planFingerprint,
      fingerprintVersion: PLAN_FINGERPRINT_VERSION,
      operationType: options.operationType ?? null,
      sourceWorktreeIds: options.sourceWorktreeIds ?? [],
      targetWorktreeId: built.plan.targetWorktreeId ?? built.plan.projectGitBinding?.worktreeId ?? options.targetWorktreeId ?? null,
      generatedAt: new Date(generatedAtMs).toISOString(),
      expiresAt: new Date(generatedAtMs + this.candidateTtlMs).toISOString(),
      ttlMs: this.candidateTtlMs,
      plan: built.plan,
      progress: progressFor(built.plan.items),
      noWorkRequired: built.noWorkRequired,
      notices: built.notices ?? []
    };
    this.integrationCandidates.set(candidate.id, {
      repositoryId,
      options,
      candidate,
      expiresAtMs: generatedAtMs + this.candidateTtlMs
    });
    this.#pruneCandidates(generatedAtMs, candidate.id);
    return candidate;
  }

  #pruneCandidates(now, keepId) {
    for (const [id, entry] of this.integrationCandidates) {
      if (id !== keepId && entry.expiresAtMs <= now) this.integrationCandidates.delete(id);
    }
    const kept = this.integrationCandidates.get(keepId);
    if (kept) {
      const repositoryCandidateIds = [...this.integrationCandidates]
        .filter(([, entry]) => entry.repositoryId === kept.repositoryId)
        .map(([id]) => id);
      while (repositoryCandidateIds.length > MAX_CACHED_CANDIDATES_PER_REPOSITORY) {
        const oldest = repositoryCandidateIds.shift();
        if (oldest !== keepId) this.integrationCandidates.delete(oldest);
      }
    }
    while (this.integrationCandidates.size > MAX_CACHED_CANDIDATES) {
      const oldest = this.integrationCandidates.keys().next().value;
      if (oldest === keepId && this.integrationCandidates.size === 1) break;
      this.integrationCandidates.delete(oldest);
    }
  }

  #writeScope(job) {
    const plan = job.details.plan;
    const graph = job.details.graphExecution;
    const step = graph?.phase === "steps" && graph.steps[graph.index];
    if (job.details.graphPolicyRecommit) return new Set(plan.writeWorktreeIds);
    if (step?.kind === "merge") return new Set([step.targetWorktreeId]);
    if (step?.kind === "merge_children") return new Set([step.targetWorktreeId, ...step.sourceWorktreeIds]);
    if (graph?.phase === "steps" && !step) return new Set([plan.orchestration.mainWorktreeId]);
    if (plan.operationType === "sync") {
      const writes = integrationWriteWorktreeIds(plan);
      if (Array.isArray(writes) && writes.length && writes.every(Boolean)) return new Set(writes);
    }
    return new Set([...(plan.reservedWorktreeIds ?? plan.items.map(item => item.worktreeId)),
      plan.targetWorktreeId ?? plan.mainWorktreeId].filter(Boolean));
  }

  executionOwner(worktreeId) {
    for (const [jobId, trees] of this.activeJobs) if (trees.has(worktreeId)) return jobId;
    return null;
  }

  #claimExecution(job,scope) {
    if(this.activeJobs.has(job.id)) return false;
    for(const treeId of scope) if(this.writingTrees.has(treeId)) return false;
    for(const treeId of scope) this.writingTrees.add(treeId);
    this.activeJobs.set(job.id,scope);
    return true;
  }

  async #releaseExecution(job) {
    const scope=this.activeJobs.get(job.id);
    this.activeJobs.delete(job.id);
    for(const treeId of scope) this.writingTrees.delete(treeId);
    const queued=await this.store.listOverlappingQueuedJobIds(job.repositoryId,job.id,[...scope],false);
    for(const id of queued) if(!this.activeJobs.has(id)) this.#schedule(id);
  }

  async #rebuildPlan(job) {
    const old=job.details.plan;
    await this.#assertPlanBinding(old);
    const options=old.orchestration ? {operationType:"integrate",sourceWorktreeIds:old.orchestration.requestedWorktreeIds,
      targetWorktreeId:old.orchestration.mainWorktreeId} : old.operationType ? {operationType:old.operationType,
      sourceWorktreeIds:old.sourceWorktreeIds,targetWorktreeId:old.targetWorktreeId,
      ...(old.taskScope ? {taskScope:old.taskScope,syncStrategy:old.syncStrategy} : {})} : {};
    const built = await this.#buildPlan(await this.#requireRepository(job.repositoryId),
      { ...options, projectId: old.projectId, projectGitBinding: old.projectGitBinding ?? null }, { forceFresh: true });
    if (!sameGitBinding(old.projectGitBinding, built.plan.projectGitBinding)) throw gitTargetError();
    return built;
  }

  async #refreshPlan(job) {
    const built = await this.#rebuildPlan(job);
    if(built.plan.blockingRisks.length) throw new WorktreeIntegrationJobError(built.plan.blockingRisks[0].code,built.plan.blockingRisks[0].message,409);
    return (await this.#update((await this.#requireJob(job.id)),{planFingerprint:built.planFingerprint,
      details:{...job.details,plan:built.plan},auditEvent:"remaining_plan_refreshed"}));
  }

  async confirm(jobId, input = {}) {
    let job = (await this.#requireJob(jobId));
    if (job.status !== "awaiting_confirmation") {
      throw new WorktreeIntegrationJobError("JOB_NOT_CONFIRMABLE", "This task is not awaiting confirmation.", 409);
    }
    const built = await this.#rebuildPlan(job);
    job=(await this.#update(job,{planFingerprint:built.planFingerprint,details:{...job.details,plan:built.plan}}));
    if ((job.details.plan?.blockingRisks ?? []).length > 0) {
      throw new WorktreeIntegrationJobError(
        "PREFLIGHT_RISKS_UNRESOLVED",
        "Resolve the blocking Worktree risks and run preflight again.",
        409
      );
    }
    if (input.automaticFollow && !await this.authorizeAutomaticFollow({ ...job,
      details: { ...job.details, automaticFollow: input.automaticFollow } })) {
      throw new WorktreeIntegrationJobError("AUTO_FOLLOW_NOT_AUTHORIZED", "Automatic follow is disabled or its binding changed.", 409);
    }
    const commitProtectionDecisions = normalizeCommitProtectionDecisions(input.commitProtectionDecisions);
    validateCommitProtectionDecisionBindings(
      job.details.plan,
      commitProtectionDecisions,
      job.planFingerprint
    );
    const boundCommitProtectionDecisions = bindCommitProtectionDecisions(
      job.details.plan,
      commitProtectionDecisions,
      job.planFingerprint
    );
    assertCommitProtectionDecisions(job.details.plan, boundCommitProtectionDecisions);
    await this.#assertIntegrationScopeFresh(job);
    if (job.details.plan.operationType !== "sync") await this.hierarchy.assertIdle(job.details.plan.reservedWorktreeIds ?? job.details.plan.items.map(item => item.worktreeId), true);
    let updated;
    try {
      updated = (await this.#update(job, {
        status: "queued",
        phase: "queued",
        confirmedAt: new Date().toISOString(),
        details: { ...job.details, commitProtectionDecisions: boundCommitProtectionDecisions,
          ...(input.automaticFollow ? { automaticFollow: input.automaticFollow } : {}) },
        auditEvent: "plan_confirmed"
      }));
    } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
      if (/worktree_integration_jobs\.repository_id|idx_worktree_integration_jobs_active/i
        .test(error?.message ?? "")) {
        throw new WorktreeIntegrationJobError(
          "INTEGRATION_JOB_ACTIVE",
          "Resolve or complete the existing Worktree integration task first.",
          409
        );
      }
      throw error;
    }
    this.#schedule(updated.id);
    return presentJob(updated);
  }

  async get(jobId) {
    let job = await this.#reconcileConflictResolution(await this.#requireJob(jobId));
    if (this.missingMergeHeads && canReconcileMerge(job)) {
      await this.reconcileDispatchSafety(jobId);
      job = await this.#requireJob(jobId);
    }
    return presentJob(job);
  }

  async resumeConflictAnswer({jobId,sessionId,noticeId}) {
    const job = await this.store.getWorktreeIntegrationJob(jobId);
    const current = job?.details.conflictResolution;
    if (job?.phase !== "conflict_waiting_for_user" || current?.sessionId !== sessionId || current.decisionNotice?.id !== noticeId) return;
    try {
      await this.#reconcileConflictResolution(job,true);
    } catch (error) {
      if (error.code !== "INTEGRATION_JOB_STATE_CHANGED") throw error;
      const latest = await this.#requireJob(jobId);
      if (latest.details.conflictResolution?.decisionNotice?.id === noticeId) throw error;
    }
  }

  // Populated by the existing recovery pass and committed job transitions.
  // Only the IDs are hints. Reload and verify the owner before acting.
  #trackConflict(job, previous) {
    const key = value => value?.status === "completed"
      ? value.details.conflictAutomation?.cleanup?.state !== "completed" && value.details.conflictAutomation?.sessionId
      : ["paused","queued","running"].includes(value?.status) && value.details.conflictResolution?.sessionId;
    const before = key(previous);
    const after = key(job);
    if (!before && !after) return;
    if (before && before !== after) {
      const jobs = this.conflictJobsBySession.get(before);
      jobs?.delete(job.id);
      if (!jobs?.size) this.conflictJobsBySession.delete(before);
    }
    if (after) {
      let jobs = this.conflictJobsBySession.get(after);
      if (!jobs) this.conflictJobsBySession.set(after, jobs = new Set());
      jobs.add(job.id);
    }
  }

  async reconcileConflictResolutionSession(sessionId) {
    const id = String(sessionId ?? "").trim();
    const ids = this.conflictJobsBySession.get(id);
    if (!ids) return [];
    const results = await asyncMap([...ids], async jobId => {
      const job = await this.store.getWorktreeIntegrationJob(jobId);
      const owner = job?.status === "completed" ? job.details.conflictAutomation : job?.details.conflictResolution;
      if (owner?.sessionId !== id || job.status === "canceled" || owner.cleanup?.state === "completed") {
        ids.delete(jobId);
        if (!ids.size) this.conflictJobsBySession.delete(id);
        return null;
      }
      return presentJob(job.status === "completed" ? await this.#cleanupConflictSession(job)
        : await this.#reconcileConflictResolution(job,true));
    });
    return results.filter(Boolean);
  }

  async cancel(jobId, input = {}) {
    // Do not retire the job while its conflict Session is being created.
    const preparation = this.activeConflictResolutions.get(jobId);
    if (preparation) await preparation.catch(() => {});
    let job = (await this.#requireJob(jobId));
    const replan = (input.replan ?? job.details.replanAfterCancel) === true;
    if (!replan && canReconcileMerge(job) && this.missingMergeHeads) {
      const completion = await this.#inspectDispatchSafety(jobId, { completingOnly: true });
      job = await this.#requireJob(jobId);
      if (completion === "completing" || job.phase === "external_merge_verified") return presentJob(job);
    }
    // A confirmation can outlive completion. Return the authoritative result
    // without rewriting a completed Job as canceled or touching Git.
    if (job.status === "completed" && input.replan !== true) return presentJob(job);
    if (job.status === "canceled") {
      return presentJob(await this.#replacementPlan(job, replan));
    }
    if (["cancellation_requested", "replanning"].includes(job.status)) {
      if (replan && job.details.replanAfterCancel !== true) {
        job = (await this.#update(job, {
          details: { ...job.details, replanAfterCancel: true },
          auditEvent: "replan_requested"
        }));
      }
      return presentJob(job);
    }
    if (!["awaiting_confirmation", "queued", "running", "paused", "failed"].includes(job.status)) {
      throw new WorktreeIntegrationJobError(
        "JOB_NOT_CANCELABLE",
        "Only a review, queued, running, paused, or failed integration task can be stopped.",
        409
      );
    }
    if (job.status === "running" || this.activeJobs.has(job.id)) {
      return presentJob((await this.#update(job, {
        status: "cancellation_requested",
        phase: "stopping",
        error: null,
        details: { ...job.details, replanAfterCancel: replan },
        auditEvent: "cancellation_requested"
      })));
    }
    const result = await this.#finishCancellation(job, { replan });
    await this.store.retireWorktreeIntegrationJob?.(jobId);
    return presentJob(result);
  }

  async prepareRollback(jobId) {
    let job = (await this.#requireJob(jobId));
    if (["completed", "canceled"].includes(job.status)) {
      return { job: presentJob(job), rollback: null, rollbackState: "finished" };
    }
    await this.#assertPlanBinding(job.details.plan);
    if (!this.inspectRollbackTarget || !this.rollbackTarget) throw new WorktreeIntegrationJobError(
      "ROLLBACK_UNAVAILABLE", "This backend does not support merge rollback. Update the backend before continuing.", 503);
    if (job.details.plan.operationType === "sync") {
      const stopped = await this.cancel(jobId);
      return { job: stopped, rollback: null, rollbackState: stopped.status === "canceled" ? "finished" : "stopping" };
    }
    if (this.activeRollbacks.has(jobId)) return { job: presentJob(job), rollback: null, rollbackState: "rolling_back" };
    if (this.activeConflictResolutions.has(jobId)) throw new WorktreeIntegrationJobError(
      "CONFLICT_SESSION_STARTING", "The conflict Session is being prepared. Refresh the rollback preview once it has started.", 409);
    if (this.activeJobs.has(jobId)) {
      if (job.phase !== "rollback_stopping") job = await this.#update(job, {
        status: "cancellation_requested", phase: "rollback_stopping", error: null, auditEvent: "rollback_stop_requested"
      });
      return { job: presentJob(job), rollback: null, rollbackState: "stopping" };
    }
    // A persisted running phase can outlive its executor. Preserve confirmed
    // intent, pause scheduling, and inspect Git before offering another write.
    if (job.phase !== "rollback_review") job = await this.#pauseForRollbackReview(job);
    const targets = [];
    for (const target of integrationRollbackTargets(job)) {
      targets.push(await this.inspectRollbackTarget({ repositoryId: job.repositoryId, target }));
    }
    const observed = await this.#requireJob(jobId);
    if (observed.phase !== "rollback_review" || observed.status !== "paused"
      || observed.details.dispatchRevision !== job.details.dispatchRevision) {
      throw new WorktreeIntegrationJobError("ROLLBACK_REVIEW_REQUIRED", "The job changed during inspection. Refresh the preview.", 409);
    }
    const review = { id: randomUUID(), jobId, targets };
    for (const [id, entry] of this.rollbackReviews) if (entry.jobId === jobId) this.rollbackReviews.delete(id);
    if (this.rollbackReviews.size >= MAX_CACHED_CANDIDATES) this.rollbackReviews.delete(this.rollbackReviews.keys().next().value);
    this.rollbackReviews.set(review.id, review);
    return { job: presentJob(observed), rollbackState: "reviewing", rollback: { id: review.id, jobId,
      targets: targets.map(({ reviewState, checkpoint, ...target }) => ({ ...target, restoresLocalChanges: Boolean(checkpoint) })) } };
  }

  async confirmRollback(jobId, input = {}) {
    let job = (await this.#requireJob(jobId));
    if (job.status === "canceled") return presentJob(job);
    await this.#assertPlanBinding(job.details.plan);
    const review = this.rollbackReviews.get(input.reviewId);
    if (input.confirmed !== true || !review || review.jobId !== jobId
      || job.status !== "paused" || job.phase !== "rollback_review" || this.activeJobs.has(jobId)) {
      throw new WorktreeIntegrationJobError("ROLLBACK_REVIEW_REQUIRED", "Read and confirm a fresh rollback preview before restoring these branches.", 409);
    }
    job = await this.#reconcileInterruptedMerge(job);
    // Validate every target before changing any of them. The Git writer also
    // checks again under its per-Worktree lock immediately before resetting.
    for (const target of review.targets) {
      const current = await this.inspectRollbackTarget({ repositoryId: job.repositoryId, target });
      if (JSON.stringify(current.reviewState) !== JSON.stringify(target.reviewState)) throw new WorktreeIntegrationJobError(
        "ROLLBACK_REVIEW_REQUIRED", "Repository contents changed after the preview. Refresh the rollback preview to see the current impact.", 409);
      if (current.mode === "resolve_untracked_collision") throw new WorktreeIntegrationJobError(
        "ROLLBACK_UNTRACKED_COLLISION", `Rollback would overwrite untracked paths: ${current.blockingPaths.join(", ")}.`, 409);
      if (current.requiresPreservation && input.discardChanges !== true) throw new WorktreeIntegrationJobError(
        "ROLLBACK_EDITS_REQUIRE_CONFIRMATION", "Preserve the listed local changes or explicitly confirm discarding them.", 409);
      if (["resolve_git_operation", "review_diverged_history"].includes(current.mode)) throw new WorktreeIntegrationJobError(
        "ROLLBACK_GIT_RECOVERY_REQUIRED", "Finish or abort the named Git operation, or restore the target's branch history, then refresh this rollback preview.", 409);
      if ((target.additionalCommits.length || target.published) && input.includeAdditionalCommits !== true) throw new WorktreeIntegrationJobError(
        "ROLLBACK_ADDITIONAL_COMMITS", "The preview lists additional or published commits. Confirm the listed branch-history impact before restoring the baseline.", 409);
    }
    const admitted = (await this.#requireJob(jobId));
    if (this.activeJobs.has(jobId) || admitted.status !== "paused" || admitted.phase !== "rollback_review") throw new WorktreeIntegrationJobError(
      "ROLLBACK_REVIEW_REQUIRED", "The task is already changing. Refresh its current state before confirming rollback.", 409);
    if(!this.#claimExecution(admitted,this.#writeScope(admitted))) throw new WorktreeIntegrationJobError(
      "ROLLBACK_REVIEW_REQUIRED","Another operation is writing a reviewed Worktree.",409);
    this.activeRollbacks.add(jobId);
    let activeTarget;
    try {
      job = await this.#update(admitted, { status: "cancellation_requested", phase: "rollback_running", error: null,
        details: { ...admitted.details, rollbackConfirmation: { reviewId: review.id, at: new Date().toISOString() } },
        auditEvent: "rollback_confirmed" });
      for (const target of review.targets) {
        activeTarget = target;
        await this.#assertPlanBinding(job.details.plan);
        const result = await gitWriteBinding.run(job.details.plan.projectGitBinding, () =>
          this.rollbackTarget({ repositoryId: job.repositoryId, jobId, target,
            discardChanges: input.discardChanges === true, includeAdditionalCommits: input.includeAdditionalCommits === true }));
        job = (await this.#update((await this.#requireJob(jobId)), {
          details: { ...(await this.#requireJob(jobId)).details, cleanupResult: { schemaVersion: 1, status: "completed",
            at: new Date().toISOString(), targetWorktreeId: target.worktreeId, targetPath: target.path,
            restoredHead: result.mainHead, expectedHead: target.baselineHead, aborted: result.aborted === true } },
          auditEvent: "conflict_merge_cleanup_verified", auditData: { worktreeId: target.worktreeId }
        }));
      }
      return presentJob((await this.#update(job, { status: "canceled", phase: "canceled_rolled_back", error: null,
        currentWorktreeId: null, completedAt: new Date().toISOString(), auditEvent: "execution_canceled" })));
    } catch (error) {
      // Lost Git receipts leave the target untouched by this catch. Expose a
      // fresh review instead of leaving a dead executor marked as running.
      if (!activeTarget) throw error;
      const latest = await this.#requireJob(jobId);
      if (latest.status === "canceled") return presentJob(latest);
      const diagnosticJob = { ...latest, details: { ...latest.details,
        plan: { ...latest.details.plan, mainPath: activeTarget.path, executionPath: activeTarget.path,
          mainWorktreeId: activeTarget.worktreeId, targetBranchName: activeTarget.branchName } } };
      return presentJob((await this.#update(latest, { status: "paused", phase: "cancellation_cleanup_failed",
        error: error.message, details: { ...latest.details,
          cleanupResult: { schemaVersion: 1, status: "blocked", at: new Date().toISOString(),
            targetWorktreeId: activeTarget?.worktreeId, targetPath: activeTarget?.path,
            failureCode: error.code ?? "MERGE_CLEANUP_FAILED" },
          failureDiagnostic: integrationFailureDiagnostic(diagnosticJob, error) },
        auditEvent: "conflict_merge_cleanup_failed", auditData: { code: error.code ?? "MERGE_CLEANUP_FAILED" } })));
    } finally {
      this.activeRollbacks.delete(jobId);
      await this.#releaseExecution(admitted);
      this.rollbackReviews.delete(review.id);
      await this.reconcileDispatchSafety(jobId);
      await this.store.retireWorktreeIntegrationJob?.(jobId);
    }
  }

  async resumeRollbackReview(jobId) {
    let job = await this.#requireJob(jobId);
    if (job.status !== "paused" || job.phase !== "rollback_review" || job.details.rollbackConfirmation) throw new WorktreeIntegrationJobError(
      "JOB_ACTION_UNAVAILABLE", "Only a rollback review can return to integration. Refresh the task before continuing.", 409);
    job = await this.#reconcileInterruptedMerge(job);
    const resolving = job.details.conflictResolution?.status === "running";
    const updated = (await this.#update(job, { status: resolving ? "paused" : "queued",
      phase: resolving ? "conflict" : "retry_queued", error: null, auditEvent: "retry_requested" }));
    if (!resolving) this.#schedule(jobId);
    return presentJob((await this.#reconcileConflictResolution(updated)));
  }

  async #pauseForRollbackReview(job) {
    const interrupted = job.phase === "rollback_running";
    return this.#update(job, {
      status: "paused", phase: "rollback_review", error: null,
      ...(interrupted && !job.details.rollbackConfirmation && {
        details: { ...job.details, rollbackConfirmation: { interrupted: true } }
      }),
      auditEvent: interrupted ? "rollback_interrupted" : "rollback_review_opened"
    });
  }

  async #finishCancellation(job, { replan = false, conflictPreserved = false } = {}) {
    try { await this.#assertPlanBinding(job.details.plan); }
    catch (error) {
      if (!error.code?.startsWith("PROJECT_GIT_")) throw error;
      // Cancel bookkeeping only. An old review no longer owns Git recovery.
      return this.#update(job, { status: "canceled", phase: "canceled", error: error.message,
        completedAt: new Date().toISOString(), auditEvent: "project_binding_changed", auditData: { code: error.code } });
    }
    if (["rollback_stopping", "rollback_running"].includes(job.phase)) return this.#pauseForRollbackReview(job);
    const conflictItem = job.details.plan.items.find((candidate) =>
      candidate.worktreeId === job.details.currentWorktreeId);
    const isSync = job.details.plan.operationType === "sync";
    if (isSync) {
      const plan = job.details.plan;
      const errors = [];
      for (const item of plan.items) {
        if (item.isMain || !item.rebaseStarted || !["conflict", "running", "failed", "outcome_unknown"].includes(item.mergeStatus)) continue;
        try {
          await this.#assertPlanBinding(plan);
          await gitWriteBinding.run(plan.projectGitBinding, () => this.abortSyncSource({
            jobId: job.id, repositoryId: job.repositoryId, item,
            targetHead: plan.mainHeadBefore, syncStrategy: plan.syncStrategy }));
        } catch (error) {
          errors.push(`${item.branchName ?? item.path}（${error.message}）`);
          continue;
        }
        job = await this.#item(job, item.worktreeId, {
          mergeStatus: "canceled", conflictFiles: [], error: null
        }, "stopping", "sync_source_cancellation_verified");
      }
      if (errors.length) return this.#update(job, {
        status: "paused", phase: "cancellation_cleanup_failed",
        error: `以下 Worktree 未能完成取消：${errors.join("、")}`, auditEvent: "sync_cancellation_cleanup_failed"
      });
      conflictPreserved = false;
    }
    const shouldRestoreTaskOwnedConflict = !isSync && (conflictItem?.mergeStatus === "conflict"
      || job.details.plan.items.some(item => item.mergeStatus === "conflict"));
    if (!isSync) {
      try {
        await this.stopConflictWorkerSession?.(job);
        const cleanup = replan || shouldRestoreTaskOwnedConflict
          ? await this.#cleanupConflictMerge(job, { preserveTargetChanges: !replan }) : null;
        if (cleanup) {
          job = (await this.#update(job, {
            details: { ...job.details, cleanupResult: { schemaVersion: 1, status: "completed",
              at: new Date().toISOString(), targetWorktreeId: job.details.plan.mainWorktreeId,
              targetPath: job.details.plan.executionPath ?? job.details.plan.mainPath,
              aborted: cleanup.aborted === true, restoredHead: cleanup.mainHead,
              sourceHead: cleanup.sourceHead, expectedHead: cleanup.expectedHead } },
            auditEvent: cleanup.aborted ? "conflict_merge_aborted" : "conflict_merge_cleanup_verified",
            auditData: { worktreeId: job.details.currentWorktreeId }
          }));
          conflictPreserved = false;
        }
      } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
        return (await this.#update(job, {
          status: "paused",
          phase: replan ? "replanning_cleanup_failed" : "cancellation_cleanup_failed",
          error: error.message,
          details: { ...job.details, cleanupResult: { schemaVersion: 1, status: "blocked",
            at: new Date().toISOString(), targetWorktreeId: job.details.plan.mainWorktreeId,
            targetPath: job.details.plan.executionPath ?? job.details.plan.mainPath,
            failureCode: error.code ?? "MERGE_CLEANUP_FAILED" },
            failureDiagnostic: integrationFailureDiagnostic(job, error) },
          auditEvent: "conflict_merge_cleanup_failed",
          auditData: { code: error.code ?? "MERGE_CLEANUP_FAILED" }
        }));
      }
    }
    const finalPhase = conflictPreserved ? "canceled_conflict_preserved" : "canceled";
    let canceled = (await this.#update(job, {
      status: replan ? "replanning" : "canceled",
      phase: replan ? "replanning" : finalPhase,
      error: conflictPreserved
        ? "The remaining steps were stopped. The merge conflict was preserved for review."
        : null,
      currentWorktreeId: null,
      completedAt: new Date().toISOString(),
      details: { ...job.details, replanAfterCancel: replan },
      auditEvent: "execution_canceled",
      auditData: conflictPreserved ? { code: "CONFLICT_PRESERVED" } : undefined
    }));
    if (!replan) return canceled;
    let replacement;
    try {
      replacement = await this.#replacementPlan(canceled, true);
    } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
      return (await this.#update((await this.#requireJob(canceled.id)), {
        status: "paused",
        phase: "replanning_failed",
        error: error.message,
        completedAt: null,
        auditEvent: "replacement_preflight_failed",
        auditData: { code: error.code ?? "PREFLIGHT_FAILED" }
      }));
    }
    canceled = (await this.#update((await this.#requireJob(canceled.id)), {
      status: "canceled",
      phase: finalPhase,
      completedAt: new Date().toISOString(),
      auditEvent: "replacement_preflight_ready",
      auditData: { replacementJobId: replacement.id }
    }));
    return replacement ?? canceled;
  }

  async #cleanupConflictMerge(job, { preserveTargetChanges = false } = {}) {
    const conflicts = job.details.plan.items.filter(candidate => candidate.mergeStatus === "conflict");
    const item = job.details.plan.items.find(candidate => candidate.worktreeId === job.details.currentWorktreeId)
      ?? (conflicts.length === 1 ? conflicts[0] : null);
    if (item?.mergeStatus !== "conflict") return null;
    await this.#assertPlanBinding(job.details.plan);
    const sourceHead = item.resolutionHead ?? item.commitHead ?? item.sourceHeadBefore;
    const expectedHead = expectedMainHeadBefore(job.details.plan, item.worktreeId);
    const cleanup = await gitWriteBinding.run(job.details.plan.projectGitBinding, () => this.abortMerge({
      repositoryId: job.repositoryId,
      mainPath: job.details.plan.executionPath ?? job.details.plan.mainPath,
      sourceHead,
      expectedMainHead: expectedHead,
      preserveTargetChanges,
      jobId: job.id
    }));
    return { ...cleanup, sourceHead, expectedHead };
  }

  async #replacementPlan(canceled, replan) {
    if (!replan) return canceled;
    await this.#assertPlanBinding(canceled.details.plan);
    if (canceled.details.replacementJobId) {
      return (await this.store.getWorktreeIntegrationJob(canceled.details.replacementJobId)) ?? canceled;
    }
    if (canceled.details.plan.operationType !== "sync") {
      try {
        const cleanup = await this.#cleanupConflictMerge(canceled);
        if (cleanup) canceled = (await this.#update(canceled, {
          details: { ...canceled.details, cleanupResult: { schemaVersion: 1, status: "completed",
            at: new Date().toISOString(), targetWorktreeId: canceled.details.plan.mainWorktreeId,
            targetPath: canceled.details.plan.executionPath ?? canceled.details.plan.mainPath,
            aborted: cleanup.aborted === true, restoredHead: cleanup.mainHead,
            sourceHead: cleanup.sourceHead, expectedHead: cleanup.expectedHead } },
          auditEvent: "replan_cleanup_verified"
        }));
      } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
        (await this.#update(canceled, { error: error.message,
          details: { ...canceled.details, cleanupResult: { schemaVersion: 1, status: "blocked",
            at: new Date().toISOString(), targetWorktreeId: canceled.details.plan.mainWorktreeId,
            targetPath: canceled.details.plan.executionPath ?? canceled.details.plan.mainPath,
            failureCode: error.code ?? "MERGE_CLEANUP_FAILED" },
            failureDiagnostic: integrationFailureDiagnostic(canceled, error) },
          auditEvent: "replan_cleanup_failed", auditData: { code: error.code ?? "MERGE_CLEANUP_FAILED" } }));
        throw error;
      }
    }
    let replacement;
    try {
      const recordedPlan = canceled.details.plan ?? {};
      const priorPlan = recordedPlan.orchestration ? { operationType: "integrate",
        sourceWorktreeIds: recordedPlan.orchestration.requestedWorktreeIds,
        targetWorktreeId: recordedPlan.orchestration.mainWorktreeId } : recordedPlan;
      const operationType = priorPlan.operationType === "merge" ? "batch_merge"
        : priorPlan.operationType === "sync" ? "one_way_sync"
          : priorPlan.operationType === "converge" ? "converge" : priorPlan.operationType === "integrate" ? "integrate" : null;
      replacement = await this.preflight(canceled.repositoryId, {
        ignoreJobId: canceled.id,
        projectId: recordedPlan.projectId, projectGitBinding: recordedPlan.projectGitBinding ?? null,
        ...(operationType ? {
          operationType,
          sourceWorktreeIds: priorPlan.operationType === "converge"
            ? [priorPlan.targetWorktreeId, ...(priorPlan.sourceWorktreeIds ?? [])]
            : priorPlan.sourceWorktreeIds,
          targetWorktreeId: priorPlan.targetWorktreeId
          ,...(priorPlan.taskScope ? {taskScope:priorPlan.taskScope,syncStrategy:priorPlan.syncStrategy} : {})
        } : {})
      }, canceled.id);
    } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
      if (error.code !== "INTEGRATION_JOB_ACTIVE") throw error;
      const replacementId=await this.store.findReplacementIntegrationJobId(canceled.repositoryId,canceled.id);
      replacement=replacementId && await this.#requireJob(replacementId);
      if (!replacement) throw error;
    }
    const previous = await this.#requireJob(canceled.id);
    (await this.#update(previous, {
      details: { ...previous.details, replacementJobId: replacement.id },
      auditEvent: "replacement_preflight_created",
      auditData: { replacementJobId: replacement.id }
    }));
    return replacement;
  }

  async decideCollision(jobId,input) {
    const job=await this.#requireJob(jobId);
    await this.#assertPlanBinding(job.details.plan);
    await this.assertRepositoryWritable(job.repositoryId, this.#writeScope(job));
    const review=job.details.failureDiagnostic?.collisionReview;
    if(job.status!=="paused" || job.details.conflictResolution?.status==="running" || !review?.fingerprint || review.fingerprint!==input?.fingerprint)
      throw new WorktreeIntegrationJobError("COLLISION_DECISION_STALE","请刷新作业，重新核对当前差异。",409);
    const paths=review.differentFiles;
    const prior=job.details.collisionDraft?.fingerprint===review.fingerprint ? job.details.collisionDraft : null;
    const mode=input.mode ?? "apply";
    const offset=input.offset ?? 0;
    if (!["page","text","save","apply"].includes(mode) || !Number.isSafeInteger(offset) || offset<0 || offset>=paths.length)
      throw new WorktreeIntegrationJobError("INVALID_COLLISION_PAGE","差异页已变化，请刷新。",400);
    if (mode==="text") {
      if (!paths.includes(input.path))throw new WorktreeIntegrationJobError("COLLISION_PATH_CHANGED","文件已离开差异清单。",409);
      const text=await this.readMergeText(review,input.path);
      const saved=prior?.files.find(file=>file.path===input.path && file.choice==="merged");
      return {...presentCollisionPage(job,offset),mergeText:{...text,merged:saved?.text}};
    }
    if (mode==="page") return presentCollisionPage(job,offset);
    if ((prior || input.draftRevision!=null) && input.draftRevision!==(prior?.revision??0))
      throw new WorktreeIntegrationJobError("COLLISION_DRAFT_CHANGED","选择已在其他客户端更改，请重新打开核对。",409);
    const files=input.files;
    if (!Array.isArray(files) || files.length>paths.length || (mode==="save" && files.length>100))
      throw new WorktreeIntegrationJobError("COLLISION_DECISIONS_REQUIRED","请核对提交的文件选择。");
    const allowed=new Set(paths);
    const choices=new Map(prior?.files?.map(file=>[file.path,file]));
    for (const file of files) {
      if (!allowed.has(file?.path) || !["parent","source","merged"].includes(file.choice))
        throw new WorktreeIntegrationJobError("COLLISION_DECISIONS_REQUIRED","选择与原作业的文件不匹配。");
      if(file.choice==="merged" && (typeof file.text!=="string" || Buffer.byteLength(file.text)>131072 || file.text.includes("\0")))
        throw new WorktreeIntegrationJobError("INVALID_MERGED_TEXT","请输入 128 KiB 以内的合并文本。");
      choices.set(file.path,file.choice==="merged"?{path:file.path,choice:file.choice,text:file.text}:{path:file.path,choice:file.choice});
    }
    const decision={fingerprint:review.fingerprint,files:Array.from(choices.values())};
    if (mode==="save") {
      const draft={...decision,revision:(prior?.revision??0)+1};
      return presentCollisionPage(await this.#update(job,{details:{...job.details,collisionDraft:draft},
        auditEvent:"collision_choices_saved",auditData:{count:choices.size}}),offset);
    }
    if (choices.size!==paths.length)
      throw new WorktreeIntegrationJobError("COLLISION_DECISIONS_REQUIRED","还有文件未选择版本。");
    const updated=await this.#update(job,{status:"queued",phase:"retry_queued",error:null,
      details:{...job.details,collisionDraft:null,collisionDecision:decision},auditEvent:"collision_decided",
      auditData:{fingerprint:decision.fingerprint,count:choices.size}});
    this.#schedule(updated.id);
    return presentJob(updated);
  }

  async retry(jobId) {
    const job = await this.#requireJob(jobId);
    if (job.phase === "superseded") return presentJob(job);
    return this.#withDeliveryTarget(job, () => this.#retryJob(jobId));
  }
  async #retryJob(jobId) {
    let job = await this.#requireJob(jobId);
    await this.#assertPlanBinding(job.details.plan);
    if (job.phase === "superseded") return presentJob(job);
    if (canReconcileMerge(job) && this.missingMergeHeads) {
      await this.reconcileDispatchSafety(jobId);
      job = await this.#requireJob(jobId);
      if (job.status !== "paused") return presentJob(job);
    }
    job = await this.#reconcileConflictResolution(job);
    if (job.phase.startsWith("rollback_")) throw new WorktreeIntegrationJobError(
      "JOB_ACTION_UNAVAILABLE", "Review the rollback or explicitly return to integration before retrying.", 409);
    if (job.status !== "paused") {
      throw new WorktreeIntegrationJobError("JOB_NOT_PAUSED", "Only a paused task can be retried.", 409);
    }
    if (job.details.conflictResolution?.status === "running") {
      throw new WorktreeIntegrationJobError(
        "CONFLICT_AGENT_RUNNING",
        "Wait for the conflict-resolution Agent to finish before retrying.",
        409
      );
    }
    if (job.details.commitPolicyBlocker) {
      throw new WorktreeIntegrationJobError(
        "COMMIT_POLICY_DECISION_REQUIRED",
        "Choose how to handle every blocked Markdown file before continuing.",
        409
      );
    }
    job = await this.#reconcileInterruptedMerge(job);
    const updated = (await this.#update(job, {
      status: "queued", phase: "retry_queued", error: null,
      details: { ...job.details, stagedTreeBlocker: null, automaticFollow: null, resumeRequiresReplan: false },
      auditEvent: "retry_requested"
    }));
    this.#schedule(updated.id);
    return presentJob(updated);
  }

  async prepareCommitPolicyResolution(jobId) {
    const job = (await this.#requireJob(jobId));
    if (job.details.commitPolicyBlocker) return presentJob(job);
    if (job.status !== "paused") {
      throw new WorktreeIntegrationJobError(
        "JOB_NOT_PAUSED",
        "Only a paused task can prepare Markdown recovery.",
        409
      );
    }
    const paths = legacyCommitPolicyPaths(job.error);
    if (paths.length === 0) {
      throw new WorktreeIntegrationJobError(
        "COMMIT_POLICY_BLOCKER_NOT_ACTIVE",
        "This integration task is not blocked by the Markdown commit policy.",
        409
      );
    }
    const item = job.details.plan.items.find((candidate) =>
      candidate.worktreeId === job.details.currentWorktreeId);
    if (!item) {
      throw new WorktreeIntegrationJobError(
        "WORKTREE_NOT_FOUND",
        "The blocked Worktree no longer exists in this integration task.",
        404
      );
    }
    const error = new WorktreeIntegrationJobError(
      "GIT_ARTIFACT_POLICY_REJECTED",
      "New Markdown files require a decision before integration can continue.",
      409,
      { violations: paths.map((path) => ({ code: "GIT_MARKDOWN_PROMOTION_REQUIRED", path })) }
    );
    const lastIntegrationRetry = [...(job.details.audit ?? [])].reverse()
      .find((entry) => entry.event === "integration_stage_retry");
    const resumeStage = lastIntegrationRetry?.failureStage === "merge_source"
      || (["completed", "recovered", "not_needed"].includes(item.commitStatus)
        && item.mergeStatus === "failed")
      ? "merge_source"
      : "worktree_commit";
    return presentJob(await this.#pauseForCommitPolicy(job, item, error, {
      resumeStage,
      decisionPath: resumeStage === "merge_source"
        ? (job.details.plan.executionPath ?? job.details.plan.mainPath)
        : item.path
    }));
  }

  async resolveCommitPolicy(jobId, input = {}, authorization = null) {
    let job = (await this.#requireJob(jobId));
    await this.#assertPlanBinding(job.details.plan, { sourceId: job.details.commitPolicyBlocker?.worktreeId });
    if (job.details.plan.orchestration) await this.integrationGraph.assertFresh(job.details.plan.orchestration);
    const blocker = job.details.commitPolicyBlocker;
    if (job.status !== "paused" || job.phase !== "awaiting_commit_policy_resolution" || !blocker) {
      throw new WorktreeIntegrationJobError(
        "COMMIT_POLICY_BLOCKER_NOT_ACTIVE",
        "This integration task is not waiting for a Markdown decision.",
        409
      );
    }
    if (input.blockerId !== blocker.id || input.version !== blocker.version) {
      throw new WorktreeIntegrationJobError(
        "COMMIT_POLICY_BLOCKER_CHANGED",
        "The blocked Markdown set changed. Review the latest files before continuing.",
        409
      );
    }
    // Historical persisted supportedActions were UI hints, not an authority
    // boundary. Keep the existing integration contract's four canonical actions.
    const decisions = validateDecisions(blocker.files,input.decisions??[],{supportedActions:MARKDOWN_COMMIT_ACTIONS});
    const item = job.details.plan.items.find((candidate) => candidate.worktreeId === blocker.worktreeId);
    if (!item) throw new WorktreeIntegrationJobError("WORKTREE_NOT_FOUND", "The blocked Worktree no longer exists.", 404);
    const decisionItem = { ...item, path: blocker.decisionPath ?? item.path };
    const { orchestration, operationType, taskScope } = job.details.plan;
    const reviewingSource = blocker.resumeStage === "merge_source" && decisionItem.path === item.path
      && (orchestration || (operationType === "merge" && !taskScope));
    if (reviewingSource) await this.hierarchy.assertIdle([item.worktreeId], false);
    const inspection = {
      path: decisionItem.path, repositoryId: job.repositoryId,
      source: decisionItem.path === item.path ? item : null
    };
    const pendingFiles = blocker.files.filter((file) => !file.appliedAction);
    if (pendingFiles.length > 0) {
      const inspected = await this.inspectCommitPolicyFiles({
        ...inspection,
        mergeFiles: reviewingSource ? blocker.files : null,
        relativePaths: pendingFiles.map((file) => file.path)
      });
      const inspectedByPath = new Map(inspected.map((file) => [file.path, file]));
      const changed = pendingFiles.find((file) => inspectedByPath.get(file.path)?.contentHash !== file.contentHash);
      if (changed) {
        throw new WorktreeIntegrationJobError(
          "COMMIT_POLICY_FILE_CHANGED",
          `${changed.path} changed after the decision panel was opened. Review the latest files before continuing.`,
          409
        );
      }
    }
    // Resolve the whole batch before an earlier delete or ignore can change the tree.
    const owner = pendingFiles.some(file => ["artifact", "track"].includes(decisions.get(file.path)))
      ? await this.store.readCommitPolicyArtifactBinding(job.id, item.worktreeId) : null;
    for (const file of pendingFiles) {
      const action = decisions.get(file.path);
      const common = {
        repositoryId: job.repositoryId,
        jobId: job.id,
        blockerId: blocker.id,
        decisionId: `${job.id}:${blocker.id}:${blocker.version}:${file.path}:${action}`,
        item: decisionItem,
        path: decisionItem.path,
        relativePath: file.path,
        expectedContentHash: file.contentHash
      };
      let result;
      await this.#assertPlanBinding(job.details.plan, { sourceId: item.worktreeId });
      authorization?.check(job, blocker, owner, file.path, file.contentHash);
      if (authorization) common.actorId = authorization.actorId;
      if (action === "ignore") result = await this.ignoreCommitPolicyFile(common);
      else if (action === "delete") result = await this.deleteCommitPolicyFile(common);
      else if (action === "artifact") result = await this.convertCommitPolicyFileToArtifact({ ...common, owner });
      else result = await this.allowCommitPolicyFileTracking({ ...common, owner });
      const current = (await this.#requireJob(job.id));
      const currentBlocker = current.details.commitPolicyBlocker;
      if (!currentBlocker || currentBlocker.id !== blocker.id || currentBlocker.version !== blocker.version) {
        throw new WorktreeIntegrationJobError(
          "COMMIT_POLICY_BLOCKER_CHANGED",
          "The blocked Markdown set changed while decisions were being applied.",
          409
        );
      }
      const files = currentBlocker.files.map((candidate) => candidate.path === file.path ? {
        ...candidate,
        appliedAction: action,
        ...(result?.artifactId ? { artifactId: result.artifactId } : {})
      } : candidate);
      job = (await this.#update(current, {
        details: { ...current.details, commitPolicyBlocker: { ...currentBlocker, files } },
        auditEvent: "commit_policy_file_resolved",
        auditData: { blockerId: blocker.id, path: file.path, action, artifactId: result?.artifactId ?? null }
      }));
    }
    let refreshed = await this.#refreshWorktreeItem(job, blocker.worktreeId);
    if (reviewingSource && refreshed.item.dirty) {
      await this.inspectCommitPolicyFiles({
        ...inspection, relativePaths: [], mergeFiles: job.details.commitPolicyBlocker.files
      });
      // Record the reviewed file decisions on the source branch before resuming.
      const changed = { ...refreshed.item, commitStatus: "pending", commitHead: null,
        commitMessage: `Corptie: apply Markdown decisions in ${item.branchName}`,
        commitProtection: withProtectedPathsDigest(await this.inspectCommitProtection(item.path)) };
      const { details } = refreshed.job;
      const plan = { ...details.plan, items: details.plan.items.map(entry => entry.worktreeId === item.worktreeId ? changed : entry) };
      // A regular merge already owns its sources. A graph step must reclaim
      // this source until its reviewed removal has a new commit.
      if (orchestration) plan.writeWorktreeIds = [...new Set([...plan.writeWorktreeIds, item.worktreeId])];
      const updated = await this.#update(refreshed.job, { details: { ...details, plan,
        ...(orchestration && { graphPolicyRecommit: { worktreeId: item.worktreeId } }) } });
      refreshed = { job: updated, item: changed };
    }
    const resumePatch = blocker.resumeStage === "merge_source"
      ? { mergeStatus: "pending", error: null }
      : { commitStatus: "pending", error: null };
    job = (await this.#item(refreshed.job, blocker.worktreeId, resumePatch,
      "commit_policy_resolved", "commit_policy_decisions_applied", {
      auditData: {
        blockerId: blocker.id,
        resumeStage: blocker.resumeStage ?? "worktree_commit",
        decisions: blocker.files.map((file) => ({ path: file.path, action: decisions.get(file.path) }))
      }
    }));
    const { commitPolicyBlocker: _resolved, ...details } = job.details;
    job = (await this.#update(job, {
      status: "queued",
      phase: "commit_policy_resume_queued",
      error: null,
      details
    }));
    this.#schedule(job.id);
    return presentJob(job);
  }

  async resolveCommitPolicyResidue(jobId, input = {}, authorization = null) {
    let job = (await this.#requireJob(jobId));
    await this.#assertPlanBinding(job.details.plan);
    const residue = legacyCommitPolicyResidue(job);
    if (job.status !== "paused" || !residue) {
      throw new WorktreeIntegrationJobError(
        "COMMIT_POLICY_RESIDUE_NOT_ACTIVE",
        "This integration task does not have a recoverable Markdown Ignore residue.",
        409
      );
    }
    if (typeof this.resolveCommitPolicyResidueFile !== "function") {
      throw new WorktreeIntegrationJobError(
        "COMMIT_POLICY_RESIDUE_UNSUPPORTED",
        "This backend cannot recover a legacy Markdown Ignore residue.",
        501
      );
    }
    const entries = Array.isArray(input.decisions) ? input.decisions : [];
    const decisions = new Map(entries.map((entry) => [entry?.path, entry?.action]));
    if (entries.length !== residue.paths.length || decisions.size !== residue.paths.length
      || residue.paths.some((path) => !decisions.has(path))) {
      throw new WorktreeIntegrationJobError(
        "COMMIT_POLICY_RESIDUE_DECISION_INCOMPLETE",
        "Choose how to recover every Markdown Ignore residue.",
        400
      );
    }
    for (const path of residue.paths) {
      if (!["keep_ignore", "track"].includes(decisions.get(path))) {
        throw new WorktreeIntegrationJobError(
          "COMMIT_POLICY_RESIDUE_ACTION_UNSUPPORTED",
          `Unsupported recovery action for ${path}: ${decisions.get(path) ?? "missing"}.`,
          400
        );
      }
    }
    const sourceItem = job.details.plan.items.find((item) => item.worktreeId === residue.worktreeId);
    if (!sourceItem) {
      throw new WorktreeIntegrationJobError("WORKTREE_NOT_FOUND", "The Markdown source Worktree no longer exists.", 404);
    }
    const owner = residue.paths.some(path => decisions.get(path) === "track")
      ? await this.store.readCommitPolicyArtifactBinding(job.id, sourceItem.worktreeId) : null;
    const mainPath = job.details.plan.executionPath ?? job.details.plan.mainPath;
    const auditDecisions = [];
    for (const path of residue.paths) {
      const action = decisions.get(path);
      let contentHash = null;
      let artifactId = null;
      if (action === "track") {
        const [file] = await this.inspectCommitPolicyFiles({ repositoryId: job.repositoryId, path: mainPath, relativePaths: [path] });
        if (!file) {
          throw new WorktreeIntegrationJobError(
            "COMMIT_POLICY_RESIDUE_FILE_MISSING",
            `${path} is no longer available for Git tracking.`,
            409
          );
        }
        contentHash = file.contentHash;
        await this.#assertPlanBinding(job.details.plan, { sourceId: sourceItem.worktreeId });
        authorization?.check(job, residue, owner, path, contentHash);
        const promoted = await this.allowCommitPolicyFileTracking({
          actorId: authorization?.actorId, owner,
          repositoryId: job.repositoryId,
          jobId: job.id,
          blockerId: `commit_policy_residue:${job.id}`,
          decisionId: `${job.id}:residue:${path}:track:${contentHash}`,
          item: { ...sourceItem, path: mainPath },
          path: mainPath,
          relativePath: path,
          expectedContentHash: contentHash
        });
        artifactId = promoted?.artifactId ?? null;
      }
      auditDecisions.push({ path, action, contentHash, artifactId });
    }
    await this.#assertPlanBinding(job.details.plan);
    authorization?.check(job, residue, owner);
    const prepared = await this.resolveCommitPolicyResidueFile({
      repositoryId: job.repositoryId,
      path: mainPath,
      decisions: auditDecisions.map((decision) => ({
        relativePath: decision.path,
        action: decision.action,
        expectedContentHash: decision.contentHash
      }))
    });
    await this.#assertPlanBinding(job.details.plan);
    const committed = await this.commitChanges({
      path: mainPath,
      expectedHead: prepared.headOid,
      expectedStatusSummary: prepared.statusSummary,
      commitMessage: `Corptie: finalize Markdown decisions for ${job.id}`,
      protectionDecision: null,
      neverRemindPrivateFiles: false,
      jobId: job.id
    });
    const items = job.details.plan.items.map((item) => item.worktreeId === residue.worktreeId ? {
      ...item,
      mergeMainHead: committed.headOid,
      error: null
    } : item);
    job = (await this.#update(job, {
      status: "queued",
      phase: "commit_policy_residue_resolved",
      error: null,
      details: {
        ...job.details,
        plan: { ...job.details.plan, items },
        commitPolicyResidueResolution: {
          resolvedAt: new Date().toISOString(),
          commitHead: committed.headOid,
          decisions: auditDecisions
        }
      },
      auditEvent: "commit_policy_residue_resolved",
      auditData: { worktreeId: residue.worktreeId, commitHead: committed.headOid, decisions: auditDecisions }
    }));
    this.#schedule(job.id);
    return presentJob(job);
  }

  async resolveConflictWithAgent(jobId) {
    const key = String(jobId);
    let observed = await this.#requireJob(key);
    if (canReconcileMerge(observed) && this.missingMergeHeads) {
      await this.reconcileDispatchSafety(key);
      observed = await this.#requireJob(key);
      if (observed.phase === "external_merge_verified") return presentJob(observed);
    }
    if (observed.phase.startsWith("rollback_") || ["completed", "canceled"].includes(observed.status)) return presentJob(observed);
    const active = this.activeConflictResolutions.get(key);
    if (active) return active;
    const operation = this.#withDeliveryTarget(observed, () => this.#resolveConflictWithAgent(key));
    this.activeConflictResolutions.set(key, operation);
    try {
      return await operation;
    } finally {
      if (this.activeConflictResolutions.get(key) === operation) {
        this.activeConflictResolutions.delete(key);
      }
    }
  }

  async #resolveConflictWithAgent(key) {
    let failureStage = "conflict_preflight";
    let retryCount = 0;
    try {
      let job = (await this.#requireJob(key));
      await this.#assertPlanBinding(job.details.plan, { sourceId: job.details.currentWorktreeId, checkOwners: true });
      const item = job.details.plan.items.find((candidate) => candidate.worktreeId === job.details.currentWorktreeId);
      if (job.status !== "paused"
        || !["conflict", "conflict_resolution_preparing"].includes(job.phase)
        || item?.mergeStatus !== "conflict") {
        throw new WorktreeIntegrationJobError(
          "MERGE_CONFLICT_REQUIRED",
          "This integration task does not have an Agent-resolvable merge conflict.",
          409
        );
      }
      const previousAutomation = job.details.conflictAutomation;
      if (previousAutomation?.status !== "running") {
        job = (await this.#update(job, {
          details: {
            ...job.details,
            conflictAutomation: {
              ...previousAutomation,
              status: "running",
              scopeWorktreeIds: previousAutomation?.scopeWorktreeIds ?? [...job.details.plan.mergeOrder],
              completedWorktreeIds: completedMergeWorktreeIds(job.details.plan.items),
              currentWorktreeId: item.worktreeId,
              blockedWorktreeId: null,
              conflictFiles: [...(item.conflictFiles ?? [])],
              failureCode: null,
              failureReason: null,
              startedAt: previousAutomation?.startedAt ?? new Date().toISOString()
            }
          },
          auditEvent: previousAutomation?.status === "blocked"
            ? "conflict_automation_retried"
            : "conflict_automation_started",
          auditData: { worktreeId: item.worktreeId }
        }));
      }
      const sourceHead = item.commitHead ?? item.sourceHeadBefore;
      let expectedMainHead = expectedMainHeadBefore(job.details.plan, item.worktreeId);
      if (!item.conflictTargetHead && job.idempotencyKey?.startsWith("child-delivery:") && this.inspectLegacyConflict) {
        const plan = job.details.plan;
        const recovered = await this.inspectLegacyConflict({
          repositoryId:job.repositoryId, mainPath:plan.mainPath, targetWorktreeId:plan.targetWorktreeId,
          targetBranchName:plan.targetBranchName, sourceHead, conflictFiles:item.conflictFiles, expectedMainHead
        });
        if (recovered) {
          const updatedPlan = {...plan, items:plan.items.map(entry => entry.worktreeId === item.worktreeId
            ? {...entry, conflictTargetHead:recovered, recoveredConflictBaseline:true} : entry)};
          job = await this.#update(job, {details:{...job.details, plan:updatedPlan},
            auditEvent:"conflict_target_head_recovered", auditData:{worktreeId:item.worktreeId,
              previousHead:expectedMainHead, targetHead:recovered, sourceHead}});
          expectedMainHead = recovered;
        }
      }
      const conflictKey = conflictResolutionKey(job, item, sourceHead, expectedMainHead);
      let resolution = job.details.conflictResolution;
      if (resolution && !conflictResolutionMatches(job, resolution, item, conflictKey)) {
        job = (await this.#update(job, {
          details: withoutConflictResolution(job.details),
          auditEvent: "stale_conflict_resolution_cleared",
          auditData: { worktreeId: item.worktreeId }
        }));
        resolution = null;
      }
      if (resolution?.status === "failed") {
        job = (await this.#update(job, {
          details: withoutConflictResolution(job.details),
          auditEvent: "failed_conflict_resolution_cleared",
          auditData: { worktreeId: item.worktreeId }
        }));
        resolution = null;
      }
      if (resolution?.sessionId) return presentJob(job);

      // Publish the plan Session before touching the target's in-progress merge.
      // Keep its identity independent of the per-step resolution checkpoint.
      if (this.allocateConflictSessionWorkspace && !job.details.conflictAutomation?.sessionId) {
        failureStage = "session_creation";
        await this.#assertPlanBinding(job.details.plan);
        const sessionWorkspace = resolution?.workspace ?? await this.allocateConflictSessionWorkspace(presentJob(job));
        if (!job.details.audit.some(entry => entry.event === "conflict_workspace_created")) {
          job = (await this.#update(job, { auditEvent: "conflict_workspace_created", auditData: {
            worktreeId: sessionWorkspace.worktreeId, branchName: sessionWorkspace.branchName,
            worktreePath: sessionWorkspace.path
          } }));
        }
        let created;
        for (let attempt = 0; attempt < this.maxConflictFallbackAttempts; attempt += 1) {
          try {
            created = await this.launchConflictResolution({
              job: presentJob(job), item, workspace: sessionWorkspace, sourceHead, expectedMainHead, createOnly: true
            });
            break;
          } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
            if (!isRecoverableConflictFallbackError(error)) throw error;
            if (attempt + 1 === this.maxConflictFallbackAttempts) {
              throw conflictFallbackFailure(error, failureStage, attempt + 1);
            }
            job = (await this.#update(job, { auditEvent: "conflict_fallback_retry",
              auditData: { failureStage, retryCount: attempt + 1, code: error.code } }));
          }
        }
        job = (await this.#update(job, {
          details: {
            ...job.details,
            conflictAutomation: {
              ...job.details.conflictAutomation,
              workerSessionId: created.workerSessionId, sessionId: created.sessionId, sessionName: created.sessionName,
              agentId: created.agentId, agentName: created.agentName,
              workspaceId: sessionWorkspace.worktreeId, workspacePath: sessionWorkspace.path
            }
          },
          auditEvent: "conflict_session_ready",
          auditData: { sessionId: created.sessionId, worktreeId: sessionWorkspace.worktreeId }
        }));
      }
      // A reviewed one-click step has one authorized target and fixed source commits.
      // Child deliveries, synchronization and convergence retain their own boundaries.
      const { plan } = job.details;
      const remainingSources = plan.operationType === "merge" && !plan.taskScope
        && plan.orchestration?.mainWorktreeId === plan.mainWorktreeId && job.details.graphExecution?.phase === "steps"
        && job.details.graphExecution.activeStepId
        ? pendingMergeSources(plan) : null;
      if (remainingSources) await this.#assertIntegrationScopeFresh(job);
      let workspace = resolution?.workspace ?? null;
      if (!workspace) {
        failureStage = "workspace_creation";
        let preparation;
        for (let attempt = 0; attempt < this.maxConflictFallbackAttempts; attempt += 1) {
          retryCount = attempt;
          try {
            await this.#assertPlanBinding(job.details.plan);
            preparation = await this.prepareConflictResolution({
              repositoryId: job.repositoryId,
              targetWorktreeId: job.details.plan.mainWorktreeId,
              mainPath: job.details.plan.executionPath ?? job.details.plan.mainPath,
              jobId: job.id,
              sourceHead,
              expectedMainHead,
              conflictFiles: item.conflictFiles,
              recoveredConflictBaseline:job.details.plan.items.find(entry => entry.worktreeId === item.worktreeId)?.recoveredConflictBaseline,
              targetBranchName:job.details.plan.targetBranchName,
            });
            break;
          } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
            if (job.details.plan.items.find(entry => entry.worktreeId === item.worktreeId)?.recoveredConflictBaseline
                && error.code === "MAIN_HEAD_CHANGED") throw error;
            if (!isRecoverableConflictFallbackError(error)) throw error;
            if (attempt + 1 >= this.maxConflictFallbackAttempts) {
              throw conflictFallbackFailure(error, failureStage, attempt + 1);
            }
            job = (await this.#update(job, {
              auditEvent: "conflict_fallback_retry",
              auditData: {
                failureStage,
                retryCount: attempt + 1,
                code: error.code ?? "CONFLICT_WORKSPACE_PREPARE_FAILED"
              }
            }));
          }
        }
        if (preparation.alreadyResolved) {
          job = (await this.#item(job, item.worktreeId, {
            mergeStatus: "recovered",
            mergeMainHead: preparation.mainHead,
            conflictFiles: [],
            error: null
          }, "conflict_resolution_ready", "merge_recovered_externally"));
          const resumed = (await this.#update(job, {
            status: "queued",
            phase: "retry_queued",
            error: null,
            auditEvent: "external_conflict_resolution_detected"
          }));
          this.#schedule(resumed.id);
          return presentJob(resumed);
        }
        if (preparation.readyForRetry) {
          const resumed = (await this.#update(job, {
            status: "queued",
            phase: "retry_queued",
            error: null,
            auditEvent: "resolved_merge_ready_for_retry"
          }));
          this.#schedule(resumed.id);
          return presentJob(resumed);
        }
        workspace = preparation;
        job = (await this.#update(job, {
          phase: "conflict_resolution_preparing",
          details: {
            ...job.details,
            conflictResolution: {
              status: "preparing",
              ...(remainingSources && { mergeRemaining: true }),
              worktreeId: item.worktreeId,
              conflictKey,
              workspace
            }
          },
          auditEvent: "conflict_workspace_created",
          auditData: {
            worktreeId: workspace.worktreeId,
            branchName: workspace.branchName,
            worktreePath: workspace.path,
            retryCount: retryCount + Number(workspace.retryCount ?? 0)
          }
        }));
      }

      failureStage = "session_creation";
      let created;
      for (let attempt = 0; attempt < this.maxConflictFallbackAttempts; attempt += 1) {
        retryCount = attempt;
        try {
          created = await this.launchConflictResolution({
            job: presentJob(job),
            item,
            workspace,
            sourceHead,
            remainingSources,
            expectedMainHead: workspace.headOid ?? expectedMainHead
          });
          break;
        } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
          if (!isRecoverableConflictFallbackError(error)) throw error;
          if (attempt + 1 >= this.maxConflictFallbackAttempts) {
            throw conflictFallbackFailure(error, failureStage, attempt + 1);
          }
          job = (await this.#update(job, {
            auditEvent: "conflict_fallback_retry",
            auditData: {
              failureStage,
              retryCount: attempt + 1,
              code: error.code ?? "CONFLICT_SESSION_CREATE_FAILED",
              branchName: workspace.branchName,
              worktreePath: workspace.path
            }
          }));
        }
      }
      return presentJob((await this.#update(job, {
        status: "paused",
        phase: "conflict_resolution_running",
        error: null,
        details: {
          ...job.details,
          conflictAutomation: {
            ...job.details.conflictAutomation,
            workerSessionId: created.workerSessionId,
            sessionId: created.sessionId,
            sessionName: created.sessionName ?? null,
            agentId: created.agentId,
            agentName: created.agentName,
            workspaceId: workspace.worktreeId,
            workspaceBranch: workspace.branchName,
            workspacePath: workspace.path
          },
          conflictResolution: {
            status: "running",
            ...(remainingSources && { mergeRemaining: true }),
            worktreeId: item.worktreeId,
            conflictKey,
            workspace,
            workerSessionId: created.workerSessionId,
            sessionId: created.sessionId,
            sessionName: created.sessionName ?? null,
            agentId: created.agentId,
            agentName: created.agentName,
            instructionId: created.instructionId ?? null,
            retryCount
          }
        },
        auditEvent: "conflict_agent_started",
        auditData: {
          worktreeId: workspace.worktreeId,
          sessionName: created.sessionName ?? null,
          branchName: workspace.branchName,
          worktreePath: workspace.path,
          retryCount,
          failureStage: null,
          reusedPlanSession: created.reused === true
        }
      })));
    } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
      const job = (await this.store.getWorktreeIntegrationJob(key));
      if (job) {
        if (error.code === "GIT_ARTIFACT_POLICY_REJECTED" && error.policySourceId && job.status === "paused") {
          const source = pendingMergeSources(job.details.plan).find(entry => entry.worktreeId === error.policySourceId);
          if (source) {
            await this.#pauseForCommitPolicy(job, source, error, { resumeStage:"merge_source" });
            return presentJob(await this.#requireJob(key));
          }
        }
        const item = job.details.plan.items.find((candidate) => candidate.worktreeId === job.details.currentWorktreeId);
        const existingResolution = job.details.conflictResolution;
        const blocked = (await this.#update(job, {
          status: "paused",
          phase: "conflict",
          error: error.message,
          details: {
            ...job.details,
            ...(existingResolution?.workspace && !existingResolution.sessionId ? {
              conflictResolution: { ...existingResolution, status: "failed" }
            } : {}),
            conflictAutomation: blockedConflictAutomation(job, item, error)
          },
          auditEvent: "conflict_agent_failed",
          auditData: {
            code: error.code ?? "CONFLICT_AGENT_FAILED",
            failureStage: error.failureStage ?? failureStage,
            retryCount: error.retryCount ?? retryCount,
            sessionName: existingResolution?.sessionName ?? null,
            branchName: item?.branchName ?? null,
            worktreePath: item?.path ?? null
          }
        }));
        if (failureStage === "workspace_creation" && blocked.details.conflictAutomation?.sessionId) {
          try {
            await this.notifyConflictPreparationFailure?.(presentJob(blocked), item, error);
          } catch (deliveryError) {
      if(isWorkspaceOutcomeUnknown(deliveryError))throw deliveryError;
            (await this.#update(blocked, { auditEvent: "conflict_diagnostic_delivery_failed",
              auditData: { code: deliveryError.code ?? "DELIVERY_FAILED" } }));
          }
        }
      }
      throw error;
    }
  }

  async recover() {
    const ids=[];
    let page;
    do {
      page=await this.store.listIntegrationRecoveryIds(ids.at(-1) ?? "");
      ids.push(...page);
    } while(page.length===128);
    let count=0;
    for(const id of ids){
      let job = await this.store.getWorktreeIntegrationJob(id);
      if (!job) continue;
      this.#trackConflict(job);
      if (job.status === "completed") {
        await this.#cleanupConflictSession(job);
        await this.store.retireWorktreeIntegrationJob?.(id);
        continue;
      }
      if (job.status === "canceled" && job.phase !== "canceled_conflict_preserved") {
        await this.store.retireWorktreeIntegrationJob?.(id);
        continue;
      }
      if (ACTIVE_JOB_STATUSES.includes(job.status)) {
        try {
          await this.#assertPlanBinding(job.details.plan, { checkOwners: true });
        } catch (error) {
          if (error.code !== "PROJECT_GIT_BINDING_CHANGED") throw error;
          await this.#pause(job, error);
          continue;
        }
      }
      if (job.status === "cancellation_requested" && ["rollback_stopping", "rollback_running"].includes(job.phase)) {
        await this.#finishCancellation(job);
        await this.store.retireWorktreeIntegrationJob?.(id);
        continue;
      }
      if (job.status === "paused" && ["rollback_review", "cancellation_cleanup_failed"].includes(job.phase)) continue;
      if(job.phase==="outcome_unknown" && job.details.plan.operationType === "sync"){
        await this.#recoverUnknownSync(job); continue;
      }
      if (canReconcileMerge(job) && this.missingMergeHeads && (job.details.conflictAutomation?.status === "running"
          || job.details.conflictResolution?.failureCode === "RESOLUTION_WORKTREE_DIRTY")) {
        await this.reconcileDispatchSafety(id);
        if ((await this.#requireJob(id)).status !== "paused") continue;
      }
      if (job.status === "paused" && job.phase === "conflict" &&
          job.details.conflictResolution?.failureCode === "RESOLUTION_WORKTREE_DIRTY") {
        await this.#reconcileConflictResolution(job, true);
        continue;
      }
      if(job.status==="paused" && job.phase !== "outcome_unknown" && job.details.conflictAutomation?.status!=="running"
          && !(["awaiting_integration_acceptance","recovery_required"].includes(job.phase) && job.details.plan.orchestration)
        || job.status==="canceled" && job.phase==="canceled_conflict_preserved"){
        await this.#update(job,{status:job.status,auditEvent:"dispatch_recovery_started"});
        try {
          await this.reconcileDispatchSafety(id);
        } catch (error) {
          if (error.code !== "TASK_PARENT_UNAVAILABLE") throw error;
          console.warn(`[git-recovery] job=${id} code=${error.code} error=${redactInlineSecrets(error.message)}`);
        }
        if (job.status === "canceled") await this.store.retireWorktreeIntegrationJob?.(id);
        continue;
      }
      if(!["paused","queued","running","cancellation_requested","replanning"].includes(job.status)) continue;
      count++;
      try {
        job = await this.#reconcileInterruptedMerge(job);
      } catch (error) {
        const paused = await this.store.holdWorktreeIntegrationOutcome(job.id, {
          code: error.code ?? "INTEGRATION_RECOVERY_BLOCKED", message: redactInlineSecrets(error.message),
          effectId: error.effectId ?? null, worktreeId: job.details.currentWorktreeId, at: new Date().toISOString()
        });
        this.onEvent("WorktreeIntegrationJobChanged", { job: presentJob(paused) });
        continue;
      }
      if (["cancellation_requested", "replanning"].includes(job.status)) {
        await this.#finishCancellation(job, { replan: job.details.replanAfterCancel === true });
        await this.store.retireWorktreeIntegrationJob?.(id);
        continue;
      }
      if (job.status === "paused" && job.details.conflictAutomation?.status === "running") {
        const reconciled = (await this.#reconcileConflictResolution(job));
        if (reconciled.status === "paused"
          && ["conflict", "conflict_resolution_preparing"].includes(reconciled.phase)) {
          (await this.#scheduleAutomaticConflictResolution(reconciled.id));
        }
        continue;
      }
      if (job.status === "paused" && job.details.commitPolicyBlocker) {
        continue;
      }
      (await this.#update(job, { status: "queued", phase: "recovery_queued", auditEvent: "backend_recovered" }));
      this.#schedule(job.id);
    }
    return count;
  }

  async #reconcileInterruptedMerge(job) {
    const { plan } = job.details;
    if (plan.operationType === "sync") return job;
    const mainPath = plan.executionPath ?? plan.mainPath;
    const item = plan.items.find(candidate => candidate.worktreeId === job.details.currentWorktreeId);
    const uncertain = job.phase === "outcome_unknown";
    if (!uncertain && !(job.status === "running" && item?.mergeStatus === "running")) return job;
    if (!item || item.isMain || !this.reconcileMergeEffect) {
      if (!uncertain) return job;
      throw new WorktreeIntegrationJobError("INTEGRATION_RECOVERY_BLOCKED",
        "The interrupted step has no identifiable merge target. Review the current worktree before continuing.", 409);
    }
    const sourceHead = item.resolutionHead ?? item.commitHead ?? item.sourceHeadBefore;
    const expectedMainHead = expectedMainHeadBefore(plan, item.worktreeId);
    const input = {
      jobId: job.id, repositoryId: job.repositoryId, mainPath, sourceHead, expectedMainHead,
      branchName: plan.targetBranchName ?? plan.items.find(candidate => candidate.isMain)?.branchName, targetWorktreeId: plan.mainWorktreeId
    };
    const evidence = await this.reconcileMergeEffect(input);
    const details = { ...job.details, interruptedMerge: { worktreeId: item.worktreeId, sourceHead, expectedMainHead, evidence } };
    delete details.operationOutcome;
    delete details.failureDiagnostic;
    return this.#update(job, { details, error: null, auditEvent: "merge_effect_reconciled",
      auditData: { worktreeId: item.worktreeId, evidence } });
  }

  async #recoverUnknownSync(job) {
    const plan = job.details.plan;
    if (plan.operationType !== "sync" || plan.syncMode !== "one_way" || plan.orchestration
        || job.details.graphExecution || !this.verifySyncResult) return;
    const pending = plan.items.filter(item => !item.isMain && !["completed","already_integrated","recovered"].includes(item.mergeStatus));
    if (!pending.length || pending.some(item => !["running","outcome_unknown"].includes(item.mergeStatus))) return;
    const verified = new Map();
    for (const item of pending) {
      const head = await this.verifySyncResult({repositoryId:job.repositoryId,item,targetHead:plan.mainHeadBefore});
      if (!head) return;
      verified.set(item.worktreeId,head);
    }
    const details = {...job.details,plan:{...plan,items:plan.items.map(item=>verified.has(item.worktreeId)
      ? {...item,mergeStatus:"recovered",mergeMainHead:verified.get(item.worktreeId),completedAt:new Date().toISOString(),error:null} : item)}};
    delete details.operationOutcome;
    delete details.failureDiagnostic;
    details.progress = progressFor(details.plan.items);
    if (details.progress.completed !== details.progress.total) return;
    await this.#update(job,{status:"completed",phase:"completed",details,currentWorktreeId:null,error:null,
      completedAt:new Date().toISOString(),auditEvent:"sync_result_verified"});
    await this.store.retireWorktreeIntegrationJob?.(job.id);
  }

  #schedule(jobId) {
    setImmediate(() => this.#run(jobId).catch(async (error) => {
      if(isWorkspaceOutcomeUnknown(error)){
        const diagnostic={code:error.code ?? "WORKSPACE_EFFECT_OUTCOME_UNKNOWN",message:redactInlineSecrets(error.message),
          worktreeId:error.worktreeId ?? null,effectId:error.effectId ?? null,commandStarted:error.commandStarted ?? null,at:new Date().toISOString()};
        console.warn("[worktree-integration] outcome unknown", {jobId,...diagnostic});
        const current = await this.#requireJob(jobId);
        if (current.status === "cancellation_requested" && current.phase === "rollback_stopping") {
          await this.#finishCancellation(current);
          await this.store.retireWorktreeIntegrationJob?.(jobId);
          return;
        }
        const paused=await this.store.holdWorktreeIntegrationOutcome(jobId,diagnostic);
        this.onEvent("WorktreeIntegrationJobChanged",{job:presentJob(paused)});
        return;
      }
      const job = (await this.store.getWorktreeIntegrationJob(jobId));
      if (job && !["paused", "completed", "canceled", "cancellation_requested"].includes(job.status)) {
        (await this.#pause(job, error));
      }
    }));
  }

  async #run(jobId) {
    const job = await this.#requireJob(jobId);
    return gitWriteBinding.run(job.details.plan.projectGitBinding, () =>
      this.#withDeliveryTarget(job,()=>this.#executeJob(jobId)));
  }

  async #withDeliveryTarget(job, execute) {
    const match = /^child-delivery:(.+):merge:([a-f0-9]+)$/.exec(job.idempotencyKey ?? "");
    if (!match) return deliveryMergeTarget.run(undefined,execute);
    const row = await this.store.readApprovedChildDeliveryRow(match[1]);
    if (row?.state==="superseded" && JSON.parse(row.progress_json ?? "{}").withdrawal
        && job.status!=="cancellation_requested")
      throw new WorktreeIntegrationJobError("CHILD_REQUEST_SUPERSEDED","回收已撤销，原交付作业不能继续合并。",409);
    const snapshot = row && JSON.parse(row.snapshot_json);
    const git = snapshot?.git;
    if (!git || git.parentWorktreeId !== job.details.plan.targetWorktreeId ||
        job.details.plan.sourceWorktreeIds?.length !== 1 || git.worktreeId !== job.details.plan.sourceWorktreeIds[0])
      return deliveryMergeTarget.run(undefined,execute);
    return deliveryMergeTarget.run({target:git.parentWorktreeId, stoppedSource:snapshot.version === 3 ? git.worktreeId : null},execute);
  }

  async #executeJob(jobId) {
    if (this.activeJobs.has(jobId)) return;
    const admitted=(await this.#requireJob(jobId)),scope=this.#writeScope(admitted);
    const delivery = admitted.idempotencyKey?.startsWith("child-delivery:") && ["queued","running"].includes(admitted.status);
    // A paused conflict review may list every tree in its original plan.
    // Follow checks the actual source Session and Git state under the write lock.
    const blocker=!admitted.details.automaticFollow &&
      await this.store.readIntegrationBlockerId(admitted.repositoryId,jobId,[...scope],Boolean(delivery));
    if(blocker || !this.#claimExecution(admitted,scope)) return;
    try {
      let job = (await this.#requireJob(jobId));
      if (job.status === "cancellation_requested") {
        await this.#finishCancellation(job, { replan: job.details.replanAfterCancel === true });
        return;
      }
      if (!['queued', 'running'].includes(job.status)) return;
      await this.#assertPlanBinding(job.details.plan, { checkOwners: true });
      await this.#assertReleasedWorktreesUnchanged(job);
      job = (await this.#requireJob(jobId));
      if (await this.#stopIfRequested(jobId)) return;
      if (!['queued', 'running'].includes(job.status)) return;
      if (job.details.plan.orchestration) {
        await this.integrationGraph.assertFresh(job.details.plan.orchestration);
        if (job.details.graphExecution?.phase !== "committing") {
          const next = await this.#prepareGraphStep(job);
          if (!next) return;
          job = next;
        }
      }
      await this.#assertIntegrationScopeFresh(job);
      if (await this.#stopIfRequested(jobId)) return;
      job = (await this.#requireJob(jobId));
      job = (await this.#update(job, { status: "running", phase: "validating", auditEvent: "execution_started" }));
      await this.#assertAutomaticFollowSafe(job);
      let items = job.details.plan.items;
      const completedAny = items.some((item) => ["completed", "recovered"].includes(item.commitStatus)
        || ["completed", "already_integrated", "recovered"].includes(item.mergeStatus))
        || job.details.conflictResolution?.status === "ready"
        || job.details.convergenceWorkspace != null;
      const executionProgressed = completedAny || integrationExecutionProgressed(job);
      if (job.details.executionValidationCompleted !== true && !executionProgressed) {
        const current = await this.inspectRepository(job.repositoryId, {
          forceFresh: true,
          worktreeIds: [job.details.plan.mainWorktreeId, ...(job.details.plan.validationSnapshot ?? job.details.plan.items).map(item => item.worktreeId)],
          reason: "integration_execution_validation"
        });
        const relevant = job.details.plan.orchestration
          ? { ...current, worktrees: current.worktrees.filter(tree => job.details.plan.validationSnapshot.some(item => item.worktreeId === tree.worktreeId)) } : current;
        const mismatch = planInspectionMismatch(job.details.plan, relevant);
        if (mismatch || !executionProgressed) {
          job=await this.#refreshPlan(job);
          items=job.details.plan.items;
        }
      }

      if (job.details.executionValidationCompleted !== true) {
        job = (await this.#update(job, {
          details: { ...job.details, executionValidationCompleted: true },
          auditEvent: "execution_validation_completed"
        }));
        items = job.details.plan.items;
      }
      if (job.details.plan.orchestration && !job.details.graphExecution) {
        job = (await this.#update(job, { details: { ...job.details, graphExecution: { phase: "committing", index: 0,
          steps: job.details.plan.orchestration.steps.map(step => ({ ...step, status: "pending" })),
          reviewedItems: job.details.plan.items, expectedHeads: Object.fromEntries(job.details.plan.items.map(item => [item.worktreeId, item.sourceHeadBefore])) } }, auditEvent: "integration_graph_initialized" }));
      }

      for (const item of items) {
        if (item.commitStatus === "not_needed" || ["completed", "recovered"].includes(item.commitStatus)) continue;
        if (await this.#stopIfRequested(jobId)) return;
        await this.#assertWorktreeIdle(job.repositoryId, item.worktreeId);
        job = (await this.#item(job, item.worktreeId, { commitStatus: "running", error: null }, "committing", "commit_started"));
        let result;
        let commitInputItem = item;
        for (let attempt = 0; attempt < this.maxConflictFallbackAttempts; attempt += 1) {
          await this.#assertCommitProtectionBinding(job, commitInputItem);
          await this.#assertPlanBinding(job.details.plan, { sourceId: item.worktreeId });
          try {
            result = await this.commitChanges({
              path: commitInputItem.path,
              expectedHead: commitInputItem.sourceHeadBefore,
              expectedStatusSummary: commitInputItem.statusSummary,
              commitMessage: commitInputItem.commitMessage,
              protectionDecision: job.details.commitProtectionDecisions?.[item.worktreeId]?.decision ?? null,
              neverRemindPrivateFiles: job.details.commitProtectionDecisions?.[item.worktreeId]?.neverRemind === true,
              jobId
            });
            break;
          } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
            if (error?.code === "GIT_ARTIFACT_POLICY_REJECTED") {
              await this.#pauseForCommitPolicy(job, commitInputItem, error);
              return;
            }
            if (["INTEGRATION_STAGED_TREE_REJECTED", "INTEGRATION_INDEX_CHANGED"].includes(error?.code)) {
              throw error;
            }
            if (!isRecoverableConflictFallbackError(error) || attempt + 1 >= this.maxConflictFallbackAttempts) {
              throw conflictFallbackFailure(error, "worktree_commit", attempt + 1);
            }
            const refreshed = await this.#refreshWorktreeItem(job, item.worktreeId);
            job = refreshed.job;
            commitInputItem = refreshed.item;
            job = (await this.#update(job, {
              auditEvent: "integration_stage_retry",
              auditData: {
                failureStage: "worktree_commit",
                retryCount: attempt + 1,
                code: error.code ?? "WORKTREE_COMMIT_FAILED",
                branchName: commitInputItem.branchName,
                worktreePath: commitInputItem.path
              }
            }));
          }
        }
        job = (await this.#item(job, item.worktreeId, {
          commitStatus: result.recovered ? "recovered" : (result.committed ? "completed" : "not_needed"),
          commitHead: result.headOid,
          error: null
        }, "committing", "commit_completed"));
        items = job.details.plan.items;
        if (await this.#stopIfRequested(jobId)) return;
      }

      if (job.details.graphPolicyRecommit) {
        const state = job.details.graphExecution;
        const source = job.details.plan.items.find(item => item.worktreeId === job.details.graphPolicyRecommit.worktreeId);
        const index = state.index;
        const { graphPolicyRecommit: _done, ...details } = job.details;
        const resumeBatch = state.steps[index].kind === "merge" && state.phase === "steps";
        (await this.#update(job, { status: "queued", phase: "step_queued", currentWorktreeId: null,
          details: { ...details,
            ...(resumeBatch && { plan: { ...details.plan, writeWorktreeIds: [details.plan.mainWorktreeId] } }),
            graphExecution: { ...state, index, activeStepId: resumeBatch ? state.activeStepId : null,
            expectedHeads: { ...state.expectedHeads, [source.worktreeId]: source.commitHead ?? source.sourceHeadBefore },
            reviewedItems:state.reviewedItems.map(item=>item.worktreeId===source.worktreeId ? source : item),
            steps: resumeBatch ? state.steps : state.steps.map((step, at) => at === index ? {...step,status:"pending"} : step) } },
          auditEvent: resumeBatch ? "integration_policy_source_committed" : "integration_policy_requires_new_acceptance" }));
        this.#schedule(jobId);
        return;
      }

      if (job.details.graphExecution?.phase === "committing") {
        const state = job.details.graphExecution;
        (await this.#update(job, { status: "queued", phase: "step_queued", currentWorktreeId: null,
          details: { ...job.details, graphExecution: { ...state, phase: "steps", reviewedItems: job.details.plan.items,
            expectedHeads: Object.fromEntries(job.details.plan.items.map(item => [item.worktreeId, item.commitHead ?? item.sourceHeadBefore])) } },
          auditEvent: "integration_graph_commits_completed" }));
        this.#schedule(jobId);
        return;
      }

      if (job.details.plan.operationType === "sync") {
        if (!await this.#runSync(jobId)) return;
        job = (await this.#requireJob(jobId));
        items = job.details.plan.items;
      }

      if (job.details.plan.operationType === "converge") {
        if (typeof this.prepareConvergence !== "function") {
          throw new WorktreeIntegrationJobError("CONVERGENCE_UNSUPPORTED", "This backend cannot prepare an isolated convergence Worktree yet.", 501);
        }
        let workspace = job.details.convergenceWorkspace;
        if (!workspace) {
          workspace = await this.prepareConvergence({
            repositoryId: job.repositoryId,
            workingDirectory: job.details.plan.mainPath,
            baseHead: job.details.plan.mainHeadBefore,
            jobId
          });
          job = (await this.#update(job, {
            phase: "preparing_convergence",
            details: {
              ...job.details,
              convergenceWorkspace: workspace,
              plan: { ...job.details.plan, executionPath: workspace.path }
            },
            auditEvent: "convergence_workspace_prepared"
          }));
        }
      }

      if (this.missingMergeHeads && (job.details.conflictResolution?.status === "ready"
          || (job.details.plan.operationType === "merge" && !job.details.plan.taskScope
            && items.some(item => item.mergeStatus === "pending")))) {
        const plan = job.details.plan;
        const snapshot = await this.inspectRepository(job.repositoryId, { forceFresh: true, worktreeIds: [plan.mainWorktreeId] });
        const target = snapshot.worktrees.find(tree => tree.worktreeId === plan.mainWorktreeId);
        const integrated = await this.#integratedSources(job, target);
        if (integrated.length) {
          job = await this.#recordIntegrated(job, target, integrated);
          items = job.details.plan.items;
        }
      }
      let expectedMainHead = items.find((item) => item.isMain)?.commitHead
        ?? job.details.plan.mainHeadBefore;
      for (let item of job.details.plan.operationType === "sync" ? [] : items) {
        if (item.isMain || item.mergeStatus === "not_needed"
          || ["completed", "already_integrated", "recovered"].includes(item.mergeStatus)) {
          if (item.mergeMainHead) expectedMainHead = item.mergeMainHead;
          continue;
        }
        if (await this.#stopIfRequested(jobId)) return;
        // A one-click job already committed every source before opening its first merge.
        // Never absorb a new edit from a released source while another conflict is pending.
        const fixedSources = !job.details.plan.taskScope && (job.details.graphExecution?.phase === "steps"
          || (!job.details.graphExecution && job.details.plan.operationType === "merge"));
        if (!fixedSources) {
          const refreshed = await this.#refreshWorktreeItem(job, item.worktreeId, {
            commitPendingSourceChanges: item.worktreeId !== job.details.plan.projectGitBinding?.worktreeId
          });
          job = refreshed.job;
          item = refreshed.item;
          items = job.details.plan.items;
        }
        let sourceHead = item.resolutionHead ?? item.commitHead ?? item.sourceHeadBefore;
        const resolution = job.details.conflictResolution;
        const originalSourceHead = item.commitHead ?? item.sourceHeadBefore;
        const expectedResolutionMainHead = expectedMainHeadBefore(job.details.plan, item.worktreeId);
        const expectedConflictKey = conflictResolutionKey(
          job, item, originalSourceHead, expectedResolutionMainHead
        );
        if (!item.resolutionHead
          && resolution?.status === "ready"
          && resolution.worktreeId === item.worktreeId
          && resolution.conflictKey === expectedConflictKey) {
          let verified;
          try {
            verified = await this.inspectConflictResolution(this.#conflictInspection(job,item,resolution));
          } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
            if (!isConflictResolutionRejection(error)) throw error;
            (await this.#rejectConflictResolution(job, item, resolution, error));
            return;
          }
          sourceHead = verified.resolvedHead;
          if (resolution.mergeRemaining) {
            if (verified.missingHeads.length || verified.needsTargetMerge) {
              await this.#continueMissingSources(job, item, resolution, verified);
              return;
            }
            if (verified.published) {
              expectedMainHead = verified.mainHead;
              job = await this.#item(job, item.worktreeId, {
                resolutionHead: sourceHead, mergeMainHead: expectedMainHead, mergeStatus: "recovered",
                conflictFiles: [], error: null
              }, "validating_resolution", "conflict_resolution_verified", {
                forRemaining: true, clearConflictResolution: true, auditData: { targetHead: expectedMainHead }
              });
              break;
            }
          }
          job = (await this.#item(job, item.worktreeId, {
            resolutionHead: verified.resolvedHead,
            ...(resolution.mergeRemaining && { includesRemaining: true, conflictTargetHead: verified.mainHead }),
            conflictFiles: [],
            error: null
          }, "validating_resolution", "conflict_resolution_verified", {
            auditData: {
              sessionName: resolution.sessionName ?? null,
              branchName: resolution.workspace.branchName,
              worktreePath: resolution.workspace.path,
              retryCount: resolution.retryCount ?? 0,
              failureStage: "completed"
            }
          }));
          item = job.details.plan.items.find(entry => entry.worktreeId === item.worktreeId);
        }
        if (!fixedSources) await this.#assertWorktreeIdle(job.repositoryId, item.worktreeId);
        const allowRecordedMergeRecovery = ["running", "conflict", "failed"].includes(item.mergeStatus);
        const targetId = job.details.plan.mainWorktreeId;
        // Capture only at the first write to this target. A legacy interrupted
        // merge lacks an authorized original workspace and cannot be backfilled.
        if (this.captureRollbackBaseline && job.details.rollbackBaselines && job.details.plan.operationType !== "converge"
          && !Object.hasOwn(job.details.rollbackBaselines ?? {}, targetId)
          && !allowRecordedMergeRecovery && !integrationRollbackTargets(job).some(target => target.worktreeId === targetId)) {
          const target = items.find(candidate => candidate.worktreeId === targetId);
          const checkpoint = await this.captureRollbackBaseline({ jobId, worktreeId: targetId,
            path: target.path, branchName: target.branchName, expectedHead: target.sourceHeadBefore });
          job = await this.#update(job, { details: { ...job.details,
            rollbackBaselines: { ...job.details.rollbackBaselines, [targetId]: checkpoint } },
            auditEvent: "rollback_baseline_checked", auditData: { worktreeId: targetId, savedLocalChanges: Boolean(checkpoint) } });
        }
        job = (await this.#item(
          job,
          item.worktreeId,
          { mergeStatus: "running", error: null },
          "merging",
          "merge_started",
          { clearConflictResolution: true }
        ));
        try {
          let result;
          for (let attempt = 0; attempt < this.maxConflictFallbackAttempts; attempt += 1) {
            try {
              await this.#assertIntegrationScopeFresh(job);
              const live=await this.inspectRepository(job.repositoryId,{forceFresh:true,worktreeIds:[job.details.plan.mainWorktreeId,item.worktreeId]});
              const target=live.worktrees.find(tree=>tree.worktreeId===job.details.plan.mainWorktreeId);
              if(!target || target.availability!=="available") throw new WorktreeIntegrationJobError("WORKTREE_NOT_FOUND","Integration target is unavailable.",404);
              if (job.details.plan.projectGitBinding && (target.path !== job.details.plan.mainPath
                || target.branchName !== (job.details.plan.targetBranchName ?? job.details.plan.projectGitBinding.branchName))) throw gitTargetError();
              await this.#assertPlanBinding(job.details.plan, { sourceId: item.worktreeId });
              const recovered = job.details.interruptedMerge;
              const recoveringStep = recovered?.worktreeId === item.worktreeId && recovered.sourceHead === sourceHead;
              if (recovered?.worktreeId === item.worktreeId && !recoveringStep && !item.resolutionHead) {
                throw new WorktreeIntegrationJobError("WORKTREE_STATE_CHANGED", "Source changed after the interrupted merge was reviewed.", 409);
              }
              expectedMainHead = recoveringStep ? recovered.expectedMainHead : target.headOid;
              const applyingResolution = sourceHead !== originalSourceHead;
              if (applyingResolution) expectedMainHead = item.includesRemaining ? item.conflictTargetHead : expectedResolutionMainHead;
              result = await this.mergeSource({
                mainPath: job.details.plan.executionPath ?? job.details.plan.mainPath,
                sourceHead,
                collisionDecision:job.details.collisionDecision,
                sourcePath:item.path,
                mergeStrategy:job.details.plan.mergeStrategy,
                expectedMainHead,
                strictExpectedMain: recoveringStep || applyingResolution,
                verifyRecoveredContainment: recoveringStep && recovered.evidence === "merge_commit",
                verifyRecoveredIndex: recoveringStep && recovered.evidence === "merge_index",
                allowRecordedMergeRecovery,
                jobId
              });
              break;
            } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
              if (error.code === "MERGE_CONFLICT") throw error;
              if (error.code === "GIT_ARTIFACT_POLICY_REJECTED") {
                await this.#pauseForCommitPolicy(job, item, error, {
                  resumeStage: "merge_source",
                  decisionPath: item.resolutionHead && resolution?.workspace?.path ? resolution.workspace.path : item.path
                });
                return;
              }
              if (["INTEGRATION_POSTCONDITION_DIRTY", "UNTRACKED_MERGE_DECISION_REQUIRED"].includes(error.code)) throw error;
              if (!isRecoverableConflictFallbackError(error) || attempt + 1 >= this.maxConflictFallbackAttempts) {
                throw conflictFallbackFailure(error, "merge_source", attempt + 1);
              }
              const inspection = await this.inspectRepository(job.repositoryId, { worktreeIds: [job.details.plan.mainWorktreeId, item.worktreeId] });
              const main = inspection.worktrees.find((candidate) =>
                candidate.worktreeId === (job.details.plan.targetWorktreeId ?? job.details.plan.mainWorktreeId)
              );
              if (main?.availability === "available" && !main.operationState) {
                expectedMainHead = main.headOid;
              }
              job = (await this.#update(job, {
                auditEvent: "integration_stage_retry",
                auditData: {
                  failureStage: "merge_source",
                  retryCount: attempt + 1,
                  code: error.code ?? "MERGE_FAILED",
                  branchName: item.branchName,
                  worktreePath: item.path
                }
              }));
            }
          }
          expectedMainHead = result.mainHead;
          job = (await this.#item(job, item.worktreeId, {
            mergeStatus: result.alreadyMerged ? "already_integrated" : (result.recovered ? "recovered" : "completed"),
            mergeMainHead: result.mainHead,

            conflictFiles: [],
            error: null
          }, "merging", "merge_completed", { forRemaining: item.includesRemaining }));
          if (item.includesRemaining) break;
        } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
          job = (await this.#item(job, item.worktreeId, {
            mergeStatus: error.code === "MERGE_CONFLICT" ? "conflict" : "failed",
            ...(error.code === "MERGE_CONFLICT" ? {conflictTargetHead:expectedMainHead} : {}),
            conflictFiles: error.conflictFiles ?? [],
            error: error.message
          }, "paused", "merge_paused"));
          const latest = (await this.#requireJob(jobId));
          if (latest.status === "cancellation_requested") {
            await this.#finishCancellation(latest, {
              replan: latest.details.replanAfterCancel === true,
              conflictPreserved: error.code === "MERGE_CONFLICT"
            });
            return;
          }
          const paused = (await this.#pause(job, error));
          if (error.code === "MERGE_CONFLICT" && (paused.details.conflictAutomation?.status === "running"
            || (fixedSources && paused.details.graphExecution?.phase === "steps" && !paused.details.conflictAutomation))) {
            (await this.#scheduleAutomaticConflictResolution(paused.id));
          }
          return;
        }
        items = job.details.plan.items;
        if (await this.#stopIfRequested(jobId)) return;
      }
      if (job.details.plan.operationType === "converge") {
        if (typeof this.fastForwardSource !== "function") {
          throw new WorktreeIntegrationJobError("CONVERGENCE_UNSUPPORTED", "This backend cannot converge Worktrees yet.", 501);
        }
        const resultHead = expectedMainHead;
        items = job.details.plan.items;
        for (let item of items) {
          if (item.convergenceStatus === "completed") continue;
          if (await this.#stopIfRequested(jobId)) return;
          job = (await this.#item(job, item.worktreeId, { convergenceStatus: "running", error: null }, "fast_forwarding", "convergence_started"));
          try {
            await this.#assertPlanBinding(job.details.plan);
            await this.fastForwardSource({
              path: item.path,
              targetHead: resultHead,
              expectedSourceHead: item.commitHead ?? item.sourceHeadBefore,
              jobId
            });
            job = (await this.#item(job, item.worktreeId, {
              convergenceStatus: "completed",
              mergeMainHead: resultHead,
              error: null
            }, "fast_forwarding", "convergence_completed"));
          } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
            job = (await this.#item(job, item.worktreeId, {
              convergenceStatus: "failed",
              error: error.message
            }, "partial_completed", "convergence_partial"));
            (await this.#pause(job, error));
            return;
          }
        }
        if (typeof this.cleanupConvergence === "function" && job.details.convergenceWorkspace) {
          await this.cleanupConvergence({
            repositoryId: job.repositoryId,
            workingDirectory: job.details.plan.mainPath,
            workspace: job.details.convergenceWorkspace,
            expectedHead: resultHead,
            jobId
          });
          job = (await this.#update(job, {
            details: { ...job.details, convergenceWorkspace: null },
            auditEvent: "convergence_workspace_cleaned"
          }));
        }
      }
      if (job.details.graphExecution) {
        const state = job.details.graphExecution;
        const steps = state.steps.map((step, index) => index === state.index ? { ...step, status: "completed", completedAt: new Date().toISOString(), resultHead: expectedMainHead, items: job.details.plan.items } : step);
        const expectedHeads = { ...state.expectedHeads, [job.details.plan.mainWorktreeId]: expectedMainHead };
        job = (await this.#update(job, { status: "queued", phase: "step_queued", currentWorktreeId: null,
          details: { ...job.details, graphExecution: { ...state, index: state.index + 1, steps, expectedHeads, activeStepId: null } },
          auditEvent: "integration_graph_step_completed", auditData: { stepId: steps[state.index].id } }));
        this.#schedule(jobId);
        return;
      }
      await this.#completeJob(job);
    } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
      const job = (await this.store.getWorktreeIntegrationJob(jobId));
      if (job?.status === "cancellation_requested") {
        await this.#finishCancellation(job, { replan: job.details.replanAfterCancel === true });
      } else if (job) {
        (await this.#pause(job, error));
      }
    } finally {
      await this.#releaseExecution(admitted);
      await this.reconcileDispatchSafety(jobId);
      await this.store.retireWorktreeIntegrationJob?.(jobId);
    }
  }

  // Inspect only on a lifecycle transition, never in the message-queue hot
  // path. Unknown/failed inspection remains closed. Git conflicts are scoped
  // to the actual target, not every source reserved by the integration plan.
  // Waiting for acceptance is also a pause: other safe Sessions must remain
  // usable, with the baseline checked again before integration resumes.
  async reconcileDispatchSafety(jobId) {
    if (this.dispatchSafetyChecks.has(jobId)) return this.dispatchSafetyChecks.get(jobId);
    const check = this.#inspectDispatchSafety(jobId);
    this.dispatchSafetyChecks.set(jobId, check);
    try {
      const result = await check;
      if (result === "stale") setImmediate(() => this.reconcileDispatchSafety(jobId).catch(() => {}));
    }
    finally { this.dispatchSafetyChecks.delete(jobId); }
  }

  async #inspectDispatchSafety(jobId, { completingOnly = false } = {}) {
    const job = (await this.store.getWorktreeIntegrationJob(jobId));
    if (!job || !["paused", "canceled"].includes(job.status) || this.activeJobs.has(jobId)
      || job.details.commitPolicyBlocker) return;
    const plan = job.details.plan;
    const ids = new Set([plan.mainWorktreeId, plan.targetWorktreeId,
      ...(plan.reservedWorktreeIds ?? []), ...plan.items.map(item => item.worktreeId)].filter(Boolean));
    const inspect = () => this.inspectRepository(job.repositoryId, {
      forceFresh: true, worktreeIds: [...ids], reason: "integration_dispatch_safety"
    });
    let inspection;
    try {
      // Delegation aborts the target merge under this same lock. Keep the
      // porcelain read and the later MERGE_HEAD/index checks on one side of it.
      inspection = unresolvedMergeTarget(job)
        ? await withWorktreeOperationLock(plan.executionPath ?? plan.mainPath, inspect)
        : await inspect();
    } catch { return; }
    const item = plan.items.find(candidate => candidate.worktreeId === job.details.currentWorktreeId);
    const target = inspection.worktrees.find(tree => tree.worktreeId === (plan.targetWorktreeId ?? plan.mainWorktreeId));
    const integrated = canReconcileMerge(job) ? await this.#integratedSources(job, target) : [];
    const latest = (await this.store.getWorktreeIntegrationJob(jobId));
    if (!latest) return;
    if (latest.status !== job.status || latest.updatedAt !== job.updatedAt
      || latest.details.dispatchRevision !== job.details.dispatchRevision || this.activeJobs.has(jobId)) return "stale";
    const graph = job.details.graphExecution;
    const allIntegrated = integrated.length > 0 && integrated.length === plan.items.filter(entry =>
      !entry.isMain && !["not_needed", "completed", "already_integrated", "recovered"].includes(entry.mergeStatus)).length;
    if (completingOnly && (!allIntegrated || (graph && graph.index !== graph.steps.length - 1))) return;
    if (allIntegrated || (integrated.includes(item) && job.details.conflictResolution?.status !== "running")) {
      await this.#recordIntegrated(latest, target, integrated, { status: "queued", phase: "external_merge_verified" });
      this.#schedule(jobId);
      return "completing";
    }
    const safeWorktrees = [], blockedWorktreeIds = [];
    for (const id of ids) {
      const tree = inspection.worktrees.find(item => item.worktreeId === id);
      // The plan records history, not the current Git operation. An external
      // resolution may have finished the merge since the Job was paused.
      if (!isDispatchSafe(tree)) {
        blockedWorktreeIds.push(id);
      } else {
        safeWorktrees.push({ worktreeId: id, path: tree.path, branchName: tree.branchName,
          headOid: tree.headOid, statusSummary: tree.statusSummary ?? "" });
      }
    }
    // Retain the original baseline across repeated reconciliation/restarts.
    // Otherwise a later safety probe could silently bless Session edits.
    const prior = new Map((job.details.dispatchSafety?.safeWorktrees ?? []).map(tree => [tree.worktreeId, tree]));
    const dispatchSafety = { verifiedRevision: job.details.dispatchRevision ?? 0,
      safeWorktrees: safeWorktrees.map(tree => prior.get(tree.worktreeId) ?? tree), blockedWorktreeIds };
    if (JSON.stringify(dispatchSafety) === JSON.stringify(job.details.dispatchSafety)) return;
    await this.#update(latest, { details: { ...latest.details, dispatchSafety }, auditEvent: "dispatch_safety_verified" });
  }

  async #integratedSources(job, target) {
    const { plan } = job.details;
    if (!this.missingMergeHeads || !isDispatchSafe(target) || target.path !== plan.mainPath
        || target.branchName !== (plan.targetBranchName ?? plan.items.find(entry => entry.isMain)?.branchName)
        || (plan.operationType ?? "merge") !== "merge" || plan.mergeStrategy === "ff-only") return [];
    const sources = plan.items.filter(item => !item.isMain && ["pending", "conflict", "failed"].includes(item.mergeStatus)
      && ["not_needed", "completed", "recovered"].includes(item.commitStatus));
    const heads = sources.map(source => source.commitHead ?? source.sourceHeadBefore);
    if (!heads.length || !heads.every(Boolean)) return [];
    const missing = new Set(await this.missingMergeHeads(target, [...new Set(heads)]));
    return sources.filter((_, index) => !missing.has(heads[index]));
  }

  async #recordIntegrated(job, target, integrated, transition = {}) {
    const ids = new Set(integrated.map(source => source.worktreeId));
    const { plan, currentWorktreeId } = job.details;
    const items = plan.items.map(entry => ids.has(entry.worktreeId)
      ? { ...entry, mergeStatus: "already_integrated", mergeMainHead: target.headOid,
          conflictFiles: [], error: null } : entry);
    const details = ids.has(currentWorktreeId) ? withoutConflictResolution(job.details) : job.details;
    return this.#update(job, { ...transition, error: null,
      details: { ...details, plan: { ...plan, items }, progress: progressFor(items), failureDiagnostic: null },
      auditEvent: "external_merge_verified", auditData: { worktreeIds: [...ids], targetHead: target.headOid } });
  }

  async #assertReleasedWorktreesUnchanged(job) {
    if(!job.details.dispatchSafety && !job.details.resumeRequiresReplan) return;
    // A released target may advance, but its identity must still match.
    const {plan,dispatchSafety}=job.details;
    const targetId=plan.targetWorktreeId ?? plan.mainWorktreeId;
    const baseline=dispatchSafety?.safeWorktrees?.find(tree=>tree.worktreeId===targetId);
    if (baseline && plan.operationType!=="sync" && !dispatchSafety.blockedWorktreeIds?.includes(targetId)) {
      const inspection=await this.inspectRepository(job.repositoryId,{forceFresh:true,worktreeIds:[targetId],
        reason:"integration_resume_target"});
      const current=inspection.worktrees.find(tree=>tree.worktreeId===targetId);
      const expectedHead = baseline.headOid;
      const merge = (plan.operationType ?? "merge") === "merge" && plan.mergeStrategy !== "ff-only";
      // Ordinary merges bind the repository and branch. Writes re-read HEAD under the Git lock.
      if (!isDispatchSafe(current) || current.path !== baseline.path || current.branchName !== baseline.branchName
          || (!merge && (current.headOid !== expectedHead || (current.statusSummary ?? "") !== baseline.statusSummary))) {
        throw new WorktreeIntegrationJobError("INTEGRATION_BASELINE_CHANGED","暂停期间目标工作树已变化，请重新核对合并计划。",409,
          { expectedHead, actualHead: current?.headOid });
      }
    }
    (await this.#update(job,{details:{...job.details,dispatchSafety:null,resumeRequiresReplan:false}}));
  }

  async #stopIfRequested(jobId) {
    const latest = (await this.#requireJob(jobId));
    if (latest.status !== "cancellation_requested") return false;
    await this.#finishCancellation(latest, { replan: latest.details.replanAfterCancel === true });
    return true;
  }

  async #assertIntegrationScopeFresh(job) {
    await this.#assertPlanBinding(job.details.plan);
    await this.assertRepositoryWritable(job.repositoryId, this.#writeScope(job));
    const graph = job.details.plan.orchestration;
    if (!graph) {
      if (job.details.plan.operationType !== "sync") await this.hierarchy.assertIdle(job.details.plan.reservedWorktreeIds ?? job.details.plan.items.map(item => item.worktreeId),
        job.status === "awaiting_confirmation");
      return (await this.hierarchy.assertOperationFresh(job.details.plan, job.id));
    }
    await this.integrationGraph.assertFresh(graph);
    // Once admitted, queued messages are waiting behind this job. Only
    // dispatched work can block execution; counting queued rows creates a cycle.
    const { plan, graphExecution } = job.details;
    const ids = graphExecution?.activeStepId ? [...this.#writeScope(job)] : plan.reservedWorktreeIds;
    await this.hierarchy.assertIdle(ids, job.status === "awaiting_confirmation");
  }

  async #prepareGraphStep(job) {
    let state = job.details.graphExecution;
    if (!state || state.phase === "committing" || state.activeStepId) return job;
    const graph = job.details.plan.orchestration;
    while (state.index < state.steps.length) {
      if (await this.#stopIfRequested(job.id)) return null;
      await this.integrationGraph.assertFresh(graph);
      const step = state.steps[state.index];
      if (step.kind === "acceptance") {
        // Legacy graph checkpoint: bypass its old Git gate without recording a
        // fabricated acceptance result or replaying completed Git steps.
        state={...state,index:state.index+1,steps:state.steps.map((entry,index)=>index===state.index
          ? {...entry,status:"skipped",reason:"ACCEPTANCE_SEPARATE_FROM_GIT"}:entry)};
        job=(await this.#update(job,{details:{...job.details,graphExecution:state},auditEvent:"legacy_acceptance_gate_skipped"}));
        continue;
      }
      const ids = [step.targetWorktreeId, ...step.sourceWorktreeIds];
      const inspection = await this.inspectRepository(job.repositoryId, { forceFresh: true, worktreeIds: ids, reason: "integration_graph_step" });
      if (await this.#stopIfRequested(job.id)) return null;
      const byId = new Map(inspection.worktrees.map(tree => [tree.worktreeId, tree]));
      // Compare only the reviewed dependency closure. HEAD changes created by
      // completed steps are recorded, not mistaken for external mutations.
      const reviewedById = new Map(state.reviewedItems.map(item => [item.worktreeId, item]));
      // Older acceptance jobs have no commit barrier and must refresh their sources.
      const fixedSources = state.phase === "steps" && step.kind === "merge";
      for (const id of ids) {
        const reviewed = reviewedById.get(id);
        const tree = byId.get(id);
        if (!reviewed || !tree || (fixedSources && !state.expectedHeads?.[id]) || tree.path !== reviewed.path || tree.branchName !== reviewed.branchName || tree.availability !== "available"
          || ((id === step.targetWorktreeId || !fixedSources) && tree.operationState)) {
          throw new WorktreeIntegrationJobError("INTEGRATION_GRAPH_STATE_CHANGED", `The reviewed Worktree ${reviewed?.branchName ?? id} changed outside this plan. Completed steps were preserved; review a new plan.`, 409);
        }
      }
      const target = byId.get(step.targetWorktreeId);
      const items = ids.map((id, index) => {
        const original = reviewedById.get(id);
        const tree = byId.get(id);
        return { ...original, ordinal: index, isMain: index === 0, actualIsMain: tree.isMain,
          sourceHeadBefore: index === 0 || !fixedSources ? tree.headOid : state.expectedHeads[id],
          commitHead: null, commitStatus: "not_needed", commitMessage: null,
          statusSummary: tree.statusSummary ?? "", dirty: tree.dirty === true, changedFiles: tree.changedFiles ?? [], commitProtection: null,
          mergeStatus: index === 0 ? "not_needed" : "pending", mergeMainHead: null, resolutionHead: null, conflictFiles: [], error: null };
      });
      const group = graph.groups.find(value => value.rootWorkerSessionId === step.rootWorkerSessionId);
      const plan = { ...job.details.plan, operationType: "merge", taskScope: group ? { ...group.scope,
        action: step.kind === "merge_children" ? "merge_children" : step.kind === "promote_parent" ? "promote_parent" : "sync_main" } : null,
        sourceWorktreeIds: step.sourceWorktreeIds, targetWorktreeId: target.worktreeId, targetBranchName: target.branchName,
        mainWorktreeId: target.worktreeId, mainPath: target.path, mainHeadBefore: target.headOid, items,
        writeWorktreeIds: [target.worktreeId],
        mergeStrategy:"merge", mergeOrder: step.sourceWorktreeIds,
        validationSnapshot: planValidationSnapshot({ worktrees: ids.map(id => byId.get(id)) }), blockingRisks: [] };
      state = { ...state, activeStepId: step.id, steps: state.steps.map((entry, index) => index === state.index ? { ...entry, status: "running", startedAt: new Date().toISOString() } : entry) };
      return (await this.#update(job, { phase: "step_running", currentWorktreeId: null,
        details: { ...job.details, plan, graphExecution: state, executionValidationCompleted: true,
          conflictResolution: null, commitPolicyBlocker: null },
        auditEvent: "integration_graph_step_started", auditData: { stepId: step.id, kind: step.kind } }));
    }
    await this.#completeJob(job);
    return null;
  }

  async #completeJob(job) {
    let completionEvidence;
    const plan = job.details.plan;
    await this.#assertPlanBinding(plan);
    const graph = job.details.graphExecution;
    const goalId = plan.orchestration?.mainWorktreeId ?? plan.mainWorktreeId;
    const reviewed = graph?.reviewedItems ?? plan.items;
    const target = reviewed.find(item => item.worktreeId === goalId);
    const sources = graph ? graph.steps.flatMap(step => (step.items ?? []).filter(item => !item.isMain))
      : reviewed.filter(item => item.worktreeId !== goalId);
    const verifyMergeGoal = Boolean(plan.orchestration) || (plan.projectGitBinding?.worktreeId === goalId
      && (!plan.operationType || plan.operationType === "merge")) || ((!plan.operationType || plan.operationType === "merge")
      && ((target?.actualIsMain ?? target?.isMain) || job.details.conflictAutomation) && !plan.taskScope);
    if (verifyMergeGoal) {
      if (!target) throw new WorktreeIntegrationJobError("INTEGRATION_FINAL_TARGET_INVALID", "The original target is missing from the reviewed integration plan.", 409);
      if (!this.inspectMainIntegrationCompletion) {
        throw new WorktreeIntegrationJobError("INTEGRATION_COMPLETION_UNAVAILABLE", "Target integration verification is unavailable; this task cannot be marked complete.", 503);
      }
      const steps = graph?.steps ?? [];
      if (steps.some(step => step.status !== "completed" && !(step.kind === "acceptance" && step.status === "skipped"))) {
        throw new WorktreeIntegrationJobError("INTEGRATION_STEPS_PENDING", "Intermediate integration steps remain; the code is not yet confirmed in the target branch.", 409);
      }
      const requiredHeads = [...new Set(sources.flatMap(item => [
        item.commitHead ?? item.sourceHeadBefore, item.resolutionHead
      ]).filter(Boolean))];
      const expectedTargetHead = graph?.expectedHeads?.[goalId]
        ?? [...plan.items].reverse().find(item => item.mergeMainHead)?.mergeMainHead
        ?? target?.commitHead ?? plan.mainHeadBefore;
      const verified = await this.inspectMainIntegrationCompletion({ repositoryId: job.repositoryId,
        targetWorktreeId: goalId, targetPath: target.path, branchName: target.branchName,
        expectedTargetHead, requiredHeads, requireMain: target.actualIsMain ?? target.isMain });
      if (verified?.mainWorktreeId !== goalId || !verified?.mainHead
        || !Array.isArray(verified?.verifiedHeads) || requiredHeads.some(head => !verified.verifiedHeads.includes(head))) {
        throw new WorktreeIntegrationJobError("INTEGRATION_COMPLETION_INVALID", "The target verification result does not match this integration's target and source commits.", 409);
      }
      completionEvidence = { schemaVersion: 1, verifiedAt: new Date().toISOString(),
        repositoryId: job.repositoryId, mainWorktreeId: goalId, mainHead: verified.mainHead,
        branchName: target.branchName, verifiedHeads: verified.verifiedHeads };
    }
    const latest = (await this.#requireJob(job.id));
    if (latest.status === "cancellation_requested") return (await this.#finishCancellation(latest));
    if (!["running", "queued"].includes(latest.status)) {
      throw new WorktreeIntegrationJobError("JOB_STATE_CHANGED", "The task state changed during completion verification. Refresh before continuing.", 409);
    }
    const completedAt = new Date().toISOString();
    const details = { ...latest.details, failureDiagnostic: null, ...(completionEvidence ? { completionEvidence } : {}) };
    if (details.conflictAutomation) {
      const merged = new Set(completedMergeWorktreeIds(sources));
      const scope = details.conflictAutomation.scopeWorktreeIds ?? [...merged];
      details.conflictAutomation = { ...details.conflictAutomation, status: "completed", completedAt,
        completedWorktreeIds: scope.filter(id => merged.has(id)),
        currentWorktreeId: null, blockedWorktreeId: null, conflictFiles: [], failureCode: null, failureReason: null };
    }
    const completed = await this.#update(latest, { status: "completed", phase: "completed", completedAt,
      error: null, currentWorktreeId: null, details, auditEvent: "execution_completed" });
    return this.#cleanupConflictSession(completed);
  }

  async #cleanupConflictSession(job, attempt=0) {
    const owner = job.details.conflictAutomation;
    if (owner?.cleanup?.state === "completed" || job.status !== "completed" || !owner?.workerSessionId ||
        !owner.sessionId) return job;
    const pending = this.conflictCleanupRuns.get(job.id);
    if (pending) {
      pending.changed=true;
      return pending.promise;
    }
    const transient=result=>["CONFLICT_CLEANUP_BUSY","TASK_BACKGROUND_WORK_RUNNING","SESSION_BUSY"]
      .includes(result.details.conflictAutomation?.cleanup?.code);
    const run={changed:false};
    this.conflictCleanupRuns.set(job.id,run);
    clearTimeout(this.conflictCleanupTimers.get(job.id));
    this.conflictCleanupTimers.delete(job.id);
    run.promise=(async()=>{
      let result=await this.#recordConflictCleanup(job);
      // An idle event can arrive during the last busy check. Consume it once.
      if (run.changed && transient(result)) {
        const current=await this.store.getWorktreeIntegrationJob(job.id);
        if (current?.status==="completed" && current.details.conflictAutomation?.sessionId===owner.sessionId &&
            current.details.conflictAutomation.cleanup?.state!=="completed")
          result=await this.#recordConflictCleanup(current);
      }
      const delay=[500,2000][attempt];
      if (delay && transient(result)) {
        const timer=setTimeout(async()=>{
          this.conflictCleanupTimers.delete(job.id);
          try {
            const current=await this.store.getWorktreeIntegrationJob(job.id);
            if (current?.status==="completed" && current.details.conflictAutomation?.sessionId===owner.sessionId &&
                transient(current)) await this.#cleanupConflictSession(current,attempt+1);
          } catch (error) { console.warn("[conflict-cleanup-retry]",job.id,error.code); }
        },delay);
        timer.unref?.();
        this.conflictCleanupTimers.set(job.id,timer);
      }
      return result;
    })();
    try { return await run.promise; } finally { this.conflictCleanupRuns.delete(job.id); }
  }

  async #recordConflictCleanup(job) {
    // This is a terminal side effect. A cleanup failure must never pause or replay the merge.
    try {
      if (typeof this.reclaimConflictWorkerSession !== "function") {
        throw new WorktreeIntegrationJobError("CONFLICT_CLEANUP_UNAVAILABLE", "主机未接入冲突处理会话的自动回收服务。");
      }
      const receipt = await this.reclaimConflictWorkerSession(job);
      if (!receipt?.preserved && !receipt?.operationId)
        throw new WorktreeIntegrationJobError("CONFLICT_CLEANUP_RECEIPT_MISSING","未收到原删除作业的回执，已保留现场。");
      const updated = await this.store.recordConflictSessionCleanup?.(job.id, {
        state:"completed", operationId:receipt?.operationId ?? null, ...(receipt?.preserved && {preserved:true})
      });
      if (updated) {
        this.#trackConflict(updated, job);
        this.onEvent("WorktreeIntegrationJobChanged",{job:presentJob(updated)});
        if (!this.activeJobs.has(job.id)) await this.store.retireWorktreeIntegrationJob?.(job.id);
        return updated;
      }
    } catch (error) {
      console.warn("[conflict-session-cleanup]",job.id,error.code,redactInlineSecrets(error.message));
      try {
        const updated = await this.store.recordConflictSessionCleanup?.(job.id,{state:"blocked",
          reason:redactInlineSecrets(error.message),code:error.code ?? "CONFLICT_CLEANUP_FAILED"});
        if (updated) {
          this.onEvent("WorktreeIntegrationJobChanged",{job:presentJob(updated)});
          return updated;
        }
      } catch (storeError) {
        console.warn("[conflict-cleanup-receipt]",job.id,storeError.code ?? storeError.message);
      }
    }
    return job;
  }

  async #runSync(jobId) {
    if (typeof this.rebaseSource !== "function") {
      throw new WorktreeIntegrationJobError("SYNC_UNSUPPORTED", "This backend cannot synchronize Worktrees yet.", 501);
    }
    const initial = (await this.#requireJob(jobId));
    const recoveryIndex = (initial.details.audit ?? []).findLastIndex(entry => entry.event === "backend_recovered");
    const retryIndex = (initial.details.audit ?? []).findLastIndex(entry => entry.event === "retry_requested");
    const allowResume = recoveryIndex <= retryIndex;
    const targetHead = initial.details.plan.mainHeadBefore;
    const pending = initial.details.plan.items.filter(item => !item.isMain
      && !["completed", "already_integrated", "recovered"].includes(item.mergeStatus));
    const failures = [];
    const uncertain = [];
    let cursor = 0;
    const startedAt = performance.now();
    const worker = async () => {
      while (cursor < pending.length) {
        const recorded = pending[cursor++];
        let latest = await this.#requireJob(jobId);
        if (latest.status === "cancellation_requested") return;
        const itemStartedAt = performance.now();
        try {
          if (latest.details.automaticFollow) {
            // Automatic follow currently owns exactly one source. Retain its
            // persisted grant and comprehensive safety checks.
            await this.#assertAutomaticFollowSafe(latest);
          }
          const current = this.inspectSyncWorktree
            ? await this.inspectSyncWorktree({ repositoryId: latest.repositoryId, item: recorded, targetHead, allowResume, jobId, syncStrategy:latest.details.plan.syncStrategy })
            : (await this.inspectRepository(latest.repositoryId, { worktreeIds: [latest.details.plan.mainWorktreeId, recorded.worktreeId] })).worktrees.find(item => item.worktreeId === recorded.worktreeId);
          if (!current || current.path !== recorded.path || current.branchName !== recorded.branchName
            || current.isDetached && current.operationState !== "rebase"
            || current.availability !== "available") {
            throw new WorktreeIntegrationJobError("WORKTREE_RECHECK_UNSAFE", "The source Worktree identity changed before synchronization.", 409);
          }
          if(!current.operationState) recorded.sourceHeadBefore=current.headOid;
          await withWorktreeOperationLock(recorded.path, async () => {
            latest = await this.#requireJob(jobId);
            if (latest.status === "cancellation_requested") return;
            if (current.isLocked || current.isPrunable || !current.branchName
                || (!current.operationState && current.conflictFiles?.length)) {
              throw new WorktreeIntegrationJobError("WORKTREE_RECHECK_UNSAFE", "The source Worktree cannot be synchronized in its current Git state.", 409);
            }
            if (await this.store.hasRunningWorktreeSession(recorded.worktreeId)) {
              throw new WorktreeIntegrationJobError("ACTIVE_SESSION_IN_PROGRESS", "此 Worktree 的会话正在执行，已暂缓同步。", 409);
            }
            (await this.#item(latest, recorded.worktreeId, {
              mergeStatus: "running", rebaseStarted: true, sourceHeadBefore: recorded.sourceHeadBefore, error: null, startedAt: new Date().toISOString(), completedAt: null
            }, "rebasing", "rebase_started", { auditData: {
              inspectionMs: Math.round(performance.now() - itemStartedAt),
              queueMs: Math.round(itemStartedAt - startedAt)
            } }));
            const rebaseStartedAt = performance.now();
            await this.hierarchy.assertOperationFresh(latest.details.plan,jobId);
            await this.#assertPlanBinding(latest.details.plan);
            const result = await this.rebaseSource({
              path: recorded.path, targetHead,
              expectedSourceHead: recorded.commitHead ?? recorded.sourceHeadBefore,
              allowResolvedRebase: allowResume && recorded.rebaseStarted === true,
              syncStrategy:initial.details.plan.syncStrategy,
              jobId
            });
            (await this.#item((await this.#requireJob(jobId)), recorded.worktreeId, {
              mergeStatus: result.recovered ? "recovered" : result.alreadySynchronized ? "already_integrated" : "completed",
              mergeMainHead: result.headOid, conflictFiles: [], error: null,
              completedAt: new Date().toISOString(), durationMs: Math.round(performance.now() - itemStartedAt)
            }, "rebasing", "rebase_completed", { auditData: { rebaseMs: Math.round(performance.now() - rebaseStartedAt) } }));
          });
        } catch (error) {
          if (isWorkspaceOutcomeUnknown(error)) {
            error.worktreeId = recorded.worktreeId;
            await this.#item(latest,recorded.worktreeId,{mergeStatus:"outcome_unknown",error:redactInlineSecrets(error.message)},
              "rebasing","rebase_outcome_unknown",{auditData:{code:error.code,effectId:error.effectId ?? null,commandStarted:error.commandStarted ?? null}});
            uncertain.push(error);
            continue;
          }
          failures.push({ worktreeId: recorded.worktreeId, error });
          (await this.#item((await this.#requireJob(jobId)), recorded.worktreeId, {
            mergeStatus: error.code === "REBASE_CONFLICT" ? "conflict" : "failed",
            conflictFiles: error.conflictFiles ?? [], error: error.message,
            completedAt: new Date().toISOString(), durationMs: Math.round(performance.now() - itemStartedAt)
          }, "rebasing", "rebase_paused"));
        }
      }
    };
    // Drain every started worker before cancellation or a terminal Job write.
    const settled = await Promise.allSettled(Array.from({ length: Math.min(this.syncConcurrency, pending.length) }, worker));
    const unexpectedFailure = settled.find(result => result.status === "rejected");
    if (uncertain.length) throw uncertain[0];
    if (unexpectedFailure) throw unexpectedFailure.reason;
    let latest = (await this.#requireJob(jobId));
    latest = (await this.#update(latest, {
      auditEvent: "sync_batch_settled",
      auditData: { concurrency: this.syncConcurrency, durationMs: Math.round(performance.now() - startedAt), failedCount: failures.length }
    }));
    if (await this.#stopIfRequested(jobId)) return false;
    if (failures.length) {
      const first = failures[0];
      latest = (await this.#update(latest, { currentWorktreeId: first.worktreeId }));
      const blocked = latest.details.plan.items.filter(item => ["failed", "conflict"].includes(item.mergeStatus));
      const summary = blocked.map(item => `${item.branchName ?? item.path}（${item.error}）`).join("、");
      await this.#pause(latest, { ...first.error, message: `本轮有 ${blocked.length} 个 Worktree 待处理：${summary}` });
      return false;
    }
    return true;
  }

  async #assertCommitProtectionBinding(job, item) {
    const decision = job.details.commitProtectionDecisions?.[item.worktreeId];
    if (!decision?.protectedPathsDigest) return;
    const current = await this.inspectCommitProtection(item.path);
    if (protectedPathsDigest(current) === decision.protectedPathsDigest
      && decision.candidateFingerprint === job.planFingerprint) return;
    throw new WorktreeIntegrationJobError(
      "PLAN_STALE",
      `Protected files changed in ${item.branchName ?? item.path} after confirmation. Generate and review a fresh candidate.`,
      409
    );
  }

  async #assertAutomaticFollowSafe(job) {
    if (!job.details.automaticFollow) return;
    if (!await this.authorizeAutomaticFollow(job)) {
      throw new WorktreeIntegrationJobError("AUTO_FOLLOW_NOT_AUTHORIZED", "Automatic follow is disabled or its binding changed.", 409);
    }
    const inspection = await this.inspectRepository(job.repositoryId, {
      forceFresh: true, worktreeIds: job.details.plan.items.map(item => item.worktreeId)
    });
    for (const recorded of job.details.plan.items) {
      const current = inspection.worktrees.find(item => item.worktreeId === recorded.worktreeId);
      if (!current || current.availability !== "available"
          || current.operationState || current.isDetached || current.conflictFiles?.length
          || current.path !== recorded.path || current.branchName !== recorded.branchName) {
        throw new WorktreeIntegrationJobError("AUTO_FOLLOW_UNSAFE", "Automatic synchronization is waiting for the selected Worktree, active Session or Git operation.", 409);
      }
    }
  }

  async #assertWorktreeIdle(repositoryId, worktreeId) {
    const inspection = (await this.#associate(await this.inspectRepository(repositoryId, { worktreeIds: [worktreeId] })));
    const worktree = inspection.worktrees.find((candidate) => candidate.worktreeId === worktreeId);
    (await this.hierarchy.assertIdle([worktreeId], false));
    const activeSessions = (worktree?.associations ?? []).filter((association) => !deliveryOwnsWorktree(worktreeId) && association.active === true);
    if (activeSessions.length === 0) return;
    throw new WorktreeIntegrationJobError(
      "ACTIVE_SESSION_IN_PROGRESS",
      `Stop the active Session before integrating ${worktree.branchName ?? worktree.path}.`,
      409
    );
  }

  async #refreshWorktreeItem(job, worktreeId, { commitPendingSourceChanges = false } = {}) {
    const inspection = (await this.#associate(await this.inspectRepository(job.repositoryId, { worktreeIds: [worktreeId] })));
    const current = inspection.worktrees.find((candidate) => candidate.worktreeId === worktreeId);
    const recorded = job.details.plan.items.find((candidate) => candidate.worktreeId === worktreeId);
    if (!current || current.availability !== "available" || current.path !== recorded?.path
      || current.branchName !== recorded?.branchName || current.operationState
      || (current.conflictFiles ?? []).length > 0) {
      const error = new WorktreeIntegrationJobError(
        "WORKTREE_RECHECK_UNSAFE",
        `Could not safely refresh ${recorded?.branchName ?? worktreeId}; its identity or Git operation changed. All existing data was preserved.`,
        409
      );
      error.recoverable = false;
      throw error;
    }
    if (job.details.interruptedMerge?.worktreeId === worktreeId
        && (current.dirty || current.headOid !== (recorded.commitHead ?? recorded.sourceHeadBefore))) {
      throw new WorktreeIntegrationJobError("WORKTREE_STATE_CHANGED", "The source changed after this interrupted merge was reviewed.", 409);
    }
    if (commitPendingSourceChanges && current.dirty === true) {
      await this.#assertPlanBinding(job.details.plan, { sourceId: worktreeId });
      const prepared=await this.commitChanges({path:current.path,expectedHead:current.headOid,
        expectedStatusSummary:current.statusSummary,commitMessage:recorded.commitMessage ?? "Corptie integration snapshot",jobId:job.id});
      job=(await this.#item(job,worktreeId,{commitHead:prepared.headOid,commitStatus:"completed",error:null},"preparing_source","source_prepared"));
      return {job,item:job.details.plan.items.find(item=>item.worktreeId===worktreeId)};
    }
    const nextStatusSummary = current.statusSummary ?? "";
    if (current.headOid === recorded.sourceHeadBefore
      && nextStatusSummary === recorded.statusSummary
      && (current.dirty === true) === (recorded.dirty === true)) {
      return { job, item: recorded };
    }
    const items = job.details.plan.items.map((item) => item.worktreeId === worktreeId ? {
      ...item,
      sourceHeadBefore: current.headOid,
      commitHead: current.headOid===item.sourceHeadBefore ? item.commitHead : null,
      statusSummary: nextStatusSummary,
      changedFiles: current.changedFiles ?? [],
      dirty: current.dirty === true
    } : item);
    const updated = (await this.#update(job, {
      details: { ...job.details, plan: { ...job.details.plan, items } },
      auditEvent: "worktree_state_refreshed",
      auditData: { worktreeId, branchName: current.branchName, worktreePath: current.path }
    }));
    return {
      job: updated,
      item: updated.details.plan.items.find((candidate) => candidate.worktreeId === worktreeId)
    };
  }

  async #pause(job, error) {
    if (error.code === "PROJECT_GIT_BINDING_CHANGED") {
      return this.#update(job, { status: "canceled", phase: "canceled", error: error.message,
        completedAt: new Date().toISOString(), auditEvent: "project_binding_changed", auditData: { code: error.code } });
    }
    error = { ...error, cause: error?.cause, message: redactInlineSecrets(String(error?.message ?? "Integration failed.")) };
    const graphState = job.details.graphExecution;

    const currentItem = job.details.plan.items.find((item) => item.worktreeId === job.details.currentWorktreeId);
    const automation = job.details.conflictAutomation;
    const shouldBlockAutomation = automation?.status === "running" && error.code !== "MERGE_CONFLICT";
    const sessionBusy = ["TASK_HIERARCHY_BUSY", "ACTIVE_SESSION_IN_PROGRESS"].includes(error.code);
    let phase = error.code === "MERGE_CONFLICT" ? "conflict" : "failed";
    if (sessionBusy) phase = "awaiting_session_idle";
    if (error.code === "REPOSITORY_BUSY" && error.waitingForDirectCommit && job.idempotencyKey?.startsWith("child-delivery:")) {
      phase = "awaiting_repository_commit";
    }
    const updated = (await this.#update(job, {
      status: "paused",
      phase,
      error: error.message,
      details: {
        ...job.details,
        failureDiagnostic: integrationFailureDiagnostic(job, error),
        waitingForSession: sessionBusy ? { code: error.code, ...error.busyContext } : null,
        ...(error.code === "INTEGRATION_STAGED_TREE_REJECTED" ? {
          stagedTreeBlocker: {
            worktreeId: currentItem?.worktreeId ?? job.details.currentWorktreeId ?? null,
            branchName: currentItem?.branchName ?? null,
            violations: structuredStagedTreeViolations(error.violations)
          }
        } : {}),
        ...(error.code === "INTEGRATION_POSTCONDITION_DIRTY" ? {
          integrationPostconditionBlocker: {
            worktreeId: currentItem?.worktreeId ?? job.details.currentWorktreeId ?? null,
            branchName: currentItem?.branchName ?? null,
            changedFiles: Array.isArray(error.changedFiles) ? [...error.changedFiles] : [],
            statusSummary: error.statusSummary ?? ""
          }
        } : {}),
        ...(automation ? {
          conflictAutomation: shouldBlockAutomation
            ? blockedConflictAutomation(job, currentItem, error)
            : {
                ...automation,
                currentWorktreeId: currentItem?.worktreeId ?? null,
                completedWorktreeIds: completedMergeWorktreeIds(job.details.plan.items),
                conflictFiles: [...(currentItem?.conflictFiles ?? [])]
              }
        } : {})
      },
      auditEvent: "execution_paused",
      auditData: { code: error.code ?? "INTEGRATION_FAILED" }
    }));
    this.onEvent("WorktreeIntegrationJobPaused", { job: presentJob(updated) });
    return updated;
  }

  async #pauseForCommitPolicy(job, item, error, {
    resumeStage = "worktree_commit",
    decisionPath = item.path
  } = {}) {
    const paths = [...new Set((error.violations ?? [])
      .filter((entry) => entry?.code === "GIT_MARKDOWN_PROMOTION_REQUIRED" && typeof entry.path === "string")
      .map((entry) => entry.path))].sort();
    if (!paths.length) {
      (await this.#pause(job, new WorktreeIntegrationJobError("INTEGRATION_STAGED_TREE_REJECTED", error.message, 409,
        { violations: error.violations ?? [] })));
      return;
    }
    const inspected = await this.inspectCommitPolicyFiles({ path: decisionPath, relativePaths: paths });
    const files = inspected.map((file) => ({
      ...file,
      code: "GIT_MARKDOWN_PROMOTION_REQUIRED",
      supportedActions: ["ignore", "delete", "artifact", "track"]
    }));
    const version = Number(job.details.commitPolicyBlocker?.version ?? 0) + 1;
    const blocker = {
      id: `commit_policy:${fingerprintValue({ jobId: job.id, worktreeId: item.worktreeId, files })}`,
      version,
      worktreeId: item.worktreeId,
      branchName: item.branchName,
      resumeStage,
      decisionPath,
      checkedAt: new Date().toISOString(),
      files
    };
    const blockedPatch = resumeStage === "merge_source"
      ? { mergeStatus: "blocked", error: "New Markdown files require a decision." }
      : { commitStatus: "blocked", error: "New Markdown files require a decision." };
    job = (await this.#item(job, item.worktreeId, blockedPatch,
      "awaiting_commit_policy_resolution", "commit_policy_blocked", {
      auditData: { code: error.code, blockerId: blocker.id, paths, resumeStage, decisionPath }
    }));
    const updated = (await this.#update(job, {
      status: "paused",
      phase: "awaiting_commit_policy_resolution",
      error: "New Markdown files require a decision before integration can continue.",
      details: { ...job.details, commitPolicyBlocker: blocker }
    }));
    this.onEvent("WorktreeIntegrationJobPaused", { job: presentJob(updated) });
    return updated;
  }

  async #scheduleAutomaticConflictResolution(jobId) {
    const job = await this.store.getWorktreeIntegrationJob(jobId);
    if (!job) return;
    const plan = job.details.plan;
    if (plan.taskScope && !plan.orchestration) {
      const authorized = job.details.conflictAutomation?.status === "running"
        && await this.#withDeliveryTarget(job, () => Boolean(deliveryMergeTarget.getStore()));
      if (!authorized) return;
    }
    setImmediate(() => this.resolveConflictWithAgent(jobId).catch(() => {
      // #resolveConflictWithAgent persists a concrete blocked state. The UI
      // obtains it through the existing job endpoint without an unhandled task.
    }));
  }

  async #item(job, worktreeId, patch, phase, event, options) {
    // Git may run concurrently across independent sources. Serialize the small
    // read/modify/write of their shared plan so each audit entry sees its predecessor.
    const prior = this.itemUpdates.get(job.id) ?? Promise.resolve();
    const pending = prior.then(() => this.#persistItem(job, worktreeId, patch, phase, event, options));
    this.itemUpdates.set(job.id, pending);
    try {
      return await pending;
    } finally {
      if (this.itemUpdates.get(job.id) === pending) this.itemUpdates.delete(job.id);
    }
  }

  async #persistItem(job, worktreeId, patch, phase, event, { clearConflictResolution = false, forRemaining = false, auditData = {} } = {}) {
    const latest = (await this.store.getWorktreeIntegrationJob(job.id)) ?? job;
    const items = latest.details.plan.items.map(item =>
      item.worktreeId === worktreeId || (forRemaining && !item.isMain && item.mergeStatus === "pending")
        ? { ...item, ...patch } : item);
    const details = clearConflictResolution
      ? withoutConflictResolution(latest.details)
      : latest.details;
    return (await this.#update(latest, {
      phase: latest.status === "cancellation_requested" ? (latest.phase.startsWith("rollback_") ? latest.phase : "stopping") : phase,
      details: { ...details, plan: { ...details.plan, items }, progress: progressFor(items) },
      currentWorktreeId: worktreeId,
      auditEvent: event,
      auditData: { worktreeId, ...auditData }
    }));
  }

  async #update(job, patch) {
    const at = new Date().toISOString();
    const stored = job;
    let details = patch.details ?? stored.details;
    if (typeof patch.error === "string") {
      patch = { ...patch, error: redactInlineSecrets(patch.error) };
      if (patch.status === "paused" && details.failureDiagnostic?.message !== patch.error) {
        details = { ...details, failureDiagnostic: integrationFailureDiagnostic(stored,
          { message: patch.error, code: patch.auditData?.code }) };
      }
    }
    if (patch.status) details = { ...details, dispatchRevision: (stored.details.dispatchRevision ?? 0) + 1 };
    if (Object.prototype.hasOwnProperty.call(patch, "currentWorktreeId")) {
      details = { ...details, currentWorktreeId: patch.currentWorktreeId };
    }
    if (patch.auditEvent) {
      details = {
        ...details,
        audit: [...(details.audit ?? []), normalizeAuditEvent({
          at, event: patch.auditEvent, ...(patch.auditData ?? {})
        })]
      };
    }
    if (["backend_recovered", "replacement_preflight_created", "replacement_preflight_failed", "replacement_preflight_ready", "replan_cleanup_failed", "replan_cleanup_verified"].includes(patch.auditEvent)) {
      details = { ...details, recoveryResult: { schemaVersion: 1, at, action: patch.auditEvent,
        status: patch.status ?? stored.status, phase: patch.phase ?? stored.phase,
        replacementJobId: details.replacementJobId ?? null,
        code: patch.auditData?.code ?? null, message: patch.error ?? null } };
    }
    const updated = (await this.store.transitionWorktreeIntegrationJob(stored, { ...patch, details }));
    this.#trackConflict(updated, stored);
    this.onEvent("WorktreeIntegrationJobChanged", { job: presentJob(updated) });
    const priorNotice = ["conflict_waiting_for_user","conflict_resolution_blocked"].includes(stored.phase) && stored.details.conflictResolution?.decisionNotice;
    const nextNotice = ["conflict_waiting_for_user","conflict_resolution_blocked"].includes(updated.phase) && updated.details.conflictResolution?.decisionNotice;
    if (priorNotice?.id !== nextNotice?.id) {
      if (priorNotice) this.onEvent("ChildTaskAttentionRequired",{notice:{...priorNotice,resolved:true,title:"",body:""}});
      if (nextNotice) this.onEvent("ChildTaskAttentionRequired",{notice:nextNotice});
    }
    const previousTarget = unresolvedMergeTarget(stored);
    if (previousTarget && !unresolvedMergeTarget(updated)) {
      // Cancellation and manual resolution can release the target outside #run.
      const ids=await this.store.listOverlappingQueuedJobIds(updated.repositoryId,job.id,[previousTarget],true);
      for(const id of ids) this.#schedule(id);
    }
    if (["paused", "canceled"].includes(patch.status) && updated.phase !== "superseded") {
      setImmediate(() => this.reconcileDispatchSafety(updated.id).catch(error => {
        console.warn(`[worktree-integration] dispatch safety check failed job=${updated.id}: ${error.message}`);
      }));
    }
    return updated;
  }

  #conflictInspection(job, item, resolution) {
    const plan = job.details.plan;
    return {repositoryId:job.repositoryId, targetWorktreeId:plan.mainWorktreeId,
      mainPath:plan.executionPath ?? plan.mainPath, workspace:resolution.workspace,
      ...(resolution.mergeRemaining && { remainingHeads: pendingMergeSources(plan).map(source => source.commitHead ?? source.sourceHeadBefore) }),
      recoveredConflictBaseline:item.recoveredConflictBaseline, targetBranchName:plan.targetBranchName,
      sourceHead:item.commitHead ?? item.sourceHeadBefore, expectedMainHead:resolution.publishedHead ?? expectedMainHeadBefore(plan,item.worktreeId)};
  }

  async #continueMissingSources(job, item, resolution, { missingHeads, mainHead, needsTargetMerge }) {
    // Allow one reminder even if the first turn did nothing. Subsequent turns must make progress.
    if (resolution.lastMissingCount != null && missingHeads.length >= resolution.lastMissingCount && resolution.publishedHead === mainHead) {
      return this.#rejectConflictResolution(job, item, resolution, {
        code: "RESOLUTION_SOURCE_MISSING", message: `任务会话未能继续合并，仍缺少提交：${missingHeads.join("、")}。`
      });
    }
    if (await this.#stopIfRequested(job.id)) return;
    const missing = new Set(missingHeads);
    const remainingSources = pendingMergeSources(job.details.plan).filter(source => needsTargetMerge || missing.has(source.commitHead ?? source.sourceHeadBefore));
    const next = await this.launchConflictResolution({
      job: presentJob(job), item, workspace: resolution.workspace, sourceHead: item.commitHead ?? item.sourceHeadBefore,
      expectedMainHead: mainHead, remainingSources, continuation: true
    });
    if (next.sessionId !== resolution.sessionId || !next.instructionId) {
      throw new WorktreeIntegrationJobError("CONFLICT_INSTRUCTION_FAILED", "未能在原任务会话继续合并。", 409);
    }
    return this.#update(job, {
      status: "paused", phase: "conflict_resolution_running", error: null,
      details: { ...job.details, conflictResolution: { ...resolution, status: "running",
        instructionId: next.instructionId, lastMissingCount: missing.size, publishedHead: mainHead } },
      auditEvent: "conflict_remaining_requested", auditData: { count: missing.size }
    });
  }

  async #rejectConflictResolution(job, item, resolution, error) {
    const code = normalizedErrorCode(error?.code, "RESOLUTION_VALIDATION_FAILED");
    const updated = (await this.#update(job, {
      status: "paused",
      phase: "conflict",
      error: error?.message ?? "The conflict Agent result could not be verified.",
      details: {
        ...job.details,
        failureDiagnostic: integrationFailureDiagnostic(job, error),
        conflictResolution: {
          ...resolution,
          status: "failed",
          failureCode: code,
          failureReason: error?.message ?? null,
          failedAt: new Date().toISOString()
        },
        ...(job.details.conflictAutomation ? {
          conflictAutomation: blockedConflictAutomation(job, item, {
            code,
            message: error?.message ?? "The conflict Agent result could not be verified."
          })
        } : {})
      },
      auditEvent: "conflict_resolution_rejected",
      auditData: { worktreeId: item.worktreeId, code }
    }));
    this.onEvent("WorktreeIntegrationJobPaused", { job: presentJob(updated) });
    return updated;
  }

  async #reconcileConflictResolution(job, recheckDirtyWorkspace = false) {
    if (["completed", "canceled"].includes(job.status) || job.phase.startsWith("rollback_")
      || job.phase === "cancellation_cleanup_failed") return job;
    const resolution = job.details.conflictResolution;
    const item = job.details.plan.items.find((candidate) => candidate.worktreeId === job.details.currentWorktreeId);
    const sourceHead = item ? (item.commitHead ?? item.sourceHeadBefore) : null;
    const expectedMainHead = item ? expectedMainHeadBefore(job.details.plan, item.worktreeId) : null;
    const conflictKey = item ? conflictResolutionKey(job, item, sourceHead, expectedMainHead) : null;
    if (resolution && !conflictResolutionMatches(job, resolution, item, conflictKey)) {
      return (await this.#update(job, {
        details: withoutConflictResolution(job.details),
        auditEvent: "stale_conflict_resolution_cleared",
        auditData: { worktreeId: job.details.currentWorktreeId }
      }));
    }
    if (resolution?.status === "failed" && resolution.failureCode && resolution.failureCode !== "RESOLUTION_WORKTREE_DIRTY") {
      if (resolution.failureCode === "RESOLUTION_SOURCE_MISSING") {
        const failedInstruction = ((await this.store.listAgentTasksForSession?.(resolution.sessionId)) ?? [])
          .filter(operation => ["session-initialization", "worktree-integration"].includes(operation.source?.type)).at(-1);
        if (failedInstruction?.status === "failed") {
          return (await this.#rejectConflictResolution(job, item, resolution, {
            code: "CONFLICT_INSTRUCTION_FAILED",
            message: failedInstruction.lastError ?? "The conflict instruction failed before execution."
          }));
        }
      }
      return job;
    }
    if (!["running", "failed"].includes(resolution?.status) || !resolution.sessionId) return job;
    const session = (await this.store.getSession(resolution.sessionId));
    if (!session) return (await this.#rejectConflictResolution(job, item, resolution, {
      code: "CONFLICT_SESSION_MISSING",
      message: "The conflict-resolution Session no longer exists. Start another resolution Session, resolve the conflict manually, or cancel the integration."
    }));
    const operations = (await this.store.listAgentTasksForSession?.(resolution.sessionId)) ?? [];
    let instruction = resolution.instructionId
      ? operations.find(operation => operation.operationId === resolution.instructionId)
      : operations.filter(operation => ["session-initialization", "worktree-integration"].includes(operation.source?.type)).at(-1);
    // Answering an async question can interrupt its original Provider turn.
    // Only a reply tied to that turn may supply the replacement execution evidence.
    for (const operation of operations) {
      if (instruction?.targetTurnId && operation.source?.userInputItemId &&
          operation.source.userInputTurnId === instruction.targetTurnId) instruction = operation;
    }
    const wait = await this.store.readConflictDecisionWait?.(resolution.workerSessionId, resolution.sessionId, instruction?.operationId ?? resolution.instructionId);
    if (wait?.answering) return job;
    if (instruction && ["failed", "cancelled"].includes(instruction.status)) {
      return (await this.#rejectConflictResolution(job, item, resolution, {
        code: "CONFLICT_INSTRUCTION_FAILED",
        message: instruction.lastError ?? "The conflict instruction failed before a verified result was produced."
      }));
    }
    if (!["failed","cancelled"].includes(session.status) && (resolution.status === "running" ||
        resolution.failureCode === "RESOLUTION_WORKTREE_DIRTY")) {
      const pending = resolution.decisionNotice;
      if (wait?.question) {
        const phase = wait.kind === "blocked" ? "conflict_resolution_blocked" : "conflict_waiting_for_user";
        if (pending?.messageId && pending.stepId === wait.stepId && pending.body === wait.question && job.phase === phase) return job;
        const occurredAt = new Date().toISOString();
        const id = "conflict-decision:"+randomUUID();
        const notice = {id,jobId:job.id,sessionId:resolution.sessionId,messageId:wait.messageId ?? id,stepId:wait.stepId,
          title:wait.kind === "blocked" ? "合并冲突处理受阻" : "合并冲突需要你决定",body:wait.question,occurredAt};
        return this.#update(job,{status:"paused",phase,error:null,
          details:{...job.details,conflictResolution:{...resolution,status:"running",failureCode:null,failureReason:null,decisionNotice:notice},
            conflictAutomation:{...job.details.conflictAutomation,status:"running",failureCode:null,failureReason:null}},
          auditEvent:"conflict_user_decision_requested",auditData:{stepId:wait.stepId}});
      }
      if (pending) {
        const {decisionNotice,...rest} = resolution;
        const resumed = await this.#update(job,{phase:"conflict_resolution_running",details:{...job.details,conflictResolution:rest},
          auditEvent:"conflict_user_decision_cleared"});
        return this.#reconcileConflictResolution(resumed, recheckDirtyWorkspace);
      }
      if (wait?.inProgress) return job;
      if (resolution.failureCode === "RESOLUTION_WORKTREE_DIRTY" &&
          !(wait?.completedAt > resolution.failedAt)) {
        if (!recheckDirtyWorkspace || session.status !== "complete") return job;
        try {
          await this.inspectConflictResolution(this.#conflictInspection(job,item,resolution));
        } catch (error) {
          if (error.code === "RESOLUTION_WORKTREE_DIRTY") return job;
          if (!isConflictResolutionRejection(error)) throw error;
          return this.#rejectConflictResolution(job,item,resolution,error);
        }
      }
    }
    const delivery = instruction?.source?.deliveryId
      ? (await this.store.getMessageDelivery?.(instruction.source.deliveryId)) : null;
    const turn = instruction?.targetTurnId && delivery?.bindingId
      ? (await this.store.getSessionTurn?.(resolution.sessionId, delivery.bindingId, instruction.targetTurnId)) : null;
    const hasExecutionEvidence = instruction?.status === "completed" && Boolean(instruction.targetTurnId)
      && (!this.store.getSessionTurn || turn?.execution_status === "completed");
    const hasUnsettledConflictInstruction = operations.some(operation => ["queued","running"].includes(operation.status));
    if (!hasUnsettledConflictInstruction && session.status === "complete"
      && this.store.getSessionTurn && !hasExecutionEvidence) {
      return (await this.#rejectConflictResolution(job, item, resolution, {
        code: "CONFLICT_EXECUTION_UNCONFIRMED",
        message: "The conflict Session is idle, but this instruction has no verified successful Turn. Verify or recover the Session before retrying."
      }));
    }
    const nextStatus = hasUnsettledConflictInstruction
      ? "running"
      : session.status === "complete" && (hasExecutionEvidence
        || (!this.store.getSessionTurn && !instruction))
      ? "ready"
      : (["failed", "cancelled"].includes(session.status) ? "failed" : "running");
    if (nextStatus === resolution.status) return job;
    const sessionFailure = nextStatus === "failed"
      ? await conflictSessionFailure(this.store, resolution.sessionId)
      : null;
    const failure = nextStatus === "failed"
      ? Object.assign(new Error(
        sessionFailure?.message ?? "The conflict-resolution Agent stopped before completing."
      ), {
        code: sessionFailure?.code ?? "CONFLICT_AGENT_STOPPED",
        retryable: sessionFailure?.retryable === true
      })
      : null;
    const updated = (await this.#update(job, {
      status: nextStatus === "ready" ? "queued" : "paused",
      phase: nextStatus === "ready" ? "conflict_resolution_resume_queued" : "conflict",
      error: failure?.message ?? null,
      details: {
        ...job.details,
        conflictResolution: {
          ...resolution,
          status: nextStatus,
          ...(nextStatus === "ready" ? {failureCode:null,failureReason:null,failedAt:null} : {}),
          sessionStatus: session.status,
          ...(failure ? {
            failureCode: failure.code,
            failureReason: failure.message,
            retryable: failure.retryable
          } : {})
        },
        ...(nextStatus === "ready" && job.details.conflictAutomation ? {
          conflictAutomation:{...job.details.conflictAutomation,status:"running",failureCode:null,failureReason:null}
        } : {}),
        ...(nextStatus === "failed" && job.details.conflictAutomation ? {
          conflictAutomation: blockedConflictAutomation(job, item, failure)
        } : {})
      },
      auditEvent: nextStatus === "ready" ? "conflict_agent_completed" : "conflict_agent_stopped",
      auditData: {
        worktreeId: job.details.currentWorktreeId,
        ...(failure ? { code: failure.code, retryable: failure.retryable } : {}),
        ...(nextStatus === "ready" ? { automaticResume: true } : {})
      }
    }));
    if (nextStatus === "ready") this.#schedule(updated.id);
    return updated;
  }

  async #associate(inspection, options) {
    return {
      ...inspection,
      worktrees: (await asyncMap(inspection.worktrees,async (worktree) => (await this.#deletionState(worktree, options)).worktree))
    };
  }

  async #gitHubPushStatus(worktree) {
    if (worktree.availability !== "available") {
      return {
        available: false,
        pending: false,
        dirty: false,
        unpushedCommitCount: 0,
        branch: worktree.branchName ?? null,
        destinationUrl: null,
        error: "This Worktree is unavailable and cannot be pushed."
      };
    }
    if (typeof this.inspectGitHubPushStatus !== "function") return null;
    return this.inspectGitHubPushStatus({ workingDirectory: worktree.path });
  }

  async #deletionState(inspectedWorktree, { userFacing = false } = {}) {
    const associationState = (await this.#associationState(inspectedWorktree));
    const worktree = { ...inspectedWorktree, associations: associationState.associations };
    let blocker = worktreeDeletionBlocker(worktree);
    if (worktree.cleanupAction?.kind === "remove_stale_registration" && worktree.cleanupAction.available === true
      && (inspectedWorktree.sessions ?? []).length) {
      blocker = { code: "WORKTREE_IN_USE", reason: "The stale registration still has a Session or Task binding." };
    }
    return {
      worktree: { ...worktree, associations: userFacing ? associationState.visibleAssociations : worktree.associations, deletionBlocker: blocker,
        cleanupAction: worktree.cleanupAction ? { ...worktree.cleanupAction, available: !blocker, blocker } : null },
      blocker,
      releasableLogicalSessionIds: associationState.releasableLogicalSessionIds
    };
  }

  async #associationState(worktree) {
    const releasableLogicalSessionIds = [];
    const shadowIds = new Set();
    const associations = (await asyncMap(worktree.sessions ?? [],async (association) => {
      const session = association.sessionId ? (await this.store.getSession(association.sessionId)) : null;
      if (session?.sessionPurpose === "coordinationShadow") shadowIds.add(association.sessionId);
      const logical = association.logicalSessionId && this.store.getLogicalSession
        ? (await this.store.getLogicalSession(association.logicalSessionId))
        : null;
      const workerSessionId = association.workerSessionId ?? session?.workerSessionId ?? logical?.workerSessionId ?? null;
      const task = workerSessionId ? (await this.store.getWorkerSession(workerSessionId)) : null;
      const active = session ? this.isSessionActive(session) : association.active === true;
      // Only an explicitly archived, settled Session can release its own route.
      if (session?.archived === true && association.logicalSessionId && (session.workerSessionId ?? null) === workerSessionId
        && (!workerSessionId || workerSessionId === association.logicalSessionId && task?.legacy_session_id === session.id)
        && logical?.legacySessionId === session.id && logical.activeWorkspaceId === worktree.worktreeId) {
        if (!active && !association.active) {
          releasableLogicalSessionIds.push(association.logicalSessionId);
          return null;
        }
        return { ...association, active: true, workerSessionId: null, taskTitle: null };
      }
      return {
        ...association,
        active,
        workerSessionId: task?.id ?? workerSessionId,
        taskTitle: task?.title ?? null
      };
    })).filter(Boolean);
    const visibleAssociations = shadowIds.size ? associations.filter(row => !shadowIds.has(row.sessionId)) : associations;
    return { associations, visibleAssociations, releasableLogicalSessionIds };
  }

  #reportDeletionFailure(repositoryId, worktreeId, error) {
    this.onDeletionFailure({
      repositoryId,
      worktreeId,
      code: error?.code ?? "WORKTREE_DELETE_FAILED",
      reason: error?.message ?? "The Worktree could not be removed."
    });
  }

  async #requireRepository(repositoryId) {
    const repository = (await this.store.getGitRepository(String(repositoryId ?? "").trim()));
    if (!repository) throw new WorktreeIntegrationJobError("REPOSITORY_NOT_FOUND", "Repository not found.", 404);
    return repository;
  }

  async #requireJob(jobId) {
    const job = (await this.store.getWorktreeIntegrationJob(String(jobId ?? "").trim()));
    if (!job) throw new WorktreeIntegrationJobError("INTEGRATION_JOB_NOT_FOUND", "Integration task not found.", 404);
    return job;
  }
}

function isDispatchSafe(tree) {
  // A Git process outside the host can also change the index between probes.
  return tree?.availability === "available" && Boolean(tree.headOid) && !tree.operationState
    && !tree.isLocked && !tree.conflictFiles?.length && !hasUnmergedEntries(tree.statusSummary);
}

async function conflictSessionFailure(store, sessionId) {
  const row = (await store.latestFailedSessionTurn?.(sessionId));
  if (!row?.failure_json) return null;
  try {
    const failure = typeof row.failure_json === "string"
      ? JSON.parse(row.failure_json)
      : row.failure_json;
    const message = typeof failure?.message === "string" ? failure.message.trim() : "";
    const code = typeof failure?.code === "string" ? failure.code.trim() : "";
    if (!message) return null;
    return {
      message,
      code: code || "CONFLICT_AGENT_PROVIDER_FAILED",
      retryable: failure?.retryable === true
    };
  } catch {
    return null;
  }
}

export function worktreeDeletionBlocker(worktree) {
  if (worktree.isMain) return blocker("MAIN_WORKTREE", "The main Worktree cannot be deleted.");
  if (worktree.isProjectMaintenance || worktree.projectGitBinding && worktree.worktreeId === worktree.projectGitBinding.worktreeId) {
    return blocker("PROJECT_MAINTENANCE_WORKTREE", "项目维护工作树及其分支受保护，不能删除。");
  }
  if (worktree.cleanupAction?.blocker) return worktree.cleanupAction.blocker;
  if (worktree.cleanupAction?.kind === "remove_stale_registration" && worktree.cleanupAction.available === true) {
    if (worktree.isLocked) return blocker("WORKTREE_LOCKED", worktree.lockReason || "This Worktree is locked.");
    if ((worktree.associations ?? []).length) return blocker("WORKTREE_IN_USE", "The stale registration still has a Session or Task binding.");
    return null;
  }
  if (worktree.availability !== "available") return blocker("WORKTREE_UNAVAILABLE", "This Worktree is unavailable and cannot be removed safely.");
  if (worktree.isLocked) return blocker("WORKTREE_LOCKED", worktree.lockReason || "This Worktree is locked by another operation.");
  if (worktree.isPrunable) return blocker("WORKTREE_PRUNABLE", worktree.pruneReason || "This Worktree has invalid or prunable Git metadata.");
  if (worktree.operationState) return blocker("GIT_OPERATION_IN_PROGRESS", `A ${worktree.operationState} operation is in progress in this Worktree.`);
  if ((worktree.conflictFiles ?? []).length > 0) return blocker("UNRESOLVED_CONFLICTS", "This Worktree contains unresolved conflicts.");
  if (worktree.dirty !== false) return blocker("UNCOMMITTED_CHANGES", worktree.dirty === true
    ? "This Worktree has uncommitted changes. Commit or discard them before deleting it."
    : "Corptie could not verify that this Worktree has no uncommitted changes.");
  if (worktree.mergedIntoMain !== true) return blocker("NOT_MERGED_INTO_MAIN", "This Worktree has commits that are not merged into main.");
  if (worktree.isDetached || !worktree.branchName) return blocker("WORKTREE_BRANCH_AMBIGUOUS", "The branch for this Worktree cannot be determined safely.");
  const associations = worktree.associations ?? [];
  const taskAssociations = associations.filter((association) => association.workerSessionId);
  if (taskAssociations.length > 0) {
    const labels = associationLabels(taskAssociations, "taskTitle", "workerSessionId");
    return blocker(
      "TASK_ASSOCIATED",
      `This Worktree is still associated with ${pluralizedAssociation("Session", labels)}. Archive or move ${labels.length === 1 ? "it" : "them"} before deleting the Worktree.`
    );
  }
  if (associations.length > 0) {
    const labels = associationLabels(associations, "title", "sessionId", "logicalSessionId");
    return blocker(
      "WORKTREE_IN_USE",
      `This Worktree is still used by ${pluralizedAssociation("Session", labels)}. Switch or remove ${labels.length === 1 ? "it" : "them"} before deleting the Worktree.`
    );
  }
  return null;
}

function blocker(code, reason) {
  return { code, reason };
}

function associationLabels(associations, titleKey, idKey, fallbackIdKey = null) {
  return [...new Set(associations.map((association) => {
    const id = association[idKey] ?? (fallbackIdKey ? association[fallbackIdKey] : null);
    const title = association[titleKey];
    return title && id ? `“${title}” (${id})` : (title ?? id ?? "an unknown association");
  }))];
}

function pluralizedAssociation(kind, labels) {
  return `${kind}${labels.length === 1 ? "" : "s"} ${labels.join(", ")}`;
}

function deletionResult(worktree, status, code, reason, removal = null) {
  return {
    worktreeId: worktree.worktreeId,
    branchName: worktree.branchName ?? null,
    path: worktree.path,
    status,
    code,
    reason,
    removal
  };
}

function isDeletionBlockerCode(code) {
  return new Set([
    "MAIN_WORKTREE", "PROJECT_MAINTENANCE_WORKTREE", "PROJECT_GIT_BINDING_CHANGED", "PROJECT_GIT_SCOPE_MISMATCH",
    "WORKTREE_UNAVAILABLE", "WORKTREE_LOCKED", "WORKTREE_PRUNABLE",
    "GIT_OPERATION_IN_PROGRESS", "UNRESOLVED_CONFLICTS", "UNCOMMITTED_CHANGES",
    "NOT_MERGED_INTO_MAIN", "WORKTREE_BRANCH_AMBIGUOUS", "TASK_ASSOCIATED",
    "WORKTREE_IN_USE"
  ]).has(code);
}

function risksFor(worktree) {
  const risks = [];
  if (worktree.availability !== "available") risks.push({ code: "WORKTREE_UNAVAILABLE", message: "Worktree is unavailable." });
  if (worktree.isPrunable) risks.push({ code: "WORKTREE_PRUNABLE", message: worktree.pruneReason || "Worktree metadata is prunable." });
  if (worktree.operationState) risks.push({ code: "GIT_OPERATION_IN_PROGRESS", message: `${worktree.operationState} is already in progress.` });
  if (!worktree.isMain && (worktree.isDetached || !worktree.branchName)) {
    risks.push({ code: "WORKTREE_BRANCH_AMBIGUOUS", message: "A non-main Worktree must have an attributable branch." });
  }
  if ((worktree.conflictFiles ?? []).length > 0) risks.push({ code: "UNRESOLVED_CONFLICTS", message: "Worktree has unresolved conflict files." });
  const activeSessions = (worktree.associations ?? []).filter((association) => !deliveryOwnsWorktree(worktree.worktreeId) && association.active === true);
  if (activeSessions.length > 0) {
    const labels = activeSessions.map((association) => association.title ?? association.sessionId ?? association.logicalSessionId);
    risks.push({
      code: "ACTIVE_SESSION_IN_PROGRESS",
      message: `Active Sessions are still modifying this Worktree: ${labels.join(", ")}.`
    });
  }
  return risks;
}

function risksForBranchOperation(worktree, { isTarget, operationType }) {
  const risks = risksFor({ ...worktree, isMain: false, associations: operationType === "sync" ? [] : worktree.associations });
  if (operationType === "sync" && isTarget && worktree.headOid == null) {
    risks.push({ code: "TARGET_HEAD_MISSING", message: "The synchronization target has no commit." });
  }
  return risks;
}

function withProtectedPathsDigest(commitProtection) {
  if (!commitProtection) return null;
  return {
    ...commitProtection,
    protectedPathsDigest: protectedPathsDigest(commitProtection)
  };
}

function validateCommitProtectionDecisionBindings(
  plan,
  decisions,
  candidateFingerprint,
  { requireBindings = false } = {}
) {
  for (const [worktreeId, decision] of Object.entries(decisions)) {
    const item = plan.items.find((candidate) => candidate.worktreeId === worktreeId);
    if (!item) {
      throw new WorktreeIntegrationJobError(
        "COMMIT_PROTECTION_DECISION_INVALID",
        `The protected-file decision references an unknown Worktree: ${worktreeId}.`,
        409
      );
    }
    if ((requireBindings && decision.candidateFingerprint !== candidateFingerprint)
      || (decision.candidateFingerprint != null
        && decision.candidateFingerprint !== candidateFingerprint)) {
      throw new WorktreeIntegrationJobError(
        "COMMIT_PROTECTION_DECISION_STALE",
        `The protected-file decision for ${item.branchName ?? item.path} belongs to a different candidate.`,
        409
      );
    }
    const expectedDigest = item.commitProtection?.protectedPathsDigest
      ?? protectedPathsDigest(item.commitProtection);
    if ((requireBindings && decision.protectedPathsDigest !== expectedDigest)
      || (decision.protectedPathsDigest != null
        && decision.protectedPathsDigest !== expectedDigest)) {
      throw new WorktreeIntegrationJobError(
        "COMMIT_PROTECTION_DECISION_STALE",
        `The protected-file decision for ${item.branchName ?? item.path} no longer matches its reviewed paths.`,
        409
      );
    }
  }
}

function bindCommitProtectionDecisions(plan, decisions, candidateFingerprint) {
  return Object.fromEntries(Object.entries(decisions).map(([worktreeId, decision]) => {
    const item = plan.items.find((candidate) => candidate.worktreeId === worktreeId);
    return [worktreeId, {
      ...decision,
      candidateFingerprint,
      protectedPathsDigest: protectedPathsDigest(item?.commitProtection)
    }];
  }));
}

function protectedPathsDigest(commitProtection) {
  return fingerprintValue({
    protectedPaths: [...(commitProtection?.protectedPaths ?? [])].sort(),
    localSymlinkPaths: [...(commitProtection?.localSymlinkPaths ?? [])].sort()
  });
}

function startRequestFingerprintFor(repositoryId, input, options, decisions) {
  return fingerprintValue({
    version: START_REQUEST_FINGERPRINT_VERSION,
    repositoryId,
    candidateId: String(input.candidateId ?? input.id ?? "").trim(),
    candidateFingerprint: String(input.candidateFingerprint ?? input.planFingerprint ?? "").trim(),
    options,
    commitProtectionDecisions: Object.fromEntries(Object.entries(decisions).sort(([left], [right]) =>
      left.localeCompare(right)))
  });
}

function assertIdempotentReplay(job, startRequestFingerprint) {
  if (job.startRequestFingerprint === startRequestFingerprint) return job;
  throw new WorktreeIntegrationJobError(
    "IDEMPOTENCY_KEY_REUSED",
    "This idempotency key was already used for a different integration start request.",
    409
  );
}

function requestObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new WorktreeIntegrationJobError(
      "INVALID_REQUEST_BODY",
      "The request body must be a JSON object."
    );
  }
  return value;
}

function candidateOptions(value = {}, { canonicalOnly = false } = {}) {
  const project = value.projectId ? { projectId: requiredBoundedText(value.projectId, "INVALID_PROJECT_ID", 512) } : {};
  const rawType = String(value.operationType ?? "").trim();
  if (rawType === "integrate") {
    if (value.taskScope || !Array.isArray(value.sourceWorktreeIds) || !value.sourceWorktreeIds.length
      || value.sourceWorktreeIds.length > 100 || value.sourceWorktreeIds.some(id => typeof id !== "string" || !id || id !== id.trim())
      || new Set(value.sourceWorktreeIds).size !== value.sourceWorktreeIds.length
      || !(project.projectId && value.targetWorktreeId == null) && (typeof value.targetWorktreeId !== "string" || !value.targetWorktreeId)) {
      throw new WorktreeIntegrationJobError("BRANCH_OPERATION_INVALID", "Choose explicit unique sources and main as the integration target.");
    }
    return { ...project, operationType: "integrate", sourceWorktreeIds: [...value.sourceWorktreeIds].sort(), targetWorktreeId: value.targetWorktreeId };
  }
  const hasSources = Array.isArray(value.sourceWorktreeIds)
    ? value.sourceWorktreeIds.length > 0
    : value.sourceWorktreeIds != null;
  const hasTarget = String(value.targetWorktreeId ?? "").trim().length > 0;
  if (!rawType) {
    if (hasSources || hasTarget) {
      throw new WorktreeIntegrationJobError(
        "BRANCH_OPERATION_INVALID",
        "Include a canonical operationType with branch-operation Worktree identifiers."
      );
    }
    return project;
  }
  if (canonicalOnly && !["merge", "sync", "converge"].includes(rawType)) {
    throw new WorktreeIntegrationJobError(
      "BRANCH_OPERATION_INVALID",
      "Use the canonical merge, sync, or converge operation type when starting a candidate."
    );
  }
  const operation = normalizeBranchOperation(value, Boolean(project.projectId));
  return {
    ...project,
    operationType: operation.type,
    sourceWorktreeIds: operation.sourceWorktreeIds,
    targetWorktreeId: operation.targetWorktreeId,
    ...(operation.taskScope ? {taskScope:operation.taskScope,syncStrategy:operation.syncStrategy ?? null} : {})
  };
}

function branchCandidateId(candidateId) {
  return /^integration_candidate:(?:merge|sync|converge|integrate):/.test(candidateId);
}

function requiredBoundedText(value, code, maxLength) {
  const text = String(value ?? "").trim();
  if (!text || text.length > maxLength) {
    throw new WorktreeIntegrationJobError(code, "A stable idempotency key is required.");
  }
  return text;
}

function assertCommitProtectionDecisions(plan, decisions) {
  for (const item of plan.items) {
    if (item.commitProtection?.requiresDecision !== true) continue;
    const decision = decisions[item.worktreeId]?.decision;
    if (decision !== "ignore" && decision !== "include") {
      throw new WorktreeIntegrationJobError(
        "GIT_COMMIT_PROTECTION_REQUIRED",
        `Choose how to handle protected files in ${item.branchName ?? item.path} before confirming.`,
        409
      );
    }
  }
}

function deterministicPlanDiff(previousPlan, nextPlan) {
  const previousItems = new Map((previousPlan?.items ?? []).map((item) => [item.worktreeId, item]));
  const nextItems = new Map((nextPlan?.items ?? []).map((item) => [item.worktreeId, item]));
  const previousIds = [...previousItems.keys()].sort();
  const nextIds = [...nextItems.keys()].sort();
  const addedWorktreeIds = nextIds.filter((id) => !previousItems.has(id));
  const removedWorktreeIds = previousIds.filter((id) => !nextItems.has(id));
  const comparedFields = [
    "path", "branchName", "availability", "sourceHeadBefore", "statusSummary", "changedFiles",
    "dirty", "aheadOfMain", "behindMain", "mergedIntoMain", "risks", "commitProtection",
    "commitMessage", "commitStatus", "mergeStatus"
  ];
  const changedWorktrees = previousIds.filter((id) => nextItems.has(id)).flatMap((worktreeId) => {
    const before = previousItems.get(worktreeId);
    const after = nextItems.get(worktreeId);
    const changes = comparedFields.flatMap((field) => canonicalStringify(before[field]) === canonicalStringify(after[field])
      ? []
      : [{ field, before: before[field] ?? null, after: after[field] ?? null }]);
    return changes.length > 0 ? [{ worktreeId, changes }] : [];
  });
  const beforeRisks = sortedRisks(previousPlan?.blockingRisks ?? []);
  const afterRisks = sortedRisks(nextPlan?.blockingRisks ?? []);
  const beforeOrder = [...(previousPlan?.mergeOrder ?? [])];
  const afterOrder = [...(nextPlan?.mergeOrder ?? [])];
  const risksChanged = canonicalStringify(beforeRisks) !== canonicalStringify(afterRisks);
  const orderChanged = canonicalStringify(beforeOrder) !== canonicalStringify(afterOrder);
  const contextFields = [
    "repositoryId", "operationType", "syncMode", "targetWorktreeId", "targetBranchName",
    "sourceWorktreeIds", "mainWorktreeId", "mainPath", "mainHeadBefore", "inventoryVersion",
    "validationSnapshot", "executionPath"
  ];
  const contextChanges = contextFields.flatMap((field) => (
    canonicalStringify(previousPlan?.[field]) === canonicalStringify(nextPlan?.[field])
      ? []
      : [{ field, before: previousPlan?.[field] ?? null, after: nextPlan?.[field] ?? null }]
  ));
  const changed = canonicalStringify(previousPlan) !== canonicalStringify(nextPlan);
  const hasDetailedChange = addedWorktreeIds.length > 0 || removedWorktreeIds.length > 0
    || changedWorktrees.length > 0 || risksChanged || orderChanged || contextChanges.length > 0;
  return {
    addedWorktreeIds,
    removedWorktreeIds,
    changedWorktrees,
    contextChanges,
    reason: changed && !hasDetailedChange ? "plan_changed" : null,
    risks: { changed: risksChanged, before: beforeRisks, after: afterRisks },
    mergeOrder: { changed: orderChanged, before: beforeOrder, after: afterOrder },
    changed
  };
}

function sortedRisks(risks) {
  return [...risks].map((risk) => ({ ...risk })).sort((left, right) =>
    `${left.worktreeId ?? ""}\0${left.code ?? ""}\0${left.message ?? ""}`
      .localeCompare(`${right.worktreeId ?? ""}\0${right.code ?? ""}\0${right.message ?? ""}`));
}

function normalizeBranchOperation(value, allowProjectTarget = false) {
  const rawType = String(value?.operationType ?? "").trim();
  if (!rawType) return null;
  const type = rawType === "merge" || rawType === "batch_merge" ? "merge"
    : rawType === "sync" || rawType === "one_way_sync" ? "sync"
      : rawType === "converge" ? "converge" : null;
  if (!type) {
    throw new WorktreeIntegrationJobError("BRANCH_OPERATION_INVALID", "Choose merge, one-way synchronization, or convergence.");
  }
  if(value.taskScope && (!Array.isArray(value.sourceWorktreeIds)
    || value.sourceWorktreeIds.some(id=>typeof id!=="string" || !id || id!==id.trim())
    || new Set(value.sourceWorktreeIds).size!==value.sourceWorktreeIds.length)) {
    throw new WorktreeIntegrationJobError("TASK_HIERARCHY_CHANGED", "Parent-scoped sources must be unique explicit Worktree identifiers.",409);
  }
  const sourceWorktreeIds = Array.isArray(value.sourceWorktreeIds)
    ? [...new Set(value.sourceWorktreeIds.map((id) => String(id ?? "").trim()).filter(Boolean))]
    : [];
  const targetWorktreeId = String(value.targetWorktreeId ?? "").trim();
  if (!targetWorktreeId && !allowProjectTarget) {
    throw new WorktreeIntegrationJobError("TARGET_WORKTREE_REQUIRED", "Choose the target or base Worktree.");
  }
  if (sourceWorktreeIds.length === 0) {
    throw new WorktreeIntegrationJobError("SOURCE_WORKTREE_REQUIRED", "Select at least one source Worktree.");
  }
  return { type, sourceWorktreeIds, targetWorktreeId,
    ...(value.taskScope ? {taskScope:value.taskScope,syncStrategy:value.syncStrategy ?? undefined} : {}) };
}

function normalizeCommitProtectionDecisions(value) {
  if (!Array.isArray(value)) return {};
  return Object.fromEntries(value.flatMap((entry) => {
    const worktreeId = String(entry?.worktreeId ?? "").trim();
    const decision = String(entry?.decision ?? "").trim();
    if (!worktreeId || !["ignore", "include"].includes(decision)) return [];
    const normalized = { decision, neverRemind: entry?.neverRemind === true };
    const candidateFingerprint = String(entry?.candidateFingerprint ?? "").trim();
    const pathsDigest = String(entry?.protectedPathsDigest ?? "").trim();
    if (candidateFingerprint) normalized.candidateFingerprint = candidateFingerprint;
    if (pathsDigest) normalized.protectedPathsDigest = pathsDigest;
    return [[worktreeId, normalized]];
  }));
}

function requiresIntegration(worktree) {
  if (worktree.isMain) return false;
  if (worktree.dirty === true) return true;
  return worktree.mergedIntoMain !== true;
}

function planValidationSnapshot(inspection) {
  return [...inspection.worktrees]
    .sort((left, right) => left.worktreeId.localeCompare(right.worktreeId))
    .map((worktree) => ({
      worktreeId: worktree.worktreeId,
      path: worktree.path,
      headOid: worktree.headOid,
      branchName: worktree.branchName,
      availability: worktree.availability,
      dirty: worktree.dirty === true,
      statusSummary: worktree.statusSummary ?? "",
      isLocked: worktree.isLocked === true,
      operationState: worktree.operationState ?? null,
      conflictFiles: [...(worktree.conflictFiles ?? [])].sort(),
      activeSessionIds: (worktree.associations ?? [])
        .filter((association) => association.active === true)
        .map((association) => association.logicalSessionId)
        .sort()
    }));
}

function planMatchesInspection(plan, inspection) {
  if (plan.orchestration && plan.validationSnapshot) {
    const ids = new Set(plan.validationSnapshot.map(item => item.worktreeId));
    inspection = { ...inspection, worktrees: inspection.worktrees.filter(tree => ids.has(tree.worktreeId)) };
  }
  if (plan.validationSnapshot) {
    const compare = rows => rows.map(row => integrationTargetForComparison(plan, row));
    return JSON.stringify(compare(plan.validationSnapshot)) === JSON.stringify(compare(planValidationSnapshot(inspection)));
  }
  const targetId = plan.targetWorktreeId ?? plan.mainWorktreeId;
  const currentShape = plan.items.map((item) => {
    const worktree = inspection.worktrees.find((entry) => entry.worktreeId === item.worktreeId);
    const status = item.worktreeId === targetId ? null : worktree?.statusSummary ?? "";
    return { id: item.worktreeId, head: worktree?.headOid, status, operation: worktree?.operationState ?? null };
  });
  const expectedShape = plan.items.map((item) => ({
    id: item.worktreeId, head: item.sourceHeadBefore,
    status: item.worktreeId === targetId ? null : item.statusSummary, operation: null
  }));
  return JSON.stringify(currentShape) === JSON.stringify(expectedShape);
}

function planInspectionMismatch(plan, inspection) {
  if (planMatchesInspection(plan, inspection)) return null;
  const target = inspection.worktrees.find((entry) => entry.worktreeId === (plan.targetWorktreeId ?? plan.mainWorktreeId));
  if (target?.operationState) {
    return { code: "GIT_OPERATION_IN_PROGRESS",
      message: `Target ${target.branchName ?? target.path} has an unfinished ${target.operationState} operation.` };
  }
  const currentConflict = inspection.worktrees.find((entry) => (
    !entry.isMain && (entry.conflictFiles ?? []).length > 0
  ));
  if (currentConflict) {
    return {
      code: "WORKTREE_CHANGES_CHANGED",
      message: `Task Worktree ${currentConflict.branchName ?? currentConflict.path} has unresolved changes after preflight. Nothing was changed; resolve them in that Worktree, then generate a new plan.`
    };
  }
  return {
    code: "PLAN_STALE",
    message: "Worktree state changed after preflight. Nothing was changed; return to Worktree Management and generate a new plan."
  };
}

function expectedMainHeadBefore(plan, worktreeId) {
  let head = plan.items.find((item) => item.isMain)?.commitHead ?? plan.mainHeadBefore;
  for (const item of plan.items) {
    if (item.worktreeId === worktreeId) return item.conflictTargetHead ?? head;
    if (item.mergeMainHead) head = item.mergeMainHead;
  }
  return head;
}

function conflictResolutionKey(job, item, sourceHead, expectedMainHead) {
  return legacyFingerprint({
    jobId: job.id,
    worktreeId: item.worktreeId,
    sourceHead,
    expectedMainHead,
    conflictFiles: [...(item.conflictFiles ?? [])].sort()
  });
}

function conflictResolutionMatches(job, resolution, item, conflictKey) {
  return ["paused", "queued", "running"].includes(job.status)
    && item?.mergeStatus === "conflict"
    && resolution?.worktreeId === item.worktreeId
    && resolution?.conflictKey === conflictKey;
}

function withoutConflictResolution(details) {
  const { conflictResolution: _discarded, ...remaining } = details;
  return remaining;
}

function progressFor(items) {
  const commitDone = items.filter((item) => ["not_needed", "completed", "recovered"].includes(item.commitStatus)).length;
  const mergeItems = items.filter((item) => !item.isMain);
  const mergeDone = mergeItems.filter((item) => ["not_needed", "completed", "already_integrated", "recovered"].includes(item.mergeStatus)).length;
  const convergenceItems = items.filter((item) => item.convergenceStatus && item.convergenceStatus !== "not_needed");
  const convergenceDone = convergenceItems.filter((item) => item.convergenceStatus === "completed").length;
  const total = items.length + mergeItems.length + convergenceItems.length;
  const completed = commitDone + mergeDone + convergenceDone;
  return { completed, total, fraction: total ? completed / total : 1 };
}

function canReconcileMerge(job) {
  return job.status === "paused" && (job.phase === "conflict" || job.phase === "conflict_resolution_running"
    || (job.phase === "failed" && ["INTEGRATION_BASELINE_CHANGED", "MAIN_HEAD_CHANGED"].includes(job.details.failureDiagnostic?.code)));
}

function pendingMergeSources(plan) {
  return plan.items.filter(item => !item.isMain && ["conflict", "pending"].includes(item.mergeStatus));
}

function completedMergeWorktreeIds(items) {
  return items
    .filter((item) => !item.isMain
      && ["not_needed", "completed", "already_integrated", "recovered"].includes(item.mergeStatus))
    .map((item) => item.worktreeId);
}

function blockedConflictAutomation(job, item, error) {
  const automation = job.details.conflictAutomation ?? {};
  return {
    ...automation,
    status: "blocked",
    scopeWorktreeIds: automation.scopeWorktreeIds ?? [...(job.details.plan.mergeOrder ?? [])],
    completedWorktreeIds: completedMergeWorktreeIds(job.details.plan.items),
    currentWorktreeId: item?.worktreeId ?? job.details.currentWorktreeId ?? null,
    blockedWorktreeId: item?.worktreeId ?? job.details.currentWorktreeId ?? null,
    conflictFiles: [...(item?.conflictFiles ?? [])],
    failureCode: normalizedErrorCode(error?.code, "CONFLICT_AGENT_FAILED"),
    failureReason: error?.message ?? "The conflict could not be resolved automatically."
  };
}

function legacyFingerprint(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function integrationTargetForComparison(plan, row) {
  if (plan.operationType !== "sync" && row.worktreeId !== (plan.targetWorktreeId ?? plan.mainWorktreeId)) return row;
  const { dirty, statusSummary, changedFiles, ...identity } = row;
  return identity;
}

function fingerprint(value) {
  if (value?.items && value.validationSnapshot) {
    const { inventoryVersion, ...plan } = value;
    value = { ...plan, items: plan.items.map(row => integrationTargetForComparison(plan, row)),
      validationSnapshot: plan.validationSnapshot.map(row => integrationTargetForComparison(plan, row)) };
  }
  return fingerprintValue({ version: PLAN_FINGERPRINT_VERSION, plan: value });
}

function fingerprintValue(value) {
  return createHash("sha256").update(canonicalStringify(value)).digest("hex");
}

function canonicalStringify(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalStringify).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalStringify(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function isRecoverableConflictFallbackError(error) {
  if (error?.recoverable === false) return false;
  return new Set([
    "SESSION_TITLE_CONFLICT",
    "SESSION_CREATION_IN_PROGRESS",
    "START_INITIAL_TURN_FAILED",
    "SESSION_NOT_READY",
    "QUEUE_UNAVAILABLE",
    "INTEGRATION_WORKSPACE_NAME_OCCUPIED",
    "INTEGRATION_WORKSPACE_CREATE_RETRYABLE",
    "INTEGRATION_WORKSPACE_INVENTORY_STALE",
    "WORKTREE_COMMIT_FAILED",
    "MERGE_COMMIT_FAILED",
    "MERGE_FAILED",
    "PLAN_STALE",
    "WORKTREE_HEAD_CHANGED",
    "WORKTREE_CHANGES_CHANGED",
    "MAIN_HEAD_CHANGED",
    "MAIN_DIRTY"
  ]).has(error?.code) || error?.code == null;
}

function conflictFallbackFailure(cause, failureStage, retryCount) {
  if (cause?.code === "PROJECT_GIT_BINDING_CHANGED") return cause;
  const error = new WorktreeIntegrationJobError(
    "CONFLICT_FALLBACK_RETRY_EXHAUSTED",
    `Conflict handling failed during ${failureStage} after ${retryCount} attempt(s). Root cause: ${cause?.message ?? "unknown error"}. Preserved all branches, Worktrees, commits, and uncommitted changes. Recovery: re-check Git status and retry this conflict task; if the reported state is still present, preserve the named changes before continuing.`,
    cause?.statusCode ?? 409
  );
  error.cause = cause;
  error.failureStage = failureStage;
  error.retryCount = retryCount;
  error.rootCauseCode = cause?.code ?? "UNKNOWN";
  return error;
}

function legacyCommitPolicyPaths(errorMessage) {
  const message = String(errorMessage ?? "");
  if (!message.includes("GIT_ARTIFACT_POLICY_REJECTED")) return [];
  return [...message.matchAll(/GIT_MARKDOWN_PROMOTION_REQUIRED:\s*"([^"]+)"/g)]
    .map((match) => match[1])
    .filter(Boolean);
}

function integrationExecutionProgressed(job) {
  return (job?.details?.audit ?? job?.audit ?? []).some((entry) => [
    "commit_started", "merge_started", "rebase_started", "commit_policy_decisions_applied"
  ].includes(entry.event));
}

const CONFLICT_RESOLUTION_REJECTION_CODES = new Set([
  "RESOLUTION_REPOSITORY_CHANGED",
  "RESOLUTION_WORKTREE_UNAVAILABLE",
  "RESOLUTION_BRANCH_CHANGED",
  "RESOLUTION_WORKTREE_DIRTY",
  "RESOLUTION_BASE_MISSING",
  "RESOLUTION_SOURCE_MISSING",
  "RESOLUTION_COMMIT_MISSING"
]);

function isConflictResolutionRejection(error) {
  return CONFLICT_RESOLUTION_REJECTION_CODES.has(normalizedErrorCode(error?.code, ""));
}

function normalizedErrorCode(code, fallback) {
  if (typeof code === "string" && code.trim()) return code;
  if (typeof code === "number" && Number.isFinite(code)) return `PROCESS_EXIT_${code}`;
  return fallback;
}

function normalizeAuditEvent(event) {
  if (!event || typeof event !== "object") return event;
  if (event.code == null) return event;
  return { ...event, code: normalizedErrorCode(event.code, "UNKNOWN_FAILURE") };
}

function normalizeJobDetailsForPresentation(details) {
  if (!details || typeof details !== "object") return details ?? {};
  if (!Array.isArray(details.audit)) return details;
  return { ...details, audit: details.audit.map(normalizeAuditEvent) };
}

function integrationFailureDiagnostic(job, error) {
  const plan = job.details.plan;
  const item = plan.items.find(candidate => candidate.worktreeId === job.details.currentWorktreeId);
  const text = value => value == null ? null : redactInlineSecrets(String(value).replaceAll("\0", ""));
  const causes = [];
  let expectedHead = error?.expectedHead, actualHead = error?.actualHead;
  const visited = new Set([error]);
  let cause = error?.cause;
  while (cause && !visited.has(cause)) {
    visited.add(cause);
    expectedHead ??= cause.expectedHead;
    actualHead ??= cause.actualHead;
    causes.push({ code: normalizedErrorCode(cause.code, "CAUSE"), message: text(cause.message ?? cause),
      stdout: text(cause.stdout), stderr: text(cause.stderr) });
    cause = cause.cause;
  }
  return { schemaVersion: 1, at: new Date().toISOString(),
    code: normalizedErrorCode(error?.code, "INTEGRATION_FAILED"),
    rootCauseCode: normalizedErrorCode(error?.rootCauseCode ?? error?.cause?.code ?? error?.code, "INTEGRATION_FAILED"),
    ...(error.commitOwner && {commitOwner:error.commitOwner}),
    ...(error.collisionReview && {collisionReview:error.collisionReview}),
    message: text(error?.message ?? "Integration failed."), stdout: text(error?.stdout), stderr: text(error?.stderr), causes,
    stage: error?.failureStage ?? error?.stage ?? job.phase,
    targetWorktreeId: plan.mainWorktreeId, targetPath: plan.executionPath ?? plan.mainPath,
    targetBranchName: plan.targetBranchName ?? plan.items.find(candidate => candidate.isMain)?.branchName ?? null,
    sourceWorktreeId: item?.worktreeId ?? null, sourceBranchName: item?.branchName ?? null,
    expectedHead: expectedHead ?? expectedMainHeadBefore(plan, item?.worktreeId),
    actualHead: actualHead ?? null };
}

export function presentJob(job) { return presentCollisionPage(job,0); }

function presentCollisionPage(job, collisionOffset) {
  if (!Number.isSafeInteger(collisionOffset)) collisionOffset=0;
  if (!job) return null;
  const details = normalizeJobDetailsForPresentation(job.details);
  const safeMessage = value => typeof value === "string" ? redactInlineSecrets(value) : value;
  const presented = { ...job, ...details, details: undefined, error: safeMessage(job.error),
    plan: details.plan ? { ...details.plan, items: (details.plan.items ?? []).map(item => ({ ...item, error: safeMessage(item.error) })) } : details.plan,
    ...(details.conflictResolution ? { conflictResolution: { ...details.conflictResolution,
      failureReason: safeMessage(details.conflictResolution.failureReason) } } : {}),
    ...(details.conflictAutomation ? { conflictAutomation: { ...details.conflictAutomation,
      failureCode: details.conflictAutomation.failureCode == null ? null
        : normalizedErrorCode(details.conflictAutomation.failureCode, "CONFLICT_AGENT_FAILED"),
      failureReason: safeMessage(details.conflictAutomation.failureReason) } } : {}) };
  const commitPolicyResidue = legacyCommitPolicyResidue(job);
  const availableActions = integrationJobAvailableActions({ ...presented, commitPolicyResidue });
  const recovery = integrationJobRecovery(presented, availableActions);
  const current = presented.plan?.items?.find(item => item.worktreeId === presented.currentWorktreeId);
  const code = [...(presented.audit ?? [])].reverse().find(entry => entry.code)?.code;
  const failure = presented.failureDiagnostic;
  const retained = failure ? [failure.message, failure.stdout, failure.stderr,
    ...(failure.causes ?? []).flatMap(cause => [`Cause code: ${cause.code}`, cause.message, cause.stdout, cause.stderr])]
    .filter(text => text && !String(presented.error ?? "").includes(text)) : [];
  const diagnosticText = presented.error ? redactInlineSecrets([
    `Job: ${job.id}`, `Status: ${job.status}`, `Phase: ${job.phase}`,
    `Final target: ${presented.plan?.orchestration ? "main" : presented.plan?.targetBranchName ?? "main"}`,
    `Current target: ${presented.plan?.targetBranchName ?? presented.plan?.mainPath ?? "unknown"}`,
    `Source: ${current?.branchName ?? current?.worktreeId ?? "unknown"}`,
    ...(failure?.worktreeId ? [`Worktree: ${failure.worktreeId}`] : []),
    ...(failure?.effectId ? [`Git operation: ${failure.effectId}`] : []),
    ...(code ? [`Error code: ${code}`] : []),
    ...(failure ? [`Retained failure: ${failure.code} at ${failure.at}`,
      `Underlying code: ${failure.rootCauseCode ?? failure.code}`,
      `Recorded target: ${failure.targetBranchName ?? failure.targetPath}`,
      `Recorded source: ${failure.sourceBranchName ?? failure.sourceWorktreeId ?? "unknown"}`,
      `Expected HEAD: ${failure.expectedHead ?? "unknown"}`, `Actual HEAD: ${failure.actualHead ?? "not reported"}`] : []),
    `\n${presented.error}`, ...(recovery?.message ? [`\nRecovery: ${recovery.message}`] : []),
    ...retained,
    `Available actions: ${availableActions.join(", ") || "none"}`,
    `Main integration: ${job.status === "completed" ? "completed" : "not confirmed complete"}`
  ].join("\n")) : null;
  const review=failure?.collisionReview;
  const page=review?.differentFiles.slice(collisionOffset,collisionOffset+100);
  const draft=review && details.collisionDraft?.fingerprint===review.fingerprint ? details.collisionDraft : null;
  const visible=new Set(page);
  const projection=review && {...review,parentEntries:undefined,differentFiles:page,offset:collisionOffset,total:review.differentFiles.length,
    selectedCount:draft?.files.length??0,draftRevision:draft?.revision??0,
    selections:Object.fromEntries((draft?.files??[]).filter(file=>visible.has(file.path)).map(file=>[file.path,file.choice]))};
  return {
    ...presented, collisionDraft:undefined, collisionDecision:undefined,
    ...(projection && {failureDiagnostic:{...failure,collisionReview:projection},collisionReview:job.status==="paused"?projection:undefined}),
    ...(presented.commitPolicyBlocker ? {commitPolicyBlocker:{...presented.commitPolicyBlocker,
      files:presented.commitPolicyBlocker.files.map(file=>({...file,supportedActions:[...MARKDOWN_COMMIT_ACTIONS]}))}} : {}),
    ...(details.graphExecution ? { graphExecution: { phase: details.graphExecution.phase, index: details.graphExecution.index,
      acceptanceSessionId: details.graphExecution.steps[details.graphExecution.index]?.kind === "acceptance"
        ? details.graphExecution.reviewedItems.find(item => item.worktreeId === details.graphExecution.steps[details.graphExecution.index].targetWorktreeId)?.associations?.find(item => item.workerSessionId === details.graphExecution.steps[details.graphExecution.index].rootWorkerSessionId)?.sessionId
          ?? details.graphExecution.steps[details.graphExecution.index].acceptanceSessionId ?? null : null,
      steps: details.graphExecution.steps.map(({ items, ...step }) => step) },
      progress: { completed: details.graphExecution.steps.filter(step => step.status === "completed").length,
        total: details.graphExecution.steps.length,
        fraction: details.graphExecution.steps.length ? details.graphExecution.steps.filter(step => step.status === "completed").length / details.graphExecution.steps.length : 1 }
    } : {}),
    ...(presented.plan?.operationType === "sync" ? {
      syncExecution: {
        runningWorktreeIds: presented.status !== "running" ? [] : presented.plan.items.filter(item => item.mergeStatus === "running").map(item => item.worktreeId),
        blockedWorktreeIds: presented.plan.items.filter(item => ["failed", "conflict","outcome_unknown"].includes(item.mergeStatus)).map(item => item.worktreeId)
      }
    } : {}),
    commitPolicyResidue,
    availableActions,
    notification: projectOperationNotification(presented),
    recovery,
    diagnosticText,
    errorSummary: presented.error?.split("\n", 1)[0]?.slice(0, 320) ?? null
  };
}

function integrationJobAvailableActions(job) {
  if (job.status === "completed") return [];
  if (job.phase === "superseded") return [];
  if (job.status === "canceled") return [];
  if (job.status === "failed") return ["cancel"];
  if (job.status === "awaiting_confirmation") return ["confirm", "cancel"];
  if (["queued", "running", "cancellation_requested", "replanning"].includes(job.status)) {
    return ["cancel"];
  }
  if (job.status !== "paused") return [];
  if (job.phase === "rollback_review") return job.rollbackConfirmation ? ["rollback", "cancel"] : ["rollback", "resume", "cancel"];
  if (job.phase === "outcome_unknown") {
    return job.plan?.operationType === "sync" ? ["cancel"] : ["retry", "cancel"];
  }
  if (job.phase === "cancellation_cleanup_failed") return job.plan?.operationType === "sync" ? ["cancel"] : ["rollback", "cancel"];
  const latestCode = [...(job.audit ?? [])].reverse().find(event => event.code)?.code;
  const failureCode = job.failureDiagnostic && job.failureDiagnostic.code === latestCode
    ? job.failureDiagnostic.rootCauseCode ?? latestCode : latestCode;
  if (job.resumeRequiresReplan) return ["retry", "cancel"];
  if (job.phase === "awaiting_integration_acceptance") return ["retry", "cancel"];
  if (job.conflictResolution?.status === "running") return ["open_agent_session", "cancel"];
  if (job.commitPolicyBlocker || legacyCommitPolicyPaths(job.error).length > 0) {
    return ["resolve_commit_policy", "cancel"];
  }
  if (job.commitPolicyResidue) return ["resolve_commit_policy_residue", "cancel"];
  const lastCode = failureCode;
  if (job.conflictResolution?.status === "ready") return ["retry", "cancel"];
  const current = (job.plan?.items ?? []).find(item => item.worktreeId === job.currentWorktreeId);
  if (job.phase === "conflict" || current?.mergeStatus === "conflict") {
    return ["resolve_conflict_with_agent", "retry", "cancel"];
  }
  return ["retry", "cancel"];
}

function integrationJobRecovery(job, availableActions) {
  if (!["paused", "canceled"].includes(job.status)) return null;
  const action = availableActions[0] ?? null;
  if (job.phase === "canceled_rolled_back") return { kind: action,
    message: "This integration was canceled and its merge targets were restored. Source Worktree commits were retained." };
  if (job.phase === "cancellation_cleanup_failed" && job.plan?.operationType === "sync") return { kind: "cancel", message: job.error };
  if (job.phase === "rollback_review" || job.phase === "cancellation_cleanup_failed") return { kind: "rollback",
    message: "Further integration steps have stopped. Review and confirm restoring this round's merge targets; source Worktree commits will be retained." };
  if (job.cleanupResult?.status === "blocked") return { kind: action,
    message: `The task stopped, but Git cleanup is blocked in ${job.cleanupResult.targetPath}. Existing edits were preserved. Review the complete error, preserve or finish those edits, then use an available recovery action.` };
  if (job.status === "canceled" && job.cleanupResult?.status === "completed") return { kind: action,
    message: "The task stopped and its current Git merge was cleared. Completed commits and conflict-resolution commits were preserved. Generate a reviewed plan to finish merging the remaining code into main." };
  const messages = {
    resolve_commit_policy: "Choose an action for every blocked Markdown file, then continue.",
    resolve_commit_policy_residue: "Resolve the Markdown Ignore changes left by the interrupted integration, then continue.",
    repreflight: "Repository state changed. Generate and review a fresh integration plan.",
    resolve_conflict_with_agent: "Resolve the preserved conflict with an Agent or manually, then retry.",
    retry: "The operation is paused and can be retried from its preserved state."
  };
  if (job.stagedTreeBlocker) {
    return {
      kind: "review_staged_tree",
      message: "Review the unsafe staged paths, correct them in the named Worktree, then revalidate and continue."
    };
  }
  return { kind: action, message: messages[action] ?? "No automatic recovery action is available." };
}

function legacyCommitPolicyResidue(job) {
  if (job?.status !== "paused") return null;
  const audit = job.details?.audit ?? job.audit ?? [];
  const decision = [...audit].reverse().find((entry) =>
    entry?.event === "commit_policy_decisions_applied"
      && entry?.resumeStage === "merge_source"
      && Array.isArray(entry.decisions)
      && entry.decisions.some((item) => item?.action === "ignore"));
  if (!decision) return null;
  const lastFailureCode = [...audit].reverse().find((entry) => entry?.code)?.code ?? null;
  const mainDirtyFailure = lastFailureCode === "CONFLICT_FALLBACK_RETRY_EXHAUSTED"
    || lastFailureCode === "MAIN_DIRTY"
    || /main gained uncommitted changes/iu.test(String(job.error ?? ""));
  if (!mainDirtyFailure) return null;
  const item = job.details?.plan?.items?.find((candidate) => candidate.worktreeId === decision.worktreeId);
  const paths = [...new Set(decision.decisions
    .filter((entry) => entry?.action === "ignore" && typeof entry.path === "string")
    .map((entry) => entry.path))].sort();
  if (paths.length === 0) return null;
  return {
    id: `commit_policy_residue:${job.id}:${decision.at}`,
    worktreeId: decision.worktreeId,
    branchName: item?.branchName ?? null,
    paths,
    supportedActions: ["keep_ignore", "track"]
  };
}

function structuredStagedTreeViolations(violations) {
  return (Array.isArray(violations) ? violations : []).flatMap((violation) => {
    if (!violation || typeof violation.path !== "string" || typeof violation.code !== "string") return [];
    return [{
      code: violation.code,
      path: violation.path,
      ...(typeof violation.mode === "string" ? { mode: violation.mode } : {}),
      ...(typeof violation.target === "string" ? { target: violation.target } : {})
    }];
  });
}

// Versioned allowlist: no paths, credentials, Git output or Provider diagnostics.
export function projectOperationNotification(job) {
  const items = (job.plan?.items ?? []).filter(item => !item.isMain && item.mergeStatus !== "not_needed");
  const failed = item => [item.mergeStatus, item.convergenceStatus].some(state => ["conflict", "failed"].includes(state));
  const completed = item => !failed(item) && (job.plan?.operationType === "converge"
    ? item.convergenceStatus === "completed"
    : ["completed", "already_integrated", "recovered"].includes(item.mergeStatus));
  const counts = { completed: items.filter(completed).length, failed: items.filter(failed).length };
  counts.pending = Math.max(0, items.length - counts.completed - counts.failed);
  const partial = counts.completed > 0 || items.some(item => ["completed", "recovered"].includes(item.commitStatus));
  return { schemaVersion: 1, id: job.id, repositoryId: job.repositoryId,
    automaticFollow: Boolean(job.automaticFollow),
    status: job.status, phase: job.phase, updatedAt: job.updatedAt,
    currentWorktreeId: job.currentWorktreeId ?? null,
    revision: job.audit?.length ?? 0, audit: [], counts,
    resultKind: job.phase === "failed" && partial ? "partial" : null,
    attentionKey: job.commitPolicyBlocker?.id ?? job.conflictResolution?.conflictKey ?? null,
    plan: { operationType: job.plan?.operationType ?? null },
    conflictAutomation: job.conflictAutomation ? { status: job.conflictAutomation.status } : null,
    conflictResolution: job.conflictResolution ? { status: job.conflictResolution.status } : null };
}

export function projectTaskDeletionNotification(operation) {
  return { schemaVersion: 1, id: operation.operationId, repositoryId: "",
    status: operation.state === "succeeded" ? "completed" : operation.state,
    phase: operation.stage, updatedAt: operation.completedAt ?? operation.startedAt ?? operation.createdAt,
    currentWorktreeId: null, revision: (operation.attempt ?? 0) * 10 + (["succeeded", "failed"].includes(operation.state) ? 2 : 1),
    audit: [], plan: { operationType: "task_delete" }, conflictAutomation: null, conflictResolution: null };
}
