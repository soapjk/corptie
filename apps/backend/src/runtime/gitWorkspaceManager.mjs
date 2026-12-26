import { RepositoryWorktreeInventory } from "./repositoryWorktreeInventory.mjs";
import { assertGitBindingCurrent, assertTaskWorktree, gitTargetError, gitWriteBinding, logicalProjectId, maintenanceBinding,
  maintenancePath, maintenanceTree, projectGitBinding, sourceGitBinding } from "./projectGitTarget.mjs";
import { gitWorktreeOperationState } from "../utils/gitWorktreeOperationState.mjs";
import { readSessionCleanupReason } from "../domain/sessionActivityPolicy.mjs";
import { availableShortWorktreePath, createGitWorktree, shortWorktreeName } from "../utils/createGitWorktree.mjs";
import { integrationOccupiesWorktree } from "../domain/worktreeIntegrationOccupancy.mjs";
import { matchesRecoveredMergeIndex } from "./integrationMergeRecovery.mjs";
import { inspectCollision, applyCollision, gitWithLiteralPaths } from "./untrackedMergeDecision.mjs";
import {isWorkspaceOutcomeUnknown,usesCurrentGitBranch} from "../application/projectWorkspaceOutcome.mjs";
import {asyncFilter} from "../utils/asyncCollections.mjs";
import { worktreeProcesses } from "../utils/worktreeProcesses.mjs";
import { isTaskDeletionUser } from "../domain/taskDeletionUser.mjs";
import { deletionDirectoryIdentity, directoryKey, inspectTaskDeletionRecovery, resumeTaskDeletionCleanup } from "./taskDeletionRecovery.mjs";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { access, lstat, stat, readdir, mkdtemp, rmdir, readFile, readlink, realpath, unlink, writeFile } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { inspectArtifactDocumentEntry } from "./artifactMarkdownCommitGate.mjs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { listGitWorktrees, createGitWorkspaceSnapshot, createScopedGitWorkspaceSnapshot, inspectGitWorkspace, inspectListedGitWorktreeFromMarker, linkedWorktreeRegistrations } from "../utils/gitWorktreeInventory.mjs";
import {
  DEFAULT_SHARED_AGENT_CONFIGURATION_PATHS
} from "./sharedAgentConfiguration.mjs";
import { stageValidatedIntegrationTree } from "./integrationStagedTreeValidator.mjs";
import { redactInlineSecrets } from "../utils/providerRawMetadata.mjs";
import { ensureRepositoryLocalState } from "./repositoryLocalStateDirectory.mjs";
import { withWorktreeOperationLock, withGitWriteResources } from "./worktreeOperationLock.mjs";
import { measureStartup } from "../utils/startupTiming.mjs";
import { migrateRepositoryGitState, ownerStatePath, readRepositoryPrivateState, publishRepositoryPrivateState } from "./repositoryPrivateState.mjs";
import { TaskWorktreeHierarchyService } from "../application/taskWorktreeHierarchyService.mjs";
import { staleRegistrationAction } from "./staleWorktreeRegistration.mjs";
import { captureIntegrationRollbackCheckpoint, inspectCheckpoint, restoreCheckpoint } from "./integrationRollbackCheckpoint.mjs";
import { classifyIntegrationRollback } from "../domain/integrationRollbackPlan.mjs";

const execFileAsync = promisify(execFile);

// Match products, not arbitrary contents of a directory called "build".
// Checkouts, source files, local configuration and repository state stay protected.
function isGeneratedCacheFile(entry) {
  if (entry.split("/").includes(".corptie")) return false;
  if (/(^|\/)__pycache__\/[^/]+\.(?:cpython|pypy)-\d+(?:\.opt-\d+)?\.pyc$/.test(entry)) return true;
  if (/(^|\/)node_modules\/\.cache\/.*\.(?:tsbuildinfo|pack|pack\.gz|pack\.br)$/.test(entry)) return true;
  if (/(^|\/)\.build\/(?:build\.db(?:-journal)?|workspace-state\.json|(?:debug|release)\.yaml)$/.test(entry)) return true;
  return /(?:^|\/)(?:\.build\/[\w-]+\/(?:debug|release)|DerivedData\/[^/]+\/(?:Build\/Intermediates\.noindex|ModuleCache\.noindex))\//.test(entry)
    && /\.(?:o|d|pcm|swiftmodule|swiftdoc|swiftdeps|swiftsourceinfo|swiftinterface|dia|indexstore|swiftconstvalues)$/.test(entry);
}

function pathContains(parent, candidate) {
  const relation = relative(resolve(parent), resolve(candidate));
  return relation === "" || (!relation.startsWith(`..${sep}`) && relation !== ".." && !isAbsolute(relation));
}

function artifactMarkdownPolicyError(error) {
  if (error?.code === "GIT_ARTIFACT_POLICY_REJECTED" && Array.isArray(error.details?.violations)) {
    return integrationGitError(error.code, error.message, { violations: error.details.violations, recoverable: false });
  }
  const output = [error?.stderr, error?.stdout, error?.message]
    .map((value) => String(value ?? "")).join("\n");
  if (!output.includes("GIT_ARTIFACT_POLICY_REJECTED")
    && !output.includes("GIT_MARKDOWN_PROMOTION_REQUIRED")) return null;
  const violations = [];
  for (const line of output.split(/\r?\n/u)) {
    const match = line.match(/^(GIT_[A-Z_]+):\s*(.*)$/u);
    if (!match || match[1] === "GIT_ARTIFACT_POLICY_REJECTED") continue;
    let path = null;
    try { path = JSON.parse(match[2]); } catch {}
    violations.push({ code: match[1], ...(typeof path === "string" && path ? { path } : {}) });
  }
  const policy = integrationGitError(
    "GIT_ARTIFACT_POLICY_REJECTED",
    "New Markdown files require a decision before integration can continue."
  );
  policy.recoverable = false;
  policy.violations = violations;
  return policy;
}

function safeRepositoryRelativePath(value) {
  const path = String(value ?? "");
  if (!path || path.startsWith("/") || path.includes("\\") || /[\0\r\n]/u.test(path)
    || path.split("/").some((part) => !part || part === "." || part === ".." || [".git",".corptie"].includes(part.normalize("NFC").toLowerCase()))) {
    throw integrationGitError("COMMIT_POLICY_PATH_INVALID", "The Markdown path is invalid.");
  }
  return path;
}

async function assertRegularRepositoryFile(root,relativePath) {
  const absolute=resolve(root,safeRepositoryRelativePath(relativePath));
  if(!pathContains(root,absolute) || !((await lstat(absolute)).isFile()) || await realpath(absolute)!==absolute)
    throw integrationGitError("COMMIT_POLICY_PATH_INVALID","The Markdown path must be a regular file inside this Worktree, without symlink components.");
  return absolute;
}

function gitignoreExactRule(path) {
  return `/${path.replace(/([!#*?\[\]\\])/gu, "\\$1").replace(/ /gu, "\\ ")}`;
}

async function canonicalFuturePath(path) {
  let cursor = resolve(path);
  const missing = [];
  while (true) {
    try {
      return resolve(await realpath(cursor), ...missing.reverse());
    } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
      if (error?.code !== "ENOENT") throw error;
      const parent = dirname(cursor);
      if (parent === cursor) throw error;
      missing.push(basename(cursor));
      cursor = parent;
    }
  }
}

export class GitWorkspaceManager {
  constructor(options) {
    this.store = options.store;
    this.directCommits = new Set();
    this.prepareCommitProtection = options.prepareCommitProtection;
    this.onDirectCommitReleased = options.onDirectCommitReleased;
    this.transitions = options.transitions;
    this.execFile = options.execFile ?? execFileAsync;
    this.inspectionConcurrency = options.inspectionConcurrency ?? 8;
    this.observePerformance = options.observePerformance ?? (() => {});
    this.createSnapshot = options.createSnapshot ?? createGitWorkspaceSnapshot;
    this.ensureCommitGate = options.ensureCommitGate ?? null;
    this.taskWorktreesRoot = options.taskWorktreesRoot ?? null;
    this.inspectionsInFlight = new Map();
    this.managementSnapshots = new Map();
    this.inventory = options.store.worktreeInventory ?? new RepositoryWorktreeInventory(() => this.store.listGitRepositories());
    this.inspectionMetrics = {
      requests: 0,
      scans: 0,
      cacheHits: 0,
      singleFlightHits: 0,
      invalidations: 0,
      reasons: new Map()
    };
  }

  async operationSnapshot(workingDirectory, input = {}) {
    const root = absolutePath(workingDirectory);
    const anchor = await inspectGitWorkspace(root, { execFile: this.execFile });
    const ids = [...new Set([input.sourceWorktreeId, input.targetWorktreeId, input.workspace?.worktreeId,
      ...(input.worktreeIds ?? [])].filter(id => id && id !== anchor.worktreeId))];
    const participants = [];
    if (ids.length) {
      const registrations = await linkedWorktreeRegistrations(anchor, new Set(ids));
      participants.push(...registrations);
    }
    for (const path of [input.targetPath, input.mainPath, input.workspace?.path]) {
      if (path && await pathExists(path)) participants.push(path);
    }
    return createScopedGitWorkspaceSnapshot(absolutePath(workingDirectory), {
      anchor, worktrees: participants, includeMain: input.includeMain !== false, execFile: this.execFile
    });
  }

  repositoryInventory(root, repositoryId, { refresh = false, force = false } = {}) {
    return this.inventory.read(root, repositoryId, {
      refresh, force, createSnapshot: this.createSnapshot,
      options: { inspectionConcurrency: this.inspectionConcurrency, execFile: this.execFile }
    });
  }

  async createWorktree(input) {
    const logical = (await this.requireLogicalRoute(input.logicalSessionId));
    if (!logical.repositoryId || !logical.activeBinding?.boundCwd) {
      throw new Error("The active session is not attached to a Git repository.");
    }
    const targetPath = absolutePath(input.targetPath);
    await assertPathMissing(targetPath);
    const snapshotBefore = await this.operationSnapshot(logical.activeBinding.boundCwd, input);
    if (snapshotBefore.repository.id !== logical.repositoryId) {
      throw new Error("The active workspace no longer belongs to the registered repository.");
    }
    if (snapshotBefore.worktrees.some((worktree) => resolve(worktree.path) === targetPath)) {
      throw new Error(`A Git worktree already exists at ${targetPath}.`);
    }
    const args = await this.resolveWorktreeCheckout(input, snapshotBefore, targetPath);
    if (args.branch || args.newBranch) await assertTaskWorktree(this.store, logical.repositoryId,
      { branchName: args.branch ?? args.newBranch });
    this.invalidateInspectionCache(logical.repositoryId, "create_worktree");
    try {
      await createGitWorktree(this.runGit.bind(this), logical.activeBinding.boundCwd, args);
    } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
      throw new Error(safeGitError(error, "git worktree add failed"));
    }
    const snapshotAfter = await this.operationSnapshot(targetPath, input);
    (await this.store.upsertGitWorkspaceSnapshot(snapshotAfter));
    const targetCanonicalPath = await realpath(targetPath);
    const created = snapshotAfter.worktrees.find((worktree) => {
      return worktree.canonicalPath === targetCanonicalPath || resolve(worktree.path) === targetPath;
    });
    if (!created || created.availability !== "available") {
      throw new Error("Git created the worktree, but Corptie could not validate its repository identity.");
    }
    await ensureRepositoryLocalState(created.canonicalPath || created.path, { scope: "worktreeLocal" });
    const sharedAgentConfiguration = null;
    let transition = null;
    if (input.switchAfterCreate !== false) {
      transition = await this.transitions.switchWorkspace({
        logicalSessionId: logical.logicalSessionId,
        targetWorktreeId: created.worktreeId,
        activeTurnId: input.activeTurnId,
        lastCompletedTurnId: input.lastCompletedTurnId,
        continuationPrompt: input.continuationPrompt,
        dynamicToolAgentId: input.dynamicToolAgentId,
        config: input.config,
        developerInstructions: input.developerInstructions
      });
    }
    return {
      repositoryId: snapshotAfter.repository.id,
      worktree: (await this.store.getGitWorktree(created.worktreeId, created.repositoryId)),
      inventoryVersion: snapshotAfter.inventoryVersion,
      sharedAgentConfiguration,
      transition
    };
  }

  async switchWorkspace(input) {
    const logical = (await this.requireLogicalRoute(input.logicalSessionId));
    if (logical.repositoryId) {
      if (input.targetWorktreeId && this.store.getWorktreeProjectId) {
        const projectId = await logicalProjectId(this.store, logical);
        const binding = await sourceGitBinding(this.store, logical.repositoryId,
          [logical.activeWorkspaceId, input.targetWorktreeId], projectId);
        if (binding && await this.store.getWorktreeProjectId(input.targetWorktreeId) !== binding.projectId) {
          throw gitTargetError("PROJECT_GIT_SCOPE_MISMATCH");
        }
      }
      this.invalidateInspectionCache(logical.repositoryId, "switch_workspace");
    }
    return this.transitions.switchWorkspace({
      ...input,
      logicalSessionId: logical.logicalSessionId
    });
  }

  async repositoryStatus(logicalSessionId) {
    const logical = (await this.requireLogicalRoute(logicalSessionId));
    if (!logical.repositoryId || !logical.activeBinding?.boundCwd) {
      throw new Error("The active session is not attached to a Git repository.");
    }
    return (await this.repositoryStatusForPath(logical.activeBinding.boundCwd, logical.repositoryId, {
      projectId: await logicalProjectId(this.store, logical),
      inspectionLevel: "session",
      activeWorkspaceId: logical.activeWorkspaceId,
      reason: "session_detail"
    }));
  }

  async sessionDetailInspection(logicalSessionId) {
    const status = await this.repositoryStatus(logicalSessionId);
    // session-level inspection already bounds the inventory to current + main.
    // Enrich only these rows; do not run full management/push inspections.
    const worktrees = await mapConcurrentOrdered(status.worktrees, this.inspectionConcurrency, async row => {
      if (row.availability !== "available") return { ...row, changedFiles: [], conflictFiles: [], operationState: null };
      const operationState = await this.integrationOperationState(row.path, row.gitDirCanonicalPath, row.statusSummary);
      const conflictFiles = operationState
        ? (await this.gitOutput(row.path, ["diff", "--name-only", "--diff-filter=U"])).split(/\r?\n/).filter(Boolean)
        : [];
      return { ...row, changedFiles: changedFilesFromPorcelain(row.statusSummary ?? ""), operationState, conflictFiles };
    });
    return { ...status, worktrees };
  }

  async workerSessionDeletionStatus(logicalSessionId, conflictJob = null) {
    const logical = (await this.requireLogicalRoute(logicalSessionId));
    if (!logical.repositoryId || !logical.activeWorkspaceId) {
      throw new Error("The active session is not attached to a Git worktree.");
    }
    return this.workerSessionDeletionStatusForWorktree(logical.repositoryId, logical.activeWorkspaceId, conflictJob,
      await logicalProjectId(this.store, logical));
  }

  async workerSessionDeletionDeliveryComparison(workerSessionId, worktree) {
    const task = (await this.store.getWorkerSession(workerSessionId));
    const binding = (await this.store.getWorkerSessionDeliveryBinding(workerSessionId));
    const parent = task?.parent_logical_session_id && (await this.store.getWorkerSessionDeliveryBinding(task.parent_logical_session_id));
    const parentTree = parent && (await this.store.getGitWorktree(parent.worktree_id, parent.repository_id));
    if (!binding || binding.worktree_id !== worktree.worktreeId || !parentTree || parent.repository_id !== binding.repository_id) {
      throw deletionSafetyError("TASK_DELIVERY_BINDING_CHANGED", "无法确认子分支与父分支的交付关系，请先修复绑定。");
    }
    await assertTaskWorktree(this.store, binding.repository_id, parentTree, task.project_id);
    const parentHead = (await this.gitOutput(parentTree.path, ["rev-parse", "--verify", "HEAD"])).trim();
    const delivered = await this.gitSucceeds(parentTree.path, ["merge-base", "--is-ancestor", worktree.headOid, parentHead]);
    const commitCount = delivered ? 0 : Number((await this.gitOutput(parentTree.path, ["rev-list", "--count", `${parentHead}..${worktree.headOid}`])).trim());
    return { target: "parent", parentWorkerSessionId: task.parent_logical_session_id, parentHeadOid: parentHead, delivered, commitCount };
  }

  async workerSessionDeletionStatusForWorktree(repositoryId, worktreeId, conflictJob = null, projectId = null) {
    const startedAt = performance.now();
    const target = (await this.store.getGitWorktree(worktreeId, repositoryId));
    if (target) await assertTaskWorktree(this.store, repositoryId, target, projectId);
    const binding = await sourceGitBinding(this.store, repositoryId, [worktreeId], projectId, conflictJob?.details?.plan?.projectGitBinding);
    // For a conflict checkout the merge destination can itself be a task branch.
    const destination = conflictJob && conflictCleanupDestination(conflictJob, worktreeId);
    const main = destination
      ? await this.store.getGitWorktree(destination.worktreeId, repositoryId)
      : maintenanceTree(await this.store.listGitWorktrees(repositoryId), binding);
    if (destination && (main?.repositoryId !== repositoryId || (destination.branchName && main.branchName !== destination.branchName))) {
      throw deletionSafetyError("CONFLICT_CLEANUP_WORKTREE_CHANGED", "原合并目标工作树或分支不可用，已保留现场。");
    }
    if (!target || target.repositoryId !== repositoryId || target.isMain || !main) {
      throw new Error("The Task Worktree or repository main Worktree is unavailable.");
    }
    const [targetPath, mainPath, status, targetHead, targetBranch, mainHead] = await Promise.all([
      realpath(target.path),
      realpath(main.path),
      this.gitOutput(target.path, ["status", "--porcelain=v1"]),
      this.gitOutput(target.path, ["rev-parse", "--verify", "HEAD"]),
      this.gitOutput(target.path, ["rev-parse", "--abbrev-ref", "HEAD"]),
      this.gitOutput(main.path, ["rev-parse", "--verify", "HEAD"])
    ]);
    if (binding && !destination && (await this.gitOutput(main.path, ["symbolic-ref", "--quiet", "HEAD"])).trim() !== `refs/heads/${binding.branchName}`) {
      throw gitTargetError("PROJECT_GIT_BINDING_UNAVAILABLE");
    }
    await assertTaskWorktree(this.store, repositoryId, { worktreeId, branchName: targetBranch.trim() }, projectId);
    const counts = await this.gitOutput(main.path, [
      "rev-list", "--left-right", "--count", `${mainHead.trim()}...${targetHead.trim()}`
    ]);
    const [behindMain, aheadOfMain] = counts.trim().split(/\s+/).map((value) => Number(value) || 0);
    const dirty = Boolean(status.trim());
    const sessions = (await asyncFilter(await this.store.listLogicalSessionsByWorkspaceId(target.worktreeId),async (session) => session.legacySessionId && Boolean(await this.store.getSession(session.legacySessionId))))
      .map((session) => ({
        logicalSessionId: session.logicalSessionId,
        sessionId: session.legacySessionId,
        title: session.sessionName,
        active: true
      }));
    const worktree = {
      ...target,
      ...(binding ? { projectGitBinding: binding } : {}),
      path: targetPath,
      canonicalPath: targetPath,
      availability: "available",
      headOid: targetHead.trim(),
      branchName: targetBranch.trim() === "HEAD" ? null : targetBranch.trim(),
      dirty,
      statusSummary: status.trimEnd(),
      diffStat: "",
      mergedIntoMain: aheadOfMain === 0,
      synchronizedWithMain: !dirty && aheadOfMain === 0 && behindMain === 0,
      aheadOfMain,
      behindMain,
      pendingIntegration: dirty || aheadOfMain > 0,
      sessions
    };
    this.observePerformance({
      operation: "workerSessionDeletionStatusForWorktree",
      repositoryId,
      worktreeId,
      totalMs: roundedMilliseconds(performance.now() - startedAt)
    });
    return {
      repositoryId,
      mainWorktreeId: main.worktreeId,
      mainPath,
      mainBranch: main.branchName,
      mainHeadOid: mainHead.trim(),
      pendingWorktreeCount: worktree.pendingIntegration ? 1 : 0,
      worktrees: [worktree]
    };
  }

  async repositoryStatusForPath(workingDirectory, expectedRepositoryId = null, options = {}) {
    const binding = expectedRepositoryId && await sourceGitBinding(this.store, expectedRepositoryId,
      [options.activeWorkspaceId], options.projectId, options.projectGitBinding);
    const bindings = options.bindings ?? (expectedRepositoryId && await this.store.listProjectGitBindings?.(expectedRepositoryId)) ?? [];
    const inspectionLevel = normalizedInspectionLevel(options.inspectionLevel, options.activeWorkspaceId);
    const repositoryKey = expectedRepositoryId || `path:${absolutePath(workingDirectory)}`;
    const cacheKey = `${repositoryKey}\0${options.readOnly ? "preview" : "live"}\0${inspectionLevel}\0${(options.worktreeIds ?? []).join(",")}\0${JSON.stringify([binding,bindings,options.integrationSourceIds])}`;
    const reason = String(options.reason || "unspecified");
    this.inspectionMetrics.requests += 1;
    this.inspectionMetrics.reasons.set(reason, (this.inspectionMetrics.reasons.get(reason) ?? 0) + 1);
    const inFlight = this.inspectionsInFlight.get(cacheKey);
    if (options.forceFresh !== true && inFlight) {
      this.inspectionMetrics.singleFlightHits += 1;
      return inFlight;
    }
    const scan = this.#scanProjectStatus(
      workingDirectory,
      expectedRepositoryId,
      { ...options, binding, bindings, inspectionLevel, reason }
    );
    this.inspectionsInFlight.set(cacheKey, scan);
    try {
      return await scan;
    } finally {
      if (this.inspectionsInFlight.get(cacheKey) === scan) this.inspectionsInFlight.delete(cacheKey);
    }
  }

  async #scanProjectStatus(workingDirectory, expectedRepositoryId, options) {
    const startedAt = performance.now();
    const snapshotStartedAt = performance.now();
    this.inspectionMetrics.scans += 1;
    const local = String(options.inspectionLevel).startsWith("session:") || Array.isArray(options.worktreeIds);
    const { binding, bindings } = options;
    const owners = new Map();
    const byProject = new Map(bindings.map(entry => [entry.projectId, entry]));
    const ownerOf = async id => {
      if (!bindings.length) return null;
      if (!owners.has(id)) owners.set(id, await this.store.getWorktreeProjectId?.(id) ?? null);
      return owners.get(id);
    };
    const participants = new Set(options.worktreeIds);
    if (binding) participants.add(binding.worktreeId);
    else if (bindings.length) {
      for (const id of options.worktreeIds ?? []) {
        const target = byProject.get(await ownerOf(id));
        if (target) participants.add(target.worktreeId);
      }
    }
    const snapshot = local
      ? await this.operationSnapshot(workingDirectory, { sourceWorktreeId: options.activeWorkspaceId, worktreeIds: [...participants] })
      : (await this.repositoryInventory(absolutePath(workingDirectory), expectedRepositoryId,
        { refresh: true, force: options.forceFresh === true })).snapshot;
    const snapshotMs = performance.now() - snapshotStartedAt;
    if (expectedRepositoryId && snapshot.repository.id !== expectedRepositoryId) {
      throw new Error("The active workspace no longer belongs to the registered repository.");
    }
    const main = maintenanceTree(snapshot.worktrees, binding);
    if (!main || main.availability !== "available") {
      throw new Error("The repository's main worktree is unavailable.");
    }
    const targets = new Map(snapshot.worktrees.map(row => [row.worktreeId, row]));
    const scoped = selectWorktreesForInspection(snapshot.worktrees, options, main.worktreeId);
    const selectedWorktrees = binding && !String(options.inspectionLevel).startsWith("session:")
      ? await asyncFilter(scoped, async row => {
        if (row.worktreeId === binding.worktreeId) return true;
        const owner = await ownerOf(row.worktreeId);
        if (owner === binding.projectId) return true;
        // Only explicitly selected integration sources may lack an owner.
        // Other operations and implicit Task dependencies keep their own scope.
        if (options.inspectionLevel === "integration" && owner === null
          && options.integrationSourceIds?.includes(row.worktreeId) && !maintenanceBinding(bindings, row)) return true;
        // The scoped snapshot can also contain the physical main checkout.
        // Reject only explicitly requested, existing participants outside the project.
        if (options.inspectionLevel === "integration" && participants.has(row.worktreeId) && row.availability === "available") {
          throw gitTargetError("PROJECT_GIT_SCOPE_MISMATCH");
        }
        return false;
      })
      : scoped;
    let managementSessions;
    if (options.inspectionLevel === "management" && this.store.listWorktreeManagementSessions) {
      managementSessions = new Map();
      const rows = await this.store.listWorktreeManagementSessions(selectedWorktrees.map(tree => tree.worktreeId));
      for (const { worktreeId, logicalSessionId, sessionId, title } of rows) {
        if (!managementSessions.has(worktreeId)) managementSessions.set(worktreeId, []);
        managementSessions.get(worktreeId).push({ logicalSessionId, sessionId, title, active: true });
      }
    }
    const worktrees = await mapConcurrentOrdered(
      selectedWorktrees,
      this.inspectionConcurrency,
      async (worktree) => {
        const protectedBy = maintenanceBinding(bindings, worktree);
        const projectId = protectedBy?.projectId ?? await ownerOf(worktree.worktreeId);
        const comparison = binding ?? byProject.get(projectId);
        const baseline = comparison ? targets.get(comparison.worktreeId) : main;
        worktree = { ...worktree, ...(projectId ? { projectId } : {}),
          ...(protectedBy ? { isProjectMaintenance: true } : {}),
          ...(comparison && projectId ? { projectGitBinding: comparison } : {}) };
        const sessions = managementSessions ? (managementSessions.get(worktree.worktreeId) ?? [])
          : (await asyncFilter(await this.store.listLogicalSessionsByWorkspaceId(worktree.worktreeId),async (session) => Boolean((await this.store.getSession(session.legacySessionId)))))
          .map((session) => ({
            logicalSessionId: session.logicalSessionId,
            sessionId: session.legacySessionId,
            title: session.sessionName,
            active: true
          }));
        if (worktree.availability !== "available") {
          return {
            ...worktree,
            state: "unavailable",
            dirty: null,
            mergedIntoMain: null,
            synchronizedWithMain: null,
            aheadOfMain: null,
            behindMain: null,
            pendingIntegration: true,
            sessions
          };
        }
        const status = await this.gitOutput(worktree.path, options.readOnly
          ? ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1"]
          : ["status", "--porcelain=v1"]);
        const dirty = Boolean(status.trim());
        const diffStat = dirty && worktree.headOid && options.includeDiffStat !== false
          ? (await this.gitOutput(worktree.path, ["diff", "--stat", "HEAD"])).trim()
          : "";
        if (!baseline || baseline.availability !== "available" || comparison &&
          (comparison.status !== "ready" || comparison.branchName !== baseline.branchName || baseline.isDetached)) {
          return { ...worktree, state: "unavailable", dirty, statusSummary: status.trimEnd(), diffStat,
            mergedIntoMain: null, synchronizedWithMain: null, aheadOfMain: null, behindMain: null,
            pendingIntegration: !protectedBy, sessions };
        }
        if (worktree.worktreeId === baseline.worktreeId) {
          return {
            ...worktree,
            state: dirty ? "mainDirty" : "main",
            dirty,
            statusSummary: status.trimEnd(),
            diffStat,
            mergedIntoMain: true,
            synchronizedWithMain: !dirty,
            aheadOfMain: 0,
            behindMain: 0,
            pendingIntegration: false,
            sessions
          };
        }
        const counts = await this.gitOutput(baseline.path, [
          "rev-list",
          "--left-right",
          "--count",
          `${baseline.headOid}...${worktree.headOid}`
        ]);
        const [behindMain, aheadOfMain] = counts.trim().split(/\s+/).map((value) => Number(value) || 0);
        const mergedIntoMain = aheadOfMain === 0;
        const pendingIntegration = dirty || !mergedIntoMain;
        const synchronizedWithMain = !dirty
          && aheadOfMain === 0
          && behindMain === 0
          && worktree.headOid === baseline.headOid;
        const state = dirty
          ? "working"
          : (mergedIntoMain ? "synced" : (behindMain > 0 ? "diverged" : "readyToMerge"));
        return {
          ...worktree,
          state,
          dirty,
          statusSummary: status.trimEnd(),
          diffStat,
          mergedIntoMain,
          synchronizedWithMain,
          aheadOfMain,
          behindMain,
          pendingIntegration,
          sessions
        };
      }
    );
    const result = {
      repositoryId: snapshot.repository.id,
      ...(binding ? { projectGitBinding: binding } : {}),
      inventoryVersion: snapshot.inventoryVersion,
      mainWorktreeId: main.worktreeId,
      mainPath: main.path,
      mainBranch: main.branchName,
      mainHeadOid: main.headOid,
      pendingWorktreeCount: worktrees.filter((worktree) => !worktree.isMain && !worktree.isProjectMaintenance && worktree.pendingIntegration).length,
      worktrees
    };
    this.observePerformance({
      operation: "repositoryStatusForPath",
      repositoryId: snapshot.repository.id,
      inspectionLevel: options.inspectionLevel,
      reason: options.reason,
      outcome: "scan",
      worktreeCount: worktrees.length,
      snapshotMs: roundedMilliseconds(snapshotMs),
      enrichmentMs: roundedMilliseconds(performance.now() - snapshotStartedAt - snapshotMs),
      totalMs: roundedMilliseconds(performance.now() - startedAt)
    });
    return result;
  }

  invalidateInspectionCache(repositoryId, reason = "git_write") {
    this.inventory.entries.delete(repositoryId);
    const prefix = `${repositoryId}\0`;
    let removed = 0;
    for (const key of this.managementSnapshots.keys()) {
      if (key.startsWith(prefix)) this.managementSnapshots.delete(key);
    }
    for (const key of this.inspectionsInFlight.keys()) {
      if (key.startsWith(prefix)) {
        this.inspectionsInFlight.delete(key);
        removed += 1;
      }
    }
    this.inspectionMetrics.invalidations += 1;
    this.observePerformance({
      operation: "repositoryStatusInspectionCache",
      repositoryId,
      reason,
      outcome: "invalidate",
      removed
    });
  }

  inspectionPerformanceSnapshot() {
    const metrics = this.inspectionMetrics;
    return {
      requests: metrics.requests,
      scans: metrics.scans,
      cacheHits: metrics.cacheHits,
      singleFlightHits: metrics.singleFlightHits,
      invalidations: metrics.invalidations,
      hitRate: metrics.requests === 0
        ? 0
        : (metrics.cacheHits + metrics.singleFlightHits) / metrics.requests,
      reasons: Object.fromEntries(metrics.reasons)
    };
  }

  async integrationInspectionForRepository(workingDirectory, expectedRepositoryId = null, options = {}) {
    const startedAt = performance.now();
    const status = await this.repositoryStatusForPath(workingDirectory, expectedRepositoryId, {
      ...(options.projectId !== undefined && {projectId:options.projectId}),
      ...(options.projectGitBinding !== undefined && {projectGitBinding:options.projectGitBinding}),
      ...(options.integrationSourceIds && { integrationSourceIds: options.integrationSourceIds }),
      includeDiffStat: false,
      inspectionLevel: "integration",
      reason: options.reason ?? "integration_preflight",
      forceFresh: options.forceFresh === true,
      cacheTtlMs: options.cacheTtlMs,
      ...(options.worktreeIds ? { worktreeIds: options.worktreeIds } : {})
    });
    const enrichmentStartedAt = performance.now();
    const worktrees = await mapConcurrentOrdered(status.worktrees, this.inspectionConcurrency, async (worktree) => {
      if (worktree.availability !== "available") {
        return { ...worktree, cleanupAction: await this.staleRegistrationCapability(worktree, workingDirectory), operationState: null, conflictFiles: [], changedFiles: [] };
      }
      const operationState = await this.integrationOperationState(worktree.path, worktree.gitDirCanonicalPath);
      const conflicts = operationState ? await this.gitOutput(worktree.path, ["diff", "--name-only", "--diff-filter=U"]) : "";
      return {
        ...worktree,
        changedFiles: changedFilesFromPorcelain(worktree.statusSummary ?? ""),
        operationState,
        conflictFiles: conflicts.split(/\r?\n/).map((value) => value.trim()).filter(Boolean)
      };
    });
    this.observePerformance({
      operation: "integrationInspectionForRepository",
      repositoryId: status.repositoryId,
      worktreeCount: worktrees.length,
      enrichmentMs: roundedMilliseconds(performance.now() - enrichmentStartedAt),
      totalMs: roundedMilliseconds(performance.now() - startedAt)
    });
    return { ...status, worktrees };
  }

  async managementInspectionForRepository(workingDirectory, expectedRepositoryId = null, options = {}) {
    const bindings = expectedRepositoryId ? await this.store.listProjectGitBindings?.(expectedRepositoryId) ?? [] : [];
    const key = `${expectedRepositoryId ?? ""}\0${absolutePath(workingDirectory)}\0${options.readOnly === true}\0${options.projectId ?? ""}`;
    const signature = JSON.stringify(bindings);
    const cached = this.managementSnapshots.get(key);
    const previous = cached?.signature === signature ? cached : null;
    const joinPending = previous?.pending && (!options.forceFresh || previous.forceFresh);
    const reusable = previous && !previous.pending && !options.forceFresh
      && Date.now() - previous.completedAt < (options.cacheTtlMs ?? 60_000);
    if (joinPending || reusable) {
      return previous.result;
    }
    const result = this.#readManagementInspection(workingDirectory, expectedRepositoryId, { ...options, bindings });
    const entry = { result, signature, pending: true, forceFresh: options.forceFresh === true, completedAt: 0 };
    this.managementSnapshots.set(key, entry);
    try {
      const snapshot = await result;
      entry.pending = false;
      entry.completedAt = Date.now();
      return snapshot;
    } catch (error) {
      if (this.managementSnapshots.get(key) === entry) this.managementSnapshots.delete(key);
      throw error;
    }
  }

  async #readManagementInspection(workingDirectory, expectedRepositoryId, options) {
    const startedAt = performance.now();
    const status = await this.repositoryStatusForPath(workingDirectory, expectedRepositoryId, {
      includeDiffStat: false,
      inspectionLevel: "management",
      projectId: options.projectId, projectGitBinding: options.projectGitBinding, bindings: options.bindings,
      readOnly: options.readOnly === true,
      reason: "worktree_management",
      forceFresh: options.forceFresh === true,
      cacheTtlMs: options.cacheTtlMs ?? 60_000
    });
    const worktrees = await mapConcurrentOrdered(status.worktrees, this.inspectionConcurrency, async (worktree) => ({
      ...worktree,
      cleanupAction: await this.staleRegistrationCapability(worktree, workingDirectory),
      changedFiles: worktree.availability === "available"
        ? changedFilesFromPorcelain(worktree.statusSummary ?? "")
        : [],
      operationState: worktree.availability === "available"
        ? await this.integrationOperationState(worktree.path, worktree.gitDirCanonicalPath)
        : null,
      conflictFiles: []
    }));
    this.observePerformance({
      operation: "managementInspectionForRepository",
      repositoryId: status.repositoryId,
      worktreeCount: worktrees.length,
      totalMs: roundedMilliseconds(performance.now() - startedAt)
    });
    return { ...status, worktrees };
  }

  integrationOperationState(path, gitDir, statusSummary) {
    return gitWorktreeOperationState(path, { gitOutput: this.gitOutput.bind(this), gitDir, statusSummary });
  }

  async recoverGitOperation(input) {
    return withWorktreeOperationLock(input.path, async () => (await this.recoverGitOperationLocked(input)));
  }

  async recoverGitOperationLocked(input) {
    const path = absolutePath(input.path);
    const requestedAction = String(input.action ?? "").trim();
    if (!["continue", "abort"].includes(requestedAction)) {
      throw integrationGitError("GIT_OPERATION_ACTION_INVALID", "Choose continue or abort for the Git operation.");
    }
    const operation = await this.integrationOperationState(path);
    if (!operation) {
      throw integrationGitError("GIT_OPERATION_NOT_FOUND", "The Git operation has already finished or was aborted.");
    }
    const expectedOperation = String(input.expectedOperation ?? "").trim();
    if (expectedOperation && operation !== expectedOperation) {
      throw integrationGitError(
        "GIT_OPERATION_CHANGED",
        `The Git operation changed from ${expectedOperation} to ${operation}. Refresh before acting.`
      );
    }
    const headBefore = (await this.gitOutput(path, ["rev-parse", "--verify", "HEAD"])).trim();
    const expectedHead = String(input.expectedHead ?? "").trim();
    if (expectedHead && headBefore !== expectedHead) {
      throw integrationGitError("GIT_OPERATION_CHANGED", "HEAD changed after this Git operation was displayed. Refresh before acting.");
    }
    const conflicts = (await this.gitOutput(path, ["diff", "--name-only", "--diff-filter=U"]))
      .split(/\r?\n/u).map((value) => value.trim()).filter(Boolean);
    if (requestedAction === "continue" && conflicts.length > 0) {
      const error = integrationGitError(
        "GIT_OPERATION_HAS_CONFLICTS",
        `Resolve and stage the remaining conflicts before continuing: ${conflicts.join(", ")}`
      );
      error.conflictFiles = conflicts;
      throw error;
    }
    if (!["merge", "rebase", "am", "cherry_pick", "revert"].includes(operation)) {
      throw integrationGitError("GIT_OPERATION_MANUAL_RECOVERY_REQUIRED", `Resolve the ${operation} state in Git before continuing.`);
    }
    const command = operation === "cherry_pick" ? "cherry-pick" : operation;
    if (requestedAction === "continue") await this.ensureCommitGate?.(path);
    const repositoryId = input.repositoryId ?? (await this.#repositoryIdForPath(path));
    await assertGitBindingCurrent(this.store, input.projectGitBinding);
    if (repositoryId) this.invalidateInspectionCache(repositoryId, `git_${operation}_${requestedAction}`);
    try {
      await this.execFile("git", ["-C", path, command, `--${requestedAction}`], {
        encoding: "utf8",
        maxBuffer: 4 * 1024 * 1024,
        env: { ...process.env, GIT_EDITOR: "true", GIT_SEQUENCE_EDITOR: "true" }
      });
    } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
      throw integrationGitError(
        requestedAction === "continue" ? "GIT_OPERATION_CONTINUE_FAILED" : "GIT_OPERATION_ABORT_FAILED",
        safeGitError(error, `Could not ${requestedAction} the ${operation} operation`)
      );
    } finally {
      if (repositoryId) this.invalidateInspectionCache(repositoryId, `git_${operation}_${requestedAction}_completed`);
    }
    return {
      action: requestedAction,
      operation,
      headBefore,
      headAfter: (await this.gitOutput(path, ["rev-parse", "--verify", "HEAD"])).trim(),
      remainingOperation: await this.integrationOperationState(path)
    };
  }

  async commitIntegrationChanges(input) {
    await this.store.assertStandaloneWorktreeMutation?.({paths:[input.path],jobId:input.jobId});
    const legacyHookRepair = await this.repairLegacyArtifactHookPollution(input.path);
    const currentHead = (await this.gitOutput(input.path, ["rev-parse", "--verify", "HEAD"])).trim();
    const marker = `Corptie-Integration-Job: ${input.jobId}`;
    if (currentHead !== input.expectedHead) {
      const body = await this.gitOutput(input.path, ["show", "-s", "--format=%B", "HEAD"]);
      if (body.includes(marker) && !legacyHookRepair.repaired) {
        return { committed: true, recovered: true, headOid: currentHead };
      }
      if (!(body.includes(marker) && legacyHookRepair.repaired)) {
        throw integrationGitError("WORKTREE_HEAD_CHANGED", "The Worktree HEAD changed after confirmation.");
      }
    }
    const operationState = await this.integrationOperationState(input.path);
    if (operationState) {
      throw integrationGitError("GIT_OPERATION_IN_PROGRESS", `The Worktree has an existing ${operationState} operation.`);
    }
    const status = (await this.gitOutput(input.path, ["status", "--porcelain=v1"])).trim();
    if (!status) return { committed: false, recovered: false, headOid: currentHead };
    if (!legacyHookRepair.repaired && input.expectedStatusSummary != null && status !== input.expectedStatusSummary.trim()) {
      throw integrationGitError("WORKTREE_CHANGES_CHANGED", "The uncommitted changes changed after confirmation.");
    }
    try {
      if (typeof input.prepare === "function") await input.prepare();
      await assertGitBindingCurrent(this.store, gitWriteBinding.getStore());
      await stageValidatedIntegrationTree({ cwd: input.path, execFile: this.execFile });
      await this.runGit(input.path, ["commit", "-m", input.commitMessage, "-m", marker]);
    } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
      const policyError = artifactMarkdownPolicyError(error);
      if (policyError) throw policyError;
      if (["INTEGRATION_STAGED_TREE_REJECTED", "INTEGRATION_INDEX_CHANGED"].includes(error?.code)) throw error;
      throw integrationGitError("WORKTREE_COMMIT_FAILED", safeGitError(error, "Could not commit Worktree changes"));
    }
    const headOid = (await this.gitOutput(input.path, ["rev-parse", "--verify", "HEAD"])).trim();
    return { committed: true, recovered: false, headOid, legacyHookPollutionRepaired: legacyHookRepair.repaired };
  }

  directCommitOwner(repositoryId, treeIds, ref = null) {
    const trees = new Set(treeIds);
    for (const owner of this.directCommits.values()) {
      if (owner.repositoryId === repositoryId && (trees.has(owner.worktreeId) || (ref && ref === owner.ref))) return owner;
    }
    return null;
  }

  assertDirectCommitAvailable(repositoryId, treeIds, ref = null) {
    const owner = this.directCommitOwner(repositoryId, treeIds, ref);
    if (owner) throw integrationGitError("REPOSITORY_BUSY",
      `工作树 ${owner.worktreeId} 正在执行提交 ${owner.operationId}。`, {waitingForDirectCommit:true, blockingOperationId:owner.operationId, commitOwner:{...owner}});
  }

  acquireDirectCommit({repositoryId, worktreeId, ref, operationId, sessionId}) {
    this.assertDirectCommitAvailable(repositoryId, [worktreeId], ref);
    const integration = this.integrationExecutionOwner?.(worktreeId);
    if (integration) throw integrationGitError("REPOSITORY_BUSY", `工作树 ${worktreeId} 由 Git 作业 ${integration} 占用。`);
    const owner = {repositoryId, worktreeId, ref, operationId:operationId ?? randomUUID(), sessionId};
    this.directCommits.add(owner);
    return owner;
  }

  releaseDirectCommit(owner) {
    if (this.directCommits.delete(owner)) this.onDirectCommitReleased?.(owner.repositoryId, owner.worktreeId);
  }

  // Native human acceptance prepares only its exact child. This is a separate
  // hierarchy operation, not an escape hatch in standalone Git mutation APIs.
  async prepareChildDeliveryCommit(input) {
    const ref = (await this.gitOutput(input.path, ["rev-parse","--symbolic-full-name","HEAD"])).trim();
    await assertTaskWorktree(this.store, input.repositoryId, {
      worktreeId: input.worktreeId, branchName: ref.replace(/^refs\/heads\//, "")
    });
    const owner = this.acquireDirectCommit({...input, ref:ref.startsWith("refs/") ? ref : null});
    try {
      const assertScope=async()=>{ await input.revalidate(); return (await this.store.assertChildDeliveryCommitScope({reclaiming:input.reclaiming === true,workerSessionId:input.workerSessionId,parentWorkerSessionId:input.parentWorkerSessionId,worktreeId:input.worktreeId,repositoryId:input.repositoryId,bindingRevision:input.bindingRevision,path:input.path,operationId:input.operationId})); };
      await assertScope();
      if(await this.integrationOperationState(input.path)) throw integrationGitError("GIT_OPERATION_IN_PROGRESS","Finish the existing Git operation first.");
      let before;
      if (input.reclaiming) {
        await input.prepareProtection(input.path);
        await assertScope();
        await stageValidatedIntegrationTree({
          cwd: input.path, execFile: this.execFile, verifyPromotion: input.verifyPromotion ?? (async () => false)
        });
      } else {
        before=await this.inspectWorktreeCommitPolicy({path:input.path,repositoryId:input.repositoryId,verifyPromotion:input.verifyPromotion});
        if (before.files.length || before.violations.length) {
          const violations = [...before.files, ...before.violations];
          const examples = violations.slice(0, 3).map(({ path, code }) => path ? `${path} (${code})` : code);
          throw integrationGitError("GIT_ARTIFACT_POLICY_REJECTED",
            `有 ${violations.length} 项未通过 Worktree 提交检查：${examples.join("、")}。请在子工作树处理后继续交付。`, { violations });
        }
        await input.prepareProtection(input.path);
        const after=await this.inspectWorktreeCommitPolicy({path:input.path,repositoryId:input.repositoryId,verifyPromotion:input.verifyPromotion});
        if(after.state!==before.state) throw integrationGitError("COMMIT_REVIEW_CHANGED","The child files changed during preparation.");
        await assertScope();
        await stageValidatedIntegrationTree({cwd:input.path,execFile:this.execFile});
        await assertScope();
        const staged=await this.inspectWorktreeCommitPolicy({path:input.path,repositoryId:input.repositoryId,verifyPromotion:input.verifyPromotion});
        if(staged.files.length || staged.violations.length || staged.contentState!==before.contentState) {
          throw integrationGitError("COMMIT_REVIEW_CHANGED","Files changed while staging; review the child again. No commit was created.");
        }
      }
      await input.prepareProtection(input.path);
      await assertScope();
      if(!input.reclaiming && (await this.gitOutput(input.path,["rev-parse","HEAD"])).trim()!==before.headOid) throw integrationGitError("WORKTREE_HEAD_CHANGED","The child HEAD changed during preparation.");
      if (input.reclaiming && await this.gitSucceeds(input.path, ["diff", "--cached", "--quiet", "HEAD", "--"])) {
        return {headOid: (await this.gitOutput(input.path, ["rev-parse", "HEAD"])).trim()};
      }
      await this.runGit(input.path,["commit","-m",`Corptie: prepare accepted child ${input.workerSessionId}`]);
      return {headOid:(await this.gitOutput(input.path,["rev-parse","HEAD"])).trim()};
    } finally { this.releaseDirectCommit(owner); }
  }

  async repairLegacyArtifactHookPollution(path) {
    const head = (await this.gitOutput(path, ["rev-parse", "--verify", "HEAD"])).trim();
    const introduction = (await this.gitOutput(path, [
      "log", "--diff-filter=A", "-n", "1", "--format=%H", "--", "corptie-artifact-hooks"
    ])).trim();
    if (!introduction) return { repaired: false };
    const parents = (await this.gitOutput(path, ["show", "-s", "--format=%P", introduction])).trim().split(/\s+/u).filter(Boolean);
    if (parents.length !== 1) return { repaired: false };
    const parent = parents[0];
    const body = await this.gitOutput(path, ["show", "-s", "--format=%B", introduction]);
    if (!body.startsWith("Corptie: preserve changes in ") || !body.includes("Corptie-Integration-Job:")) {
      return { repaired: false };
    }
    const entry = (await this.gitOutput(path, ["ls-tree", head, "--", "corptie-artifact-hooks"])).trim();
    const match = entry.match(/^160000\s+commit\s+([0-9a-f]{40})\tcorptie-artifact-hooks$/u);
    if (!match || match[1] !== parent) return { repaired: false };
    if (await this.gitSucceeds(path, ["cat-file", "-e", `${parent}:corptie-artifact-hooks`])
      || await this.gitSucceeds(path, ["cat-file", "-e", `${parent}:info/exclude`])) {
      return { repaired: false };
    }
    const gitmodules = await this.gitOutput(path, ["show", `${head}:.gitmodules`]).catch(() => "");
    if ([...gitmodules.matchAll(/^\s*path\s*=\s*(.+?)\s*$/gmu)]
      .some((match) => match[1] === "corptie-artifact-hooks")) return { repaired: false };
    const exclude = await this.gitOutput(path, ["show", `${head}:info/exclude`]).catch(() => null);
    if (exclude !== "/.corptie/\n") return { repaired: false };
    await this.runGit(path, ["rm", "--force", "--", "corptie-artifact-hooks", "info/exclude"]);
    return {
      repaired: true,
      paths: ["corptie-artifact-hooks", "info/exclude"],
      proof: { introductionCommit: introduction, gitlinkTarget: match[1], expectedParent: parent }
    };
  }

  async ignoreIntegrationMarkdownFile(input) {
    const repositoryRoot = await realpath((await this.gitOutput(input.path, ["rev-parse", "--show-toplevel"])).trim());
    const relativePath = safeRepositoryRelativePath(input.relativePath);
    const absolute = resolve(repositoryRoot, relativePath);
    if (!pathContains(repositoryRoot, absolute)) {
      throw integrationGitError("COMMIT_POLICY_PATH_INVALID", "The Markdown path is outside the repository.");
    }
    await assertRegularRepositoryFile(repositoryRoot,relativePath);
    const bytes = await readFile(absolute);
    const contentHash = createHash("sha256").update(bytes).digest("hex");
    if (contentHash !== input.expectedContentHash) {
      throw integrationGitError("COMMIT_POLICY_FILE_CHANGED", `${relativePath} changed after the decision panel was opened.`);
    }
    const tracked = await this.gitSucceeds(repositoryRoot, ["cat-file", "-e", `HEAD:${relativePath}`]);
    if (tracked && !await this.#allowsTrackedMergePolicyDecision(input, ["ignore"])) {
      throw integrationGitError("COMMIT_POLICY_FILE_TRACKED", `${relativePath} 已被 Git 跟踪，当前计划不允许忽略此文件。`, { statusCode: 409 });
    }
    const ignorePath = resolve(repositoryRoot, ".gitignore");
    try {await assertRegularRepositoryFile(repositoryRoot,".gitignore");} catch(error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;if(error.code!=="ENOENT") throw error;}
    let current = "";
    try { current = await readFile(ignorePath, "utf8"); }
    catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error; if (error?.code !== "ENOENT") throw error; }
    if(Object.hasOwn(input,"expectedIgnoreContentHash") && input.expectedIgnoreContentHash!==
      (await lstat(ignorePath).catch(error=>{if(error.code!=="ENOENT")throw error;return null;}) ? createHash("sha256").update(current).digest("hex") : null))
      throw integrationGitError("COMMIT_REVIEW_CHANGED",".gitignore changed after review.");
    const rule = gitignoreExactRule(relativePath);
    const existing = new Set(current.split(/\r?\n/u));
    if (!existing.has(rule)) {
      const separator = current && !current.endsWith("\n") ? "\n" : "";
      await writeFile(ignorePath, `${current}${separator}${rule}\n`, "utf8");
    }
    if (tracked) await this.runGit(repositoryRoot, ["rm", "--cached", "--", `:(literal)${relativePath}`]);
    else if(await this.gitSucceeds(repositoryRoot,["ls-files","--error-unmatch","--",relativePath])) {
      if(await this.gitSucceeds(repositoryRoot,["rev-parse","--verify","HEAD"])) await this.runGit(repositoryRoot,["reset","--quiet","HEAD","--",relativePath]);
      else await this.runGit(repositoryRoot,["rm","--cached","--",relativePath]);
    }
    // The ignore rule is part of the user's integration decision. Stage it
    // immediately so a resumed merge cannot commit the source changes while
    // leaving its policy side effect behind as a dirty main Worktree.
    await this.runGit(repositoryRoot, ["add", "--", ".gitignore"]);
    this.invalidateInspectionCache(input.repositoryId, "commit_policy_ignore");
    return { relativePath, contentHash, ignoreRule: rule };
  }

  async deleteIntegrationMarkdownFile(input) {
    return withWorktreeOperationLock(input.path, () => this.#deleteIntegrationMarkdownFileLocked(input));
  }

  async #deleteIntegrationMarkdownFileLocked(input) {
    const repositoryRoot = await realpath((await this.gitOutput(input.path, ["rev-parse", "--show-toplevel"])).trim());
    const relativePath = safeRepositoryRelativePath(input.relativePath);
    const absolute = resolve(repositoryRoot, relativePath);
    if (!pathContains(repositoryRoot, absolute)) {
      throw integrationGitError("COMMIT_POLICY_PATH_INVALID", "The Markdown path is outside the repository.");
    }
    await assertRegularRepositoryFile(repositoryRoot,relativePath);
    const bytes = await readFile(absolute);
    const contentHash = createHash("sha256").update(bytes).digest("hex");
    if (contentHash !== input.expectedContentHash) {
      throw integrationGitError("COMMIT_POLICY_FILE_CHANGED", `${relativePath} changed after the decision panel was opened.`, { statusCode: 409 });
    }
    const tracked = await this.gitSucceeds(repositoryRoot, ["cat-file", "-e", `HEAD:${relativePath}`]);
    if (tracked && !await this.#allowsTrackedMergePolicyDecision(input, ["delete", "artifact"])) {
      throw integrationGitError("COMMIT_POLICY_FILE_TRACKED", `${relativePath} 已被 Git 跟踪，当前计划不允许删除此文件。`, { statusCode: 409 });
    }
    const pathspec = `:(literal)${relativePath}`;
    if (tracked) await this.runGit(repositoryRoot, ["rm", "--", pathspec]);
    else {
      if (await this.gitSucceeds(repositoryRoot, ["ls-files", "--error-unmatch", "--", pathspec])) {
        if (await this.gitSucceeds(repositoryRoot, ["rev-parse", "--verify", "HEAD"])) {
          await this.runGit(repositoryRoot, ["reset", "--quiet", "HEAD", "--", pathspec]);
        } else await this.runGit(repositoryRoot, ["rm", "--cached", "--", pathspec]);
      }
      await unlink(absolute);
    }
    this.invalidateInspectionCache(input.repositoryId, "commit_policy_delete");
    return { relativePath, contentHash, deleted: true };
  }

  async #allowsTrackedMergePolicyDecision(input, actions) {
    if (!input.jobId || !input.blockerId) return false;
    const job = await this.store.getWorktreeIntegrationJob?.(input.jobId);
    const blocker = job?.details?.commitPolicyBlocker;
    const plan = job?.details?.plan;
    if (!plan || job.status !== "paused" || job.phase !== "awaiting_commit_policy_resolution"
      || job.repositoryId !== input.repositoryId || plan.repositoryId !== job.repositoryId
      || blocker?.id !== input.blockerId || blocker.resumeStage !== "merge_source"
      || !blocker.files.some(file => !file.appliedAction && file.path === input.relativePath && file.contentHash === input.expectedContentHash)
      || !actions.some(action => input.decisionId === `${job.id}:${blocker.id}:${blocker.version}:${input.relativePath}:${action}`)) return false;

    const source = plan.items.find(item => item.worktreeId === blocker.worktreeId);
    const targetId = plan.targetWorktreeId;
    const binding = plan.projectGitBinding;
    if (!source || source.isMain || source.isTarget || source.actualIsMain || source.resolutionHead
      || !targetId || targetId === source.worktreeId || targetId !== plan.mainWorktreeId
      || (binding && binding.worktreeId !== targetId)
      || !plan.sourceWorktreeIds?.includes(source.worktreeId)
      || (blocker.decisionPath ?? source.path) !== source.path
      || await realpath(source.path) !== await realpath(input.path)) return false;

    // Removing a source file requires an explicit merge decision, even when
    // neither checkout has an Artifact owner.
    const graph = plan.orchestration;
    if (graph) {
      const state = job.details.graphExecution;
      const step = state?.steps[state.index];
      const selected = graph.requestedWorktreeIds?.includes(source.worktreeId);
      const parent = graph.groups?.some(group => group.parentWorktreeId === source.worktreeId);
      if (!step || step.id !== state.activeStepId || step.targetWorktreeId !== targetId || targetId !== graph.mainWorktreeId
        || !step.sourceWorktreeIds.includes(source.worktreeId)
        || !(step.kind === "promote_parent" || (step.kind === "merge" && (selected || parent)))) return false;
    } else {
      if (plan.operationType !== "merge" || plan.taskScope || job.details.graphExecution) return false;
      await this.store.assertStandaloneWorktreeMutation({ worktreeIds: [source.worktreeId, targetId] });
    }
    await sourceGitBinding(this.store, job.repositoryId, [source.worktreeId, targetId], binding?.projectId, binding ?? null);
    await assertTaskWorktree(this.store, job.repositoryId, source, binding?.projectId);
    await this.#integrationMarkdownRoot({ path: input.path, repositoryId: job.repositoryId, source });
    return true;
  }

  async resolveIntegrationMarkdownResidue(input) {
    const repositoryRoot = await realpath((await this.gitOutput(input.path, ["rev-parse", "--show-toplevel"])).trim());
    const ignorePath = resolve(repositoryRoot, ".gitignore");
    const statusBefore = (await this.gitOutput(repositoryRoot, ["status", "--porcelain=v1"])).trim();
    const changedBefore = changedFilesFromPorcelain(statusBefore);
    if (changedBefore.some((path) => path !== ".gitignore")) {
      throw integrationGitError(
        "COMMIT_POLICY_RESIDUE_STATE_CHANGED",
        "main contains changes other than the recorded Markdown Ignore residue. Review it before recovery."
      );
    }
    let current = "";
    try { current = await readFile(ignorePath, "utf8"); }
    catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error; if (error?.code !== "ENOENT") throw error; }
    let lines = current.split(/\r?\n/u);
    const decisions = [];
    for (const entry of input.decisions ?? []) {
      const relativePath = safeRepositoryRelativePath(entry.relativePath);
      const rule = gitignoreExactRule(relativePath);
      if (!lines.includes(rule)) {
        throw integrationGitError(
          "COMMIT_POLICY_RESIDUE_NOT_FOUND",
          `${relativePath} no longer has the recorded Ignore rule.`
        );
      }
      const action = String(entry.action ?? "");
      let contentHash = null;
      if (action === "track") {
        const absolute = resolve(repositoryRoot, relativePath);
        if (!pathContains(repositoryRoot, absolute)) {
          throw integrationGitError("COMMIT_POLICY_PATH_INVALID", "The Markdown path is outside the repository.");
        }
        const bytes = await readFile(absolute);
        contentHash = createHash("sha256").update(bytes).digest("hex");
        if (entry.expectedContentHash && entry.expectedContentHash !== contentHash) {
          throw integrationGitError(
            "COMMIT_POLICY_FILE_CHANGED",
            `${relativePath} changed after the recovery decision was presented.`
          );
        }
      } else if (action !== "keep_ignore") {
        throw integrationGitError("COMMIT_POLICY_RESIDUE_ACTION_UNSUPPORTED", `Unsupported residue action: ${action || "missing"}.`);
      }
      decisions.push({ relativePath, rule, action, contentHash });
    }
    for (const decision of decisions) {
      if (decision.action !== "track") continue;
      lines = lines.filter((line) => line !== decision.rule);
    }
    const next = lines.join("\n").replace(/\n+$/u, "");
    await writeFile(ignorePath, next ? `${next}\n` : "", "utf8");
    await this.runGit(repositoryRoot, ["add", "--", ".gitignore"]);
    for (const decision of decisions) {
      if (decision.action === "track") {
        await this.runGit(repositoryRoot, ["add", "-f", "--", decision.relativePath]);
      }
    }
    const headOid = (await this.gitOutput(repositoryRoot, ["rev-parse", "--verify", "HEAD"])).trim();
    const statusSummary = (await this.gitOutput(repositoryRoot, ["status", "--porcelain=v1"])).trim();
    this.invalidateInspectionCache(input.repositoryId, "commit_policy_residue_resolution");
    return { repositoryRoot, decisions, headOid, statusSummary };
  }

  async readIntegrationMarkdownFile(input) {
    const repositoryRoot = await realpath((await this.gitOutput(input.path, ["rev-parse", "--show-toplevel"])).trim());
    const relativePath = safeRepositoryRelativePath(input.relativePath);
    const absolute = resolve(repositoryRoot, relativePath);
    if (!pathContains(repositoryRoot, absolute)) {
      throw integrationGitError("COMMIT_POLICY_PATH_INVALID", "The Markdown path is outside the repository.");
    }
    await assertRegularRepositoryFile(repositoryRoot,relativePath);
    const content = await readFile(absolute);
    const contentHash = createHash("sha256").update(content).digest("hex");
    if (contentHash !== input.expectedContentHash) {
      throw integrationGitError("COMMIT_POLICY_FILE_CHANGED", `${relativePath} changed after the decision panel was opened.`);
    }
    return { repositoryRoot, relativePath, content, contentHash, byteLength: content.byteLength };
  }

  async #integrationMarkdownRoot({ path, repositoryId, source }) {
    const identity = await inspectGitWorkspace(path, { execFile: this.execFile });
    if (repositoryId && identity.repositoryId !== repositoryId) throw gitTargetError("PROJECT_GIT_SCOPE_MISMATCH");
    if (source) {
      const [branch, head] = await Promise.all([
        this.gitOptionalOutput(path, ["symbolic-ref", "--quiet", "HEAD"]),
        this.gitOutput(path, ["rev-parse", "--verify", "HEAD"])
      ]);
      if (identity.worktreeId !== source.worktreeId || branch !== `refs/heads/${source.branchName}`
        || head.trim() !== (source.commitHead ?? source.sourceHeadBefore)) throw gitTargetError("WORKTREE_HEAD_CHANGED");
    }
    return identity.canonicalPath;
  }

  async inspectIntegrationMarkdownFiles(input) {
    const repositoryRoot = await this.#integrationMarkdownRoot(input);
    if (input.mergeFiles) {
      // A merge-stage recommit stages the whole source tree. Only the staged
      // effects of decisions already recorded by this job may be present.
      const allowed = new Set();
      for (const file of input.mergeFiles) {
        if (["delete", "artifact", "ignore"].includes(file.appliedAction)) allowed.add(`D  ${file.path}`);
        if (file.appliedAction === "ignore") {
          allowed.add("A  .gitignore");
          allowed.add("M  .gitignore");
        }
      }
      const status = await this.gitOutput(repositoryRoot, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=normal"]);
      if (status.split("\0").some(entry => entry && !allowed.has(entry))) {
        throw integrationGitError("WORKTREE_CHANGES_CHANGED", "来源工作树有其他改动，请先核对改动再继续处理 Markdown。", { statusCode: 409 });
      }
    }
    const files = [];
    for (const value of input.relativePaths ?? []) {
      const relativePath = safeRepositoryRelativePath(value);
      const absolute = resolve(repositoryRoot, relativePath);
      if (!pathContains(repositoryRoot, absolute)) continue;
      await assertRegularRepositoryFile(repositoryRoot,relativePath);
      const bytes = await readFile(absolute);
      files.push({
        path: relativePath,
        contentHash: createHash("sha256").update(bytes).digest("hex"),
        byteLength: bytes.byteLength
      });
    }
    return files;
  }

  async inspectWorktreeCommitPolicy({path,repositoryId,verifyPromotion=async()=>false}) {
    const root=await realpath(path);
    if((await realpath((await this.gitOutput(root,["rev-parse","--show-toplevel"])).trim()))!==root)
      throw integrationGitError("COMMIT_POLICY_PATH_INVALID","Expected the exact Worktree root.");
    if(repositoryId) {
      const repository=(await this.store.getGitRepository(repositoryId));
      const common=await realpath(resolve(root,(await this.gitOutput(root,["rev-parse","--git-common-dir"])).trim()));
      if(!repository || common!==await realpath(repository.commonGitDirCanonicalPath))
        throw integrationGitError("COMMIT_REVIEW_SCOPE_MISMATCH","The Worktree no longer belongs to the reviewed repository.");
    }
    const headOid=await this.gitSucceeds(root,["rev-parse","--verify","HEAD"]) ? (await this.gitOutput(root,["rev-parse","--verify","HEAD"])).trim() : null;
    const headRef=(await this.gitOutput(root,["symbolic-ref","--quiet","HEAD"]).catch(()=>"")).trim();
    const status=await this.gitOutput(root,["status","--porcelain=v1","-z","--untracked-files=all"]);
    const index=await this.gitOutput(root,["ls-files","--stage","-z"]);
    const headPaths=new Set(headOid ? (await this.gitOutput(root,["ls-tree","-r","--name-only","-z",headOid])).split("\0").filter(Boolean) : []);
    const changed=(await this.gitOutput(root,headOid ? ["diff","--name-only","-z",headOid,"--"] : ["ls-files","--cached","-z"])).split("\0").filter(Boolean);
    const untracked=(await this.gitOutput(root,["ls-files","--others","--exclude-standard","-z"])).split("\0").filter(Boolean);
    // git collapses nested repositories and other opaque directories into one
    // trailing-slash entry (e.g. `.worktrees/leftover/`). Such an entry is not
    // a committable file of this Worktree and cannot pass the repository-relative
    // file-path contract, so it must not fail the whole commit-policy review.
    // Real untracked files under a plain directory are still listed individually.
    const paths=[...new Set([...changed,...untracked])].filter(value=>value && !value.endsWith("/")).sort();
    const files=[],violations=[],versions=[];
    for(const value of paths) {
      const relativePath=safeRepositoryRelativePath(value),absolute=resolve(root,relativePath);
      let stat;
      try {stat=await lstat(absolute);} catch(error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;if(error.code!=="ENOENT")throw error;versions.push([relativePath,"deleted"]);continue;}
      const mode=stat.isSymbolicLink() ? "120000" : stat.isFile() ? (stat.mode & 0o111 ? "100755" : "100644") : "160000";
      let contentHash=null;
      if(stat.isFile()) {
        if(await realpath(absolute)!==absolute) throw integrationGitError("COMMIT_POLICY_PATH_INVALID",`${relativePath} has symlink path components.`);
        const digest=createHash("sha256");
        for await(const chunk of createReadStream(absolute)) digest.update(chunk);
        contentHash=digest.digest("hex");
      }
      versions.push([relativePath,mode,contentHash ?? stat.mtimeMs]);
      const result=await inspectArtifactDocumentEntry({path:relativePath,mode,repositoryPath:root,headPaths,readBytes:()=>readFile(absolute)},verifyPromotion);
      if(result?.violation) {
        if(result.violation.code==="GIT_MARKDOWN_PROMOTION_REQUIRED") files.push({...result.violation,contentHash:result.contentHash,byteLength:result.byteLength,supportedActions:["ignore","delete","artifact","track"]});
        else violations.push(result.violation);
      }
    }
    if(status!==await this.gitOutput(root,["status","--porcelain=v1","-z","--untracked-files=all"]) || index!==await this.gitOutput(root,["ls-files","--stage","-z"]))
      throw integrationGitError("COMMIT_REVIEW_CHANGED","The Worktree changed during review. Review again.");
    let ignoreContentHash=null;
    try {await assertRegularRepositoryFile(root,".gitignore");ignoreContentHash=createHash("sha256").update(await readFile(resolve(root,".gitignore"))).digest("hex");}
    catch(error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;if(error.code!=="ENOENT")throw error;}
    return {repositoryRoot:root,headOid,headRef,files,violations,versions,indexEntries:index.split("\0").filter(Boolean),ignoreContentHash,
      contentState:createHash("sha256").update(JSON.stringify([headOid,headRef,versions])).digest("hex"),
      state:createHash("sha256").update(JSON.stringify([headOid,headRef,status,index,versions,ignoreContentHash])).digest("hex")};
  }

  // Compare against the reviewed incoming tree before stashing any parent edits.
  // Stage only the pinned incoming blobs. Git still owns the worktree update
  // and its normal protection of local modifications during the merge.
  async collisionFingerprint(path, review, head) {
    if (!review.fingerprint || review.total > review.differentFiles.length) return null;
    try {
      const result = await inspectCollision(this, path, review.source, head, review.differentFiles);
      return result?.fingerprint ?? "path-type-changed";
    } catch (error) {
      if (error.code === "ENOENT") return "path-removed";
      throw error;
    }
  }

  async prepareUntrackedMergeFiles(path, source, targetHead, {resultTree = false} = {}) {
    const added = (await this.gitOutput(path, ["diff", "--raw", "--no-abbrev", "--no-renames", "--diff-filter=A", "-z", targetHead, source])).split("\0");
    if (added.length < 2) return;
    // A file deleted only on the target still exists in the source tree, but
    // the merge will not reintroduce it when the source has not changed it.
    const base = resultTree ? targetHead : (await this.gitOutput(path, ["merge-base",targetHead,source])).trim();
    const sourceChanges = base === targetHead ? null : new Set(
      (await this.gitOutput(path, ["diff","--name-only","--no-renames","-z",base,source])).split("\0")
    );
    const tracked = new Set((await this.gitOutput(path, ["ls-files", "--cached", "-z"])).split("\0"));
    const root = await realpath(path);
    const identical = [], different = [], regular = [];
    for (let i = 0; i + 1 < added.length; i += 2) {
      const name = added[i + 1];
      if (tracked.has(name) || (sourceChanges && !sourceChanges.has(name))) continue;
      const [, mode, , oid] = added[i].split(" ");
      const absolute = resolve(root,name);
      let file;
      try {
        if (await realpath(dirname(absolute)) !== dirname(absolute)) { different.push(name); continue; }
        file = await lstat(absolute);
      } catch (error) {
        if (error.code === "ENOENT") continue;
        if (error.code === "ENOTDIR") { different.push(name); continue; }
        throw error;
      }
      // Git can replace an ignored leaf link with the incoming tracked file
      // without following the link or modifying its destination.
      if (file.isSymbolicLink() && (mode === "100644" || mode === "100755")
          && await this.gitSucceeds(path, ["check-ignore", "-q", "--", name])) continue;
      if (file.isSymbolicLink() && mode === "120000") {
        const link = await readlink(absolute, {encoding:"buffer"});
        const hash = createHash(oid.length === 64 ? "sha256" : "sha1").update(`blob ${link.length}\0`).update(link).digest("hex");
        (hash === oid ? identical : different).push(name);
      } else if (!file.isFile() || (file.mode & 0o111 ? "100755" : "100644") !== mode) different.push(name);
      else regular.push({name, oid});
    }
    for (let index = 0; index < regular.length; index += 64) {
      const files = regular.slice(index, index + 64);
      const hashes = (await this.gitOutput(path, ["hash-object", "--no-filters", "--", ...files.map(file => file.name)])).trim().split(/\s+/u);
      files.forEach((file, i) => (hashes[i] === file.oid ? identical : different).push(file.name));
    }
    if (different.length) {
      const review=await inspectCollision(this,path,source,targetHead,different);
      throw integrationGitError("UNTRACKED_MERGE_DECISION_REQUIRED",
        `合并前发现 ${identical.length} 个同名文件内容一致，${different.length} 个内容或类型、权限不同。请在父会话逐文件比较并选择保留父版本、采用来源版本或合并两者，再重试原作业。\n目标：${path}\n来源：${source}\n${different.slice(0,20).join("\n")}`,
        {conflictFiles:different, collisionReview:{targetPath:path,targetHead,source,fingerprint:review?.fingerprint,parentEntries:review?.entries,identicalCount:identical.length,differentFiles:different}});
    }
    if (identical.length) {
      await gitWithLiteralPaths(this,path,["restore","--staged","--source="+source],identical);
    }
  }

  async mergeIntegrationSource(input) {
    return withWorktreeOperationLock(input.mainPath, async () => {
      try { return await this.mergeIntegrationSourceLocked(input); }
      catch(error){
        if(error.code!=="UNTRACKED_MERGE_DECISION_REQUIRED" || !error.collisionReview?.fingerprint || !input.collisionDecision ||
           error.collisionReview.fingerprint!==input.collisionDecision.fingerprint) throw error;
        const sourceHead=await applyCollision(this,input,error.collisionReview,input.collisionDecision);
        return this.mergeIntegrationSourceLocked({...input,sourceHead});
      }
    });
  }

  async mergeIntegrationSourceLocked(input) {
    (await this.store.assertStandaloneWorktreeMutation?.({paths:[input.mainPath],readPaths:[input.sourcePath],jobId:input.jobId}));
    if (input.strictExpectedMain) {
      const head = (await this.gitOutput(input.mainPath, ["rev-parse", "HEAD"])).trim();
      if (head !== input.expectedMainHead) {
        const parents = (await this.gitOutput(input.mainPath, ["rev-list", "--parents", "-n", "1", "HEAD"])).trim().split(/\s+/).slice(1);
        const recordedMerge = input.allowRecordedMergeRecovery && (input.mergeStrategy === "ff-only"
          ? head === input.sourceHead && await this.gitSucceeds(input.mainPath, ["merge-base", "--is-ancestor", input.expectedMainHead, head])
          : parents.length === 2 && parents[0] === input.expectedMainHead && parents[1] === input.sourceHead);
        const integrated = input.verifyRecoveredContainment
          && await this.gitSucceeds(input.mainPath, ["merge-base", "--is-ancestor", input.sourceHead, head])
          && await this.gitSucceeds(input.mainPath, ["merge-base", "--is-ancestor", input.expectedMainHead, head]);
        if (!recordedMerge && !integrated) throw integrationGitError("MAIN_HEAD_CHANGED", `The integration target changed outside the recorded step. Review a new plan; completed changes were preserved.\nTarget: ${input.mainPath}\nExpected HEAD: ${input.expectedMainHead}\nActual HEAD: ${head}`,
          { expectedHead: input.expectedMainHead, actualHead: head });
      }
    }
    if (await this.gitSucceeds(input.mainPath, ["merge-base", "--is-ancestor", input.sourceHead, "HEAD"])) {
      const mainHead = (await this.gitOutput(input.mainPath, ["rev-parse", "--verify", "HEAD"])).trim();
      if(input.mergeStrategy==="ff-only" && mainHead!==input.sourceHead) throw integrationGitError("INTEGRATION_ACCEPTANCE_STALE","main is not exactly the accepted parent HEAD.");
      await this.#assertNoUnfinishedGitOperation(input.mainPath);
      await this.#restoreLegacyIntegrationStash(input, input.mainPath, input.expectedMainHead);
      return { merged: false, alreadyMerged: true, recovered: mainHead !== input.expectedMainHead, mainHead };
    }
    const operationState = await this.integrationOperationState(input.mainPath);
    if (operationState === "merge") {
      const mergeHead = (await this.gitOutput(input.mainPath, ["rev-parse", "--verify", "MERGE_HEAD"])).trim();
      if (mergeHead !== input.sourceHead) {
        throw integrationGitError("UNRELATED_MERGE_IN_PROGRESS", "main has a merge in progress for a different source.");
      }
      const conflicts = (await this.gitOutput(input.mainPath, ["diff", "--name-only", "--diff-filter=U"]))
        .split(/\r?\n/).map((value) => value.trim()).filter(Boolean);
      if (conflicts.length > 0) {
        const error = integrationGitError("MERGE_CONFLICT", "Resolve the merge conflicts in main, then retry.");
        error.conflictFiles = conflicts;
        throw error;
      }
      // A resumed merge may have waited for manual conflict resolution.
      // Unrelated files staged in that time must stay outside its commit.
      const base = (await this.gitOutput(input.mainPath, ["merge-base", "HEAD", input.sourceHead])).trim();
      const sourcePaths = new Set((await this.gitOutput(input.mainPath,
        ["diff", "--no-renames", "--name-only", "-z", base, input.sourceHead])).split("\0"));
      const mergeTree = await this.gitOptionalOutput(input.mainPath, ["rev-parse", "--verify", "AUTO_MERGE^{tree}"]);
      if (mergeTree) {
        for (const path of (await this.gitOutput(input.mainPath, ["diff", "--no-renames", "--name-only", "-z", "HEAD", mergeTree])).split("\0")) sourcePaths.add(path);
      }
      const unrelated = (await this.gitOutput(input.mainPath, ["diff", "--cached", "--no-renames", "--name-only", "-z", "HEAD"]))
        .split("\0").filter(path => path && !sourcePaths.has(path));
      if (unrelated.length) throw integrationGitError("INTEGRATION_RECOVERY_BLOCKED",
        "合并期间有其他文件被暂存。请取消这些文件的暂存，或手动完成合并：" + unrelated.join("、"));
      if (input.verifyRecoveredIndex && !await matchesRecoveredMergeIndex(this, input.mainPath, input.expectedMainHead, input.sourceHead)) {
        throw integrationGitError("INTEGRATION_RECOVERY_BLOCKED", "The target index changed after merge recovery. Review its staged changes before continuing.");
      }
      try {
        await this.runGit(input.mainPath, ["commit", "--no-edit"], input.jobId);
      } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
        throw integrationGitError("MERGE_COMMIT_FAILED", safeGitError(error, "Could not finish the resolved merge"));
      }
      const mainHead = (await this.gitOutput(input.mainPath, ["rev-parse", "--verify", "HEAD"])).trim();
      await this.#assertNoUnfinishedGitOperation(input.mainPath);
      return { merged: true, alreadyMerged: false, recovered: true, mainHead };
    }
    if (operationState) {
      throw integrationGitError("GIT_OPERATION_IN_PROGRESS", `main has an existing ${operationState} operation.`);
    }
    const mainHead = (await this.gitOutput(input.mainPath, ["rev-parse", "--verify", "HEAD"])).trim();
    if (mainHead !== input.expectedMainHead) {
      throw integrationGitError("MAIN_HEAD_CHANGED", `main HEAD changed while the integration task was running.\nTarget: ${input.mainPath}\nExpected HEAD: ${input.expectedMainHead}\nActual HEAD: ${mainHead}`,
        { expectedHead: input.expectedMainHead, actualHead: mainHead });
    }
    await this.assertCommitHasNoMainLinkedAgentConfiguration(input.sourcePath ?? input.mainPath,input.mainPath,input.sourceHead);
    await this.assertIntegrationTreePolicy(input.mainPath,input.sourceHead,input.expectedMainHead);
    const unmergedPaths = async () => (await this.gitOutput(input.mainPath, ["diff", "--name-only", "--diff-filter=U"]))
      .split(/\r?\n/).map((value) => value.trim()).filter(Boolean);
    const conflictError = (message, files, cause) => {
      const error = integrationGitError("MERGE_CONFLICT", message, cause ? { cause } : {});
      error.conflictFiles = files;
      return error;
    };

    await this.#assertNoUnfinishedGitOperation(input.mainPath);
    await this.#restoreLegacyIntegrationStash(input, input.mainPath, mainHead);
    await this.prepareUntrackedMergeFiles(input.mainPath,input.sourceHead,mainHead);
    if (input.mergeStrategy === "ff-only") {
      try {
        await this.runGit(input.mainPath, ["merge", "--no-autostash", "--ff-only", input.sourceHead]);
      } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
        const conflicts = await unmergedPaths();
        if (conflicts.length > 0) throw conflictError(safeGitError(error, "Merge conflict"), conflicts, error);
        throw integrationGitError("MERGE_FAILED", safeGitError(error, "Could not merge the Worktree into main"), { cause: error });
      }
      const updatedHead = (await this.gitOutput(input.mainPath, ["rev-parse", "--verify", "HEAD"])).trim();
      if (updatedHead !== input.sourceHead) throw integrationGitError("INTEGRATION_ACCEPTANCE_STALE","Final main HEAD differs from the accepted parent.");
      await this.#assertNoUnfinishedGitOperation(input.mainPath);
      return { merged: true, alreadyMerged: false, recovered: false, mainHead: updatedHead };
    }

    // A non-fast-forward merge writes a commit from the index. Build it in a
    // detached worktree if the user already has staged changes on the target.
    if (!await this.gitSucceeds(input.mainPath, ["diff", "--cached", "--quiet"])) {
      return this.#mergeWithoutTargetIndex(input, mainHead);
    }
    try {
      await this.runGit(input.mainPath, ["merge", "--no-autostash", "--no-commit", "--no-ff", input.sourceHead], input.jobId);
    } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
      const conflicts = await unmergedPaths();
      if (conflicts.length > 0) throw conflictError(safeGitError(error, "Merge conflict"), conflicts, error);
      throw integrationGitError("MERGE_FAILED", safeGitError(error, "Could not merge the Worktree into main"), { cause: error });
    }
    if (await this.integrationOperationState(input.mainPath) !== "merge") {
      throw integrationGitError("MERGE_STATE_MISSING",
        "Git did not leave the task-owned merge in progress; refusing to create a merge commit.");
    }
    const mergeConflicts = await unmergedPaths();
    if (mergeConflicts.length > 0) {
      throw conflictError("Resolve the merge conflicts in main, then retry.", mergeConflicts, null);
    }

    try {
      await this.runGit(input.mainPath, ["commit", "--no-edit"], input.jobId);
    } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
      throw integrationGitError("MERGE_COMMIT_FAILED", safeGitError(error, "Could not finish the resolved merge"), { cause: error });
    }
    const updatedHead = (await this.gitOutput(input.mainPath, ["rev-parse", "--verify", "HEAD"])).trim();
    await this.#assertNoUnfinishedGitOperation(input.mainPath);
    return { merged: true, alreadyMerged: false, recovered: false, mainHead: updatedHead };
  }

  async #mergeWithoutTargetIndex(input, mainHead) {
    const targetRef = await this.gitOptionalOutput(input.mainPath, ["symbolic-ref", "--quiet", "HEAD"]);
    const root = await mkdtemp(resolve(tmpdir(), "corptie-merge-"));
    const workspace = resolve(root, "worktree");
    let preserveWorkspace = false;
    try {
      await this.runGit(input.mainPath, ["worktree", "add", "--detach", workspace, mainHead]);
      try {
        await this.runGit(workspace, ["merge", "--no-autostash", "--no-ff", "--no-edit", input.sourceHead], input.jobId);
      } catch (error) {
        if (isWorkspaceOutcomeUnknown(error)) throw error;
        const conflicts = (await this.gitOutput(workspace, ["diff", "--name-only", "-z", "--diff-filter=U"])).split("\0").filter(Boolean);
        throw integrationGitError(conflicts.length ? "MERGE_CONFLICT" : "MERGE_FAILED",
          safeGitError(error, "Could not merge the source commit"), { conflictFiles: conflicts });
      }
      const mergedHead = (await this.gitOutput(workspace, ["rev-parse", "HEAD"])).trim();
      if ((await this.gitOutput(input.mainPath, ["rev-parse", "HEAD"])).trim() !== mainHead
          || await this.gitOptionalOutput(input.mainPath, ["symbolic-ref", "--quiet", "HEAD"]) !== targetRef
          || await this.integrationOperationState(input.mainPath)) {
        throw integrationGitError("MAIN_HEAD_CHANGED", "The target changed while preparing the merge.");
      }
      try {
        await this.runGit(input.mainPath, ["merge", "--no-autostash", "--ff-only", mergedHead], input.jobId);
      } catch (error) {
        if (isWorkspaceOutcomeUnknown(error)) throw error;
        throw integrationGitError("MERGE_FAILED", safeGitError(error, "Git could not update the integration target"), { cause: error });
      }
      await this.#assertNoUnfinishedGitOperation(input.mainPath);
      return { merged: true, alreadyMerged: false, recovered: false, mainHead: mergedHead };
    } catch (error) {
      preserveWorkspace = isWorkspaceOutcomeUnknown(error);
      if (preserveWorkspace) error.workspacePath = workspace;
      throw error;
    } finally {
      if (!preserveWorkspace) {
        if (await pathExists(resolve(workspace, ".git"))) {
          await this.runGit(input.mainPath, ["worktree", "remove", "--force", workspace]);
        }
        await rmdir(root);
      }
    }
  }

  // Older jobs stashed tracked changes before starting the merge. Restore only
  // the entry belonging to this job, branch and original parent commit.
  async #restoreLegacyIntegrationStash(input, path, head) {
    if (!input.jobId) return;
    return withWorktreeOperationLock(path, async () => {
      const branch = await this.gitOptionalOutput(path, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
      if (!branch) return;
      const subject = `On ${branch}: corptie-integration-${input.jobId}`;
      const entries = (await this.gitOptionalOutput(path, ["log", "-g", "--format=%H%x09%gs", "refs/stash"]) ?? "").split("\n");
      for (const entry of entries) {
        const [oid, message] = entry.split("\t");
        if (message !== subject || (await this.gitOutput(path, ["rev-parse", oid + "^1"])).trim() !== head) continue;
        const marker = "refs/corptie/restored-integration-stashes/" + oid;
        if (await this.gitSucceeds(path, ["rev-parse", "--verify", marker])) continue;
        try {
          await this.runGit(path, ["stash", "apply", "--index", oid]);
        } catch (error) {
          if (isWorkspaceOutcomeUnknown(error)) throw error;
          throw integrationGitError("MAIN_CHANGES_NOT_RESTORED", safeGitError(error, "Could not restore the original integration stash " + oid));
        }
        await this.runGit(path, ["update-ref", marker, oid]);
      }
    });
  }

  async assertIntegrationTreePolicy(path,head,base) {
    const repositoryPath=await realpath(path);
    const names=(await this.gitOutput(path,["ls-tree","-r","--name-only","-z",head])).split("\0").filter(Boolean);
    if(names.some(name=>name.split("/").some(part=>part.toLowerCase()===".corptie"))) throw integrationGitError("GIT_ARTIFACT_POLICY_REJECTED","Managed .corptie content cannot be integrated.");
    const previous=new Set((await this.gitOutput(path,["ls-tree","-r","--name-only","-z",base])).split("\0"));
    const violations = [];
    for(const name of names.filter(name=>/\.md$/i.test(name) && !previous.has(name))) {
      const bytes=await this.execFile("git",["-C",path,"cat-file","blob",`${head}:${name}`],{encoding:"buffer",maxBuffer:32*1024*1024});
      const hash=createHash("sha256").update(bytes.stdout).digest("hex");
      const receipts=(await this.store.readGitArtifactPromotionReceipts(repositoryPath,name,hash));
      if(!receipts.some(row=>{const proof=JSON.parse(row.authorization_json);return proof.eventId && proof.sessionId && proof.turnId && proof.path===name;})) {
        violations.push({ code: "GIT_MARKDOWN_PROMOTION_REQUIRED", path: name });
      }
    }
    if (violations.length) {
      const error = integrationGitError("GIT_ARTIFACT_POLICY_REJECTED", "New Markdown needs exact-version authorized Artifact promotion before integration.");
      error.violations = violations;
      throw error;
    }
  }

  async #assertNoUnfinishedGitOperation(path) {
    const operation = await this.integrationOperationState(path);
    if (operation === "unmerged_index") {
      const conflictFiles = (await this.gitOutput(path, ["diff", "--name-only", "--diff-filter=U"])).split(/\r?\n/).filter(Boolean);
      throw integrationGitError("MERGE_CONFLICT", "The Worktree still has unresolved conflicts.", { conflictFiles });
    }
    if (operation) throw integrationGitError("GIT_OPERATION_IN_PROGRESS", `The Worktree has an unfinished ${operation} operation.`);
  }

  async inspectSyncWorktree({ repositoryId, item, targetHead, allowResume = true, syncStrategy = null }) {
    const identity = await inspectGitWorkspace(item.path, { execFile: this.execFile });
    if (identity.repositoryId !== repositoryId || identity.worktreeId !== item.worktreeId) {
      throw integrationGitError("WORKTREE_RECHECK_UNSAFE", "The synchronization workspace identity changed.");
    }
    const [operationState, branch, statusSummary, headOid, locked] = await Promise.all([
      this.integrationOperationState(item.path, identity.gitDirCanonicalPath),
      this.gitOutput(item.path, ["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => null),
      this.gitOutput(item.path, ["status", "--porcelain=v1"]),
      this.gitOutput(item.path, ["rev-parse", "--verify", "HEAD"]),
      access(resolve(identity.gitDirCanonicalPath, "locked")).then(() => true, () => false)
    ]);
    let branchName = branch?.trim() ?? null;
    if (operationState === "rebase") {
      if (!allowResume) {
        throw integrationGitError("SYNC_RECOVERY_REQUIRED", "Synchronization was interrupted by a backend restart. Verify this Worktree's rebase before explicitly retrying.");
      }
      if (!["running", "conflict"].includes(item.mergeStatus) && item.rebaseStarted !== true) {
        throw integrationGitError("GIT_OPERATION_IN_PROGRESS", "This Worktree contains an unrelated rebase.");
      }
      let metadata = null;
      for (const name of ["rebase-merge", "rebase-apply"]) {
        try {
          const root = resolve(identity.gitDirCanonicalPath, name);
          const [original, onto, branchRef] = await Promise.all([
            readFile(resolve(root, "orig-head"), "utf8"),
            readFile(resolve(root, "onto"), "utf8"),
            readFile(resolve(root, "head-name"), "utf8")
          ]);
          metadata = { original: original.trim(), onto: onto.trim(), branchRef: branchRef.trim() };
          break;
        } catch {}
      }
      if (!metadata || metadata.original !== (item.commitHead ?? item.sourceHeadBefore)
        || metadata.onto !== targetHead || metadata.branchRef !== `refs/heads/${item.branchName}`) {
        throw integrationGitError("GIT_OPERATION_IN_PROGRESS", "The active rebase does not match this synchronization step.");
      }
      branchName = item.branchName;
    } else if (operationState === "merge" && syncStrategy === "merge") {
      const mergeHead=(await this.gitOutput(item.path,["rev-parse","--verify","MERGE_HEAD"])).trim();
      if(!allowResume || item.rebaseStarted!==true || mergeHead!==targetHead
        || headOid.trim()!==(item.commitHead ?? item.sourceHeadBefore)) {
        throw integrationGitError("GIT_OPERATION_IN_PROGRESS", "The active merge does not match this synchronization step.");
      }
    } else if (operationState) {
      throw integrationGitError("GIT_OPERATION_IN_PROGRESS", "The source Worktree already has another Git operation.");
    }
    return {
      ...identity, path: item.path, availability: "available", branchName,
      isDetached: branch == null, isLocked: locked, operationState,
      headOid: headOid.trim(), statusSummary, dirty: statusSummary.trim().length > 0,
      sessions: (await asyncFilter((await this.store.listLogicalSessionsByWorkspaceId?.(identity.worktreeId)) ?? [],async session => Boolean((await this.store.getSession(session.legacySessionId)))))
        .map(session => ({ logicalSessionId: session.logicalSessionId, sessionId: session.legacySessionId,
          title: session.sessionName, active: true }))
    };
  }

  async abortSyncSource(input) {
    const { item, repositoryId } = input;
    return withWorktreeOperationLock(item.path, async () => {
      const current = await this.inspectSyncWorktree(input);
      if (!current.operationState) return;
      const operation = input.syncStrategy === "merge" ? "merge" : "rebase";
      if (current.isLocked || current.branchName !== item.branchName || current.operationState !== operation) {
        throw integrationGitError("WORKTREE_RECHECK_UNSAFE", "当前 Git 操作与本轮同步不符，已保留现场。");
      }
      await this.store.assertStandaloneWorktreeMutation?.({ paths: [item.path], jobId: input.jobId });
      const result = await this.recoverGitOperationLocked({
        path: item.path, repositoryId, action: "abort", expectedOperation: operation, expectedHead: current.headOid
      });
      if (result.remainingOperation || result.headAfter !== (item.commitHead ?? item.sourceHeadBefore)) {
        throw integrationGitError("SYNC_ABORT_INCOMPLETE", "撤销后仍有 Git 状态需要检查，请查看该 Worktree。");
      }
    });
  }

  async rebaseIntegrationSource(input) {
    return withWorktreeOperationLock(input.path, async () => (await this.rebaseIntegrationSourceLocked(input)));
  }

  async rebaseIntegrationSourceLocked(input) {
    (await this.store.assertStandaloneWorktreeMutation?.({paths:[input.path],jobId:input.jobId}));
    if(input.syncStrategy==="merge") {
      try {
        const result=await this.mergeIntegrationSource({mainPath:input.path,sourceHead:input.targetHead,
          expectedMainHead:input.expectedSourceHead,jobId:input.jobId});
        return {rebased:false,alreadySynchronized:result.alreadyMerged,recovered:result.recovered,headOid:result.mainHead};
      } catch(cause) {
      if(isWorkspaceOutcomeUnknown(cause))throw cause; if(cause.code==="MERGE_CONFLICT") cause.code="REBASE_CONFLICT";throw cause; }
    }
    const operationState = await this.integrationOperationState(input.path);
    if (operationState) {
      const conflicts = (await this.gitOutput(input.path, ["diff", "--name-only", "--diff-filter=U"]))
        .split(/\r?\n/).map((value) => value.trim()).filter(Boolean);
      if (operationState === "rebase" && conflicts.length === 0) {
        try {
          const repositoryId = (await this.#repositoryIdForPath(input.path));
          await assertGitBindingCurrent(this.store, gitWriteBinding.getStore());
          if (repositoryId) this.invalidateInspectionCache(repositoryId, "git_rebase_continue");
          await this.execFile("git", ["-C", input.path, "rebase", "--continue"], {
            encoding: "utf8",
            maxBuffer: 4 * 1024 * 1024,
            env: { ...process.env, GIT_EDITOR: "true" }
          });
          const headOid = (await this.gitOutput(input.path, ["rev-parse", "--verify", "HEAD"])).trim();
          return { rebased: true, recovered: true, alreadySynchronized: false, headOid };
        } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
          const remaining = (await this.gitOutput(input.path, ["diff", "--name-only", "--diff-filter=U"]))
            .split(/\r?\n/).map((value) => value.trim()).filter(Boolean);
          const conflict = integrationGitError("REBASE_CONFLICT", safeGitError(error, "Could not continue the resolved rebase"));
          conflict.conflictFiles = remaining;
          throw conflict;
        }
      }
      const error = integrationGitError(
        operationState === "rebase" ? "REBASE_CONFLICT" : "GIT_OPERATION_IN_PROGRESS",
        operationState === "rebase"
          ? "Resolve or abort the rebase in this Worktree, then retry."
          : `The source Worktree has an existing ${operationState} operation.`
      );
      error.conflictFiles = conflicts;
      throw error;
    }
    const head = (await this.gitOutput(input.path, ["rev-parse", "--verify", "HEAD"])).trim();
    if (head !== input.expectedSourceHead) {
      if (input.allowResolvedRebase === true
        && await this.gitSucceeds(input.path, ["merge-base", "--is-ancestor", input.targetHead, "HEAD"])) {
        return { rebased: false, recovered: true, alreadySynchronized: true, headOid: head };
      }
      throw integrationGitError("WORKTREE_HEAD_CHANGED", "The source branch changed while synchronization was running.");
    }
    if (await this.gitSucceeds(input.path, ["merge-base", "--is-ancestor", input.targetHead, "HEAD"])) {
      return { rebased: false, alreadySynchronized: true, headOid: head };
    }
    try {
      await this.runGit(input.path, ["rebase", "--no-update-refs", "--autostash", input.targetHead]);
    } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
      const conflicts = (await this.gitOutput(input.path, ["diff", "--name-only", "--diff-filter=U"]))
        .split(/\r?\n/).map((value) => value.trim()).filter(Boolean);
      if (conflicts.length > 0) {
        const conflict = integrationGitError("REBASE_CONFLICT", safeGitError(error, "Rebase conflict"));
        conflict.conflictFiles = conflicts;
        throw conflict;
      }
      throw integrationGitError("REBASE_FAILED", safeGitError(error, "Could not rebase the source Worktree"));
    }
    const updatedHead = (await this.gitOutput(input.path, ["rev-parse", "--verify", "HEAD"])).trim();
    return { rebased: true, alreadySynchronized: false, headOid: updatedHead };
  }

  async fastForwardIntegrationSource(input) {
    (await this.store.assertStandaloneWorktreeMutation?.({paths:[input.path],jobId:input.jobId}));
    const operationState = await this.integrationOperationState(input.path);
    if (operationState) {
      throw integrationGitError("GIT_OPERATION_IN_PROGRESS", `The Worktree has an existing ${operationState} operation.`);
    }
    const head = (await this.gitOutput(input.path, ["rev-parse", "--verify", "HEAD"])).trim();
    if (head !== input.expectedSourceHead) {
      throw integrationGitError("WORKTREE_HEAD_CHANGED", "A selected branch changed before convergence was published.");
    }
    try {
      await this.runGit(input.path, ["merge", "--no-autostash", "--ff-only", input.targetHead]);
    } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
      throw integrationGitError("CONVERGENCE_FAST_FORWARD_FAILED", safeGitError(error, "Could not fast-forward the selected branch"));
    }
    const updatedHead = (await this.gitOutput(input.path, ["rev-parse", "--verify", "HEAD"])).trim();
    if (updatedHead !== input.targetHead) {
      throw integrationGitError("CONVERGENCE_VERIFICATION_FAILED", "The selected branch did not reach the unified commit.");
    }
    return { headOid: updatedHead };
  }

  captureRollbackBaseline(input) {
    return withWorktreeOperationLock(input.path, () => captureIntegrationRollbackCheckpoint(this, input));
  }

  async inspectIntegrationRollbackTarget(input) {
    return withWorktreeOperationLock(input.target.path, async () => {
      const { target } = input;
      const identity = await inspectGitWorkspace(target.path, { execFile: this.execFile });
      if (identity.repositoryId !== input.repositoryId || identity.worktreeId !== target.worktreeId) {
        throw integrationGitError("WORKTREE_IDENTITY_CHANGED", "The rollback target changed. Refresh the rollback preview before acting.");
      }
      const [head, branch, operation, status] = await Promise.all([
        (await this.gitOutput(target.path, ["rev-parse", "HEAD"])),
        this.gitOutput(target.path, ["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => ""),
        (await this.integrationOperationState(target.path)),
        (await this.gitOutput(target.path, ["status", "--porcelain=v1"]))
      ]);
      if (!target.baselineHead || branch.trim() !== target.branchName) {
        throw integrationGitError("ROLLBACK_BASELINE_UNAVAILABLE", "The target branch or recorded merge baseline is unavailable. Review the target before rolling back.");
      }
      const baselineIsAncestor = await this.gitSucceeds(target.path, ["merge-base", "--is-ancestor", target.baselineHead, head.trim()]);
      const commits = (await this.gitOutput(target.path,
        ["rev-list", "--first-parent", "--reverse", "--parents", `${target.baselineHead}..${head.trim()}`]))
        .trim().split(/\r?\n/u).filter(Boolean).map(line => {
          const [head, ...parents] = line.split(/\s+/u);
          return { head, parents };
        });
      const mergeHead = operation === "merge"
        ? (await this.gitOutput(target.path, ["rev-parse", "MERGE_HEAD"])).trim() : null;
      const observation = { head: head.trim(), baselineIsAncestor, commits, operation, mergeHead,
        dirty: status.trim().length > 0, changedFiles: status.trimEnd().split(/\r?\n/u).filter(Boolean) };
      const classified = classifyIntegrationRollback(target, observation);
      let published = false;
      for (const commit of classified.ownedCommits) {
        if ((await this.gitOutput(target.path, ["for-each-ref", "--format=%(refname)", "--contains", commit, "refs/remotes/"])).trim()) {
          published = true; break;
        }
      }
      const [diff, index, baselineEntries, others] = await Promise.all([
        this.gitOutput(target.path, ["diff", "--no-ext-diff", "--binary", "HEAD"]),
        this.gitOutput(target.path, ["ls-files", "--stage", "-z"]),
        this.gitOutput(target.path, ["ls-tree", "-rz", "--name-only", target.baselineHead]),
        // Include ignored and opaque directories: reset --hard may remove them
        // when an older tracked path replaces a directory or its ancestor.
        this.gitOutput(target.path, ["ls-files", "--others", "--directory", "--no-empty-directory", "-z"])
      ]);
      const baseline = new Set(baselineEntries.split("\0").filter(Boolean));
      const baselineParents = new Set();
      for (const name of baseline) {
        for (let parent = dirname(name); parent !== "." && !baselineParents.has(parent); parent = dirname(parent)) {
          baselineParents.add(parent);
        }
      }
      const blockingPaths = others.split("\0").filter(Boolean).filter(entry => {
        const name = entry.replace(/\/$/u, "");
        if (baselineParents.has(name)) return true;
        for (let path = name; path !== "."; path = dirname(path)) if (baseline.has(path)) return true;
        return false;
      });
      const rollback = classifyIntegrationRollback(target, { ...observation, published });
      if (target.checkpoint) {
        const saved = await inspectCheckpoint(this, target, head.trim(), operation, others.split("\0").filter(Boolean));
        if (saved.restored) {
          rollback.mode = "already_restored";
          rollback.requiresPreservation = false;
        } else if (rollback.mode === "already_restored") {
          rollback.mode = "restore_baseline";
        }
        blockingPaths.push(...saved.collisions.filter(path => !blockingPaths.includes(path)));
      }
      const stateHash = createHash("sha256").update(diff).update("\0").update(index).digest("hex");
      return { ...rollback, ...(blockingPaths.length && rollback.mode !== "already_restored"
        ? { mode: "resolve_untracked_collision", blockingPaths } : {}), published,
        reviewState: { head: head.trim(), branch: branch.trim(), operation, mergeHead, status, stateHash, published, blockingPaths } };
    });
  }

  async rollbackIntegrationTarget(input) {
    return withWorktreeOperationLock(input.target.path, async () => {
      const target = input.target;
      const current = await this.inspectIntegrationRollbackTarget(input);
      if (current.mode === "already_restored") return { mainHead: target.baselineHead, aborted: false };
      if (JSON.stringify(current.reviewState) !== JSON.stringify(target.reviewState)) throw integrationGitError(
        "ROLLBACK_REVIEW_REQUIRED", "The target changed after the rollback review. Refresh the preview before continuing.");
      if (current.mode === "resolve_untracked_collision") throw integrationGitError(
        "ROLLBACK_UNTRACKED_COLLISION", `Rollback would overwrite untracked paths: ${current.blockingPaths.join(", ")}. Preserve them before continuing.`);
      if (current.mode === "review_diverged_history") throw integrationGitError(
        "ROLLBACK_GIT_RECOVERY_REQUIRED", "The target diverged from the reviewed baseline. Inspect its history before rolling back.");
      if (current.operation && !current.operationOwned) throw integrationGitError(
        "ROLLBACK_GIT_RECOVERY_REQUIRED", `Finish or abort the ${current.operation} in ${target.path}, then refresh the rollback preview.`);
      if ((current.additionalCommits.length || current.published) && input.includeAdditionalCommits !== true) throw integrationGitError(
        "ROLLBACK_ADDITIONAL_COMMITS", "Review and confirm the additional or published history listed in the rollback preview before resetting this local branch.");
      if (current.dirty && input.discardChanges !== true) throw integrationGitError(
        "ROLLBACK_EDITS_REQUIRE_CONFIRMATION", "The target contains uncommitted or conflict-resolution changes. Preserve them first, or confirm discarding the changes listed in the rollback preview.");
      (await this.store.assertStandaloneWorktreeMutation?.({ paths: [target.path], jobId: input.jobId }));
      this.invalidateInspectionCache(input.repositoryId, "integration_rollback");
      try {
        await this.runGit(target.path, ["reset", input.discardChanges === true ? "--hard" : "--merge", target.baselineHead]);
        if (target.checkpoint) await restoreCheckpoint(this, target);
        const head = (await this.gitOutput(target.path, ["rev-parse", "HEAD"])).trim();
        const conflicts = (await this.gitOutput(target.path, ["diff", "--name-only", "--diff-filter=U"])).trim();
        if (head !== target.baselineHead || await this.integrationOperationState(target.path) || conflicts) throw integrationGitError(
          "MAIN_NOT_RESTORED", `Git did not restore ${target.branchName} to the reviewed merge baseline. Refresh the rollback preview to continue.`);
        return { mainHead: head, aborted: current.operationOwned };
      } finally {
        this.invalidateInspectionCache(input.repositoryId, "integration_rollback_completed");
      }
    });
  }

  async abortIntegrationMerge(input) {
    return withWorktreeOperationLock(input.mainPath, async () => {
      const delays = [50, 100, 200, 400, 800];
      for (let attempt = 0; ; attempt++) {
        try {
          return await this.abortIntegrationMergeLocked(input);
        } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
          // A failed index-lock acquisition performs no abort. Revalidate the
          // complete ownership/edit fence before trying again; never remove a
          // Git lock or replay an arbitrary failed Git write.
          const indexBusy = error?.code === 128 && /fatal: Unable to create ['"][^\r\n]*[/\\]index\.lock['"]: File exists\./u.test(String(error.stderr ?? ""));
          if (!indexBusy) throw error;
          if (attempt === delays.length) {
            throw integrationGitError("GIT_INDEX_LOCK_BUSY",
              safeGitError(error, "The integration target's Git index is still busy after bounded retries. The merge was preserved; retry conflict handling after the other Git operation finishes"),
              { cause: error, retryCount: attempt });
          }
          await new Promise(done => setTimeout(done, delays[attempt]));
        }
      }
    });
  }

  async abortIntegrationMergeLocked(input) {
    (await this.store.assertStandaloneWorktreeMutation?.({paths:[input.mainPath],jobId:input.jobId}));
    const operationState = await this.integrationOperationState(input.mainPath);
    const mainHead = (await this.gitOutput(input.mainPath, ["rev-parse", "--verify", "HEAD"])).trim();
    if (!operationState) {
      // An explicit stop preserves the target as it is once the merge is gone.
      if (input.preserveTargetChanges) return { aborted: false, mainHead };
      if (mainHead !== input.expectedMainHead) {
        throw integrationGitError("MAIN_HEAD_CHANGED", "The target HEAD changed while waiting to restore the task-owned merge.");
      }
      await this.#assertNoUnfinishedGitOperation(input.mainPath);
      await this.#restoreLegacyIntegrationStash(input, input.mainPath, mainHead);
      return { aborted: false, alreadyClean: true, mainHead };
    }
    if (operationState !== "merge") {
      throw integrationGitError(
        "GIT_OPERATION_IN_PROGRESS",
        `main has an unrelated ${operationState} operation in progress.`
      );
    }
    const mergeHead = (await this.gitOutput(input.mainPath, ["rev-parse", "--verify", "MERGE_HEAD"])).trim();
    if (mergeHead !== input.sourceHead) {
      throw integrationGitError(
        "UNRELATED_MERGE_IN_PROGRESS",
        "main contains a merge for a different source. Resolve it manually before replanning."
      );
    }
    if (mainHead !== input.expectedMainHead) {
      throw integrationGitError(
        "MAIN_HEAD_CHANGED",
        "main HEAD changed after the integration conflict was recorded."
      );
    }
    if (!await this.#originalConflictFilesIntact(input.mainPath)) {
      throw integrationGitError("INTEGRATION_CONFLICT_EDITS_PRESENT",
        "The conflict Worktree contains resolution edits, or its original conflict state cannot be verified. Those edits were preserved. Complete or preserve them before stopping this merge.");
    }
    if (input.recoveredConflictBaseline) await this.#checkLegacyMergeIndex(input.mainPath, input, mainHead);
    await this.runGit(input.mainPath, ["merge", "--abort"]);
    const restoredHead = (await this.gitOutput(input.mainPath, ["rev-parse", "--verify", "HEAD"])).trim();
    if (restoredHead !== input.expectedMainHead) throw integrationGitError("MAIN_HEAD_CHANGED", "The target HEAD changed while aborting the merge.");
    await this.#assertNoUnfinishedGitOperation(input.mainPath);
    await this.#restoreLegacyIntegrationStash(input, input.mainPath, restoredHead);
    return { aborted: true, alreadyClean: false, mainHead: restoredHead };
  }

  async createConvergenceWorktreeForRepository(input) {
    const root = absolutePath(input.workingDirectory);
    const snapshot = await this.operationSnapshot(root, input);
    if (snapshot.repository.id !== input.repositoryId) {
      throw integrationGitError("REPOSITORY_IDENTITY_CHANGED", "The convergence repository identity changed.");
    }
    const baseHead = await this.validatedCommitish(input.baseHead, root);
    const suffix = String(input.jobId ?? Date.now())
      .replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(-24);
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const attemptSuffix = attempt === 0 ? suffix : `${suffix}-${attempt + 1}`;
      const branchName = `integration/converge-${attemptSuffix}`;
      const targetPath = resolve(dirname(root), shortWorktreeName("cv", input.repositoryId, attemptSuffix));
      const occupied = snapshot.worktrees.some((worktree) => resolve(worktree.path) === targetPath || worktree.branchName === branchName)
        || await pathExists(targetPath)
        || await this.gitSucceeds(root, ["show-ref", "--verify", `refs/heads/${branchName}`]);
      if (occupied) continue;
      try {
        await createGitWorktree(this.runGit.bind(this), root, { targetPath, newBranch: branchName, baseRef: baseHead });
      } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
        throw integrationGitError("CONVERGENCE_WORKSPACE_CREATE_FAILED", safeGitError(error, "Could not create the convergence Worktree"));
      }
      const updated = await this.operationSnapshot(targetPath, input);
      (await this.store.upsertGitWorkspaceSnapshot(updated));
      const created = updated.worktrees.find((worktree) =>
        worktree.branchName === branchName
          || resolve(worktree.canonicalPath ?? worktree.path) === resolve(targetPath)
          || resolve(worktree.path) === resolve(targetPath)
      );
      const verifiedHead = created
        ? (await this.gitOutput(created.path, ["rev-parse", "--verify", "HEAD"])).trim()
        : null;
      if (!created || created.availability !== "available" || created.branchName !== branchName || verifiedHead !== baseHead) {
        throw integrationGitError(
          "CONVERGENCE_WORKSPACE_INVALID",
          `Git created the convergence Worktree, but its identity could not be verified (branch=${created?.branchName ?? "missing"}, availability=${created?.availability ?? "missing"}, head=${verifiedHead ?? "missing"}).`
        );
      }
      return {
        worktreeId: created.worktreeId,
        path: created.path,
        branchName,
        headOid: created.headOid
      };
    }
    throw integrationGitError("CONVERGENCE_WORKSPACE_NAME_OCCUPIED", "Could not allocate an isolated convergence Worktree name.");
  }

  async removeConvergenceWorktreeForRepository(input) {
    const workspace = input.workspace;
    if (!workspace?.path || !String(workspace.branchName ?? "").startsWith("integration/converge-")) {
      throw integrationGitError("CONVERGENCE_WORKSPACE_INVALID", "Refused to remove an unrecognized convergence Worktree.");
    }
    const head = (await this.gitOutput(workspace.path, ["rev-parse", "--verify", "HEAD"])).trim();
    const status = (await this.gitOutput(workspace.path, ["status", "--porcelain=v1"])).trim();
    const operation = await this.integrationOperationState(workspace.path);
    if (head !== input.expectedHead || status || operation) {
      throw integrationGitError("CONVERGENCE_WORKSPACE_NOT_CLEAN", "The convergence Worktree was preserved because its final state is not safely removable.");
    }
    await assertTaskWorktree(this.store, input.repositoryId, workspace);
    await this.runGit(input.workingDirectory, ["worktree", "remove", workspace.path]);
    await assertTaskWorktree(this.store, input.repositoryId, workspace);
    await this.runGit(input.workingDirectory, ["branch", "-d", workspace.branchName]);
    this.invalidateInspectionCache(input.repositoryId);
    return { removed: true };
  }

  async inspectMainIntegrationCompletion(input) {
    const snapshot = await this.operationSnapshot(absolutePath(input.targetPath), input);
    const {expectedTargetHead,expectedMainHead,...targetIdentity}=input;
    const main = await this.#resolveIntegrationTarget(targetIdentity, snapshot);
    if ((input.requireMain !== false && !main.isMain) || (input.branchName && main.branchName !== input.branchName)) {
      throw integrationGitError("INTEGRATION_FINAL_TARGET_INVALID", "The final integration target is no longer the reviewed Worktree and branch.");
    }
    await this.#assertNoUnfinishedGitOperation(main.path);
    const verifiedHeads = [...new Set(input.requiredHeads)];
    const [missing] = await this.#missingIntegrationHeads(main.path, main.headOid, verifiedHeads);
    if (missing) {
      throw integrationGitError("INTEGRATION_RESULT_MISSING", `The integration is not complete.\nTarget: ${main.branchName}\nMain HEAD: ${main.headOid}\nMissing source or resolution commit: ${missing}`);
    }
    return { mainWorktreeId: main.worktreeId, mainHead: main.headOid, verifiedHeads };
  }

  async #missingIntegrationHeads(path, target, heads) {
    // The common case needs just one Git process for the whole batch. Identify
    // individual omissions only if a commit is reachable outside the target.
    if (heads.length > 1 && !(await this.gitOutput(path, ["rev-list", "-1", ...heads, "--not", target, "--"])).trim()) return [];
    const missing = [];
    for (const head of heads) {
      if (head !== target && !await this.gitSucceeds(path, ["merge-base", "--is-ancestor", head, target])) missing.push(head);
    }
    return missing;
  }

  async #resolveIntegrationTarget(input, snapshot) {
    if (snapshot.repository.id !== input.repositoryId) {
      throw integrationGitError("REPOSITORY_IDENTITY_CHANGED", "The integration repository identity changed.");
    }
    const targetPath = input.targetPath ?? input.mainPath;
    const canonical = targetPath ? await realpath(absolutePath(targetPath)) : null;
    const target = snapshot.worktrees.find(tree => tree.availability === "available"
      && (input.targetWorktreeId ? tree.worktreeId === input.targetWorktreeId
        : canonical ? resolve(tree.canonicalPath ?? tree.path) === canonical : tree.isMain));
    if (!target || (canonical && await realpath(target.path) !== canonical)) {
      throw integrationGitError("INTEGRATION_TARGET_CHANGED", "The recorded integration target Worktree is unavailable or its identity changed.");
    }
    const expected = input.expectedTargetHead ?? input.expectedMainHead;
    const actual = (await this.gitOutput(target.path, ["rev-parse", "--verify", "HEAD"])).trim();
    if (expected && actual !== expected) {
      throw integrationGitError("MAIN_HEAD_CHANGED", `Integration target ${target.branchName ?? target.worktreeId} changed.\nExpected HEAD: ${expected}\nActual HEAD: ${actual}`,
        { expectedHead: expected, actualHead: actual });
    }
    return { ...target, headOid: actual };
  }

  async createIntegrationWorktreeForRepository(input) {
    // A later graph target has a different scoped inventory. Explicitly include
    // the plan's retained workspace and targets before checking their identity
    // and verifying that its previous result has been delivered.
    const job = input.runId && (await this.store.getWorktreeIntegrationJob?.(input.runId));
    const binding = job?.details?.plan?.projectGitBinding ?? input.projectGitBinding ?? gitWriteBinding.getStore();
    await assertGitBindingCurrent(this.store, binding);
    return gitWriteBinding.run(binding, () => this.#createIntegrationWorkspace(input, job, binding));
  }

  async #createIntegrationWorkspace(input, job, binding) {
    const firstWorkspace = job?.details?.audit?.find(entry => entry.event === "conflict_workspace_created");
    const workspaceId = firstWorkspace?.worktreeId ?? job?.details?.conflictAutomation?.workspaceId;
    const scope = { ...input, worktreeIds: [...new Set([
      ...(input.worktreeIds ?? []), workspaceId, ...(job?.details?.plan?.reservedWorktreeIds ?? [])
    ].filter(Boolean))] };
    let snapshot = await this.operationSnapshot(absolutePath(input.workingDirectory), scope);
    if (snapshot.repository.id !== input.repositoryId) {
      throw new Error("The integration project no longer belongs to the registered repository.");
    }
    let main = await this.#resolveIntegrationTarget(input, snapshot);
    if (!main) throw new Error("The repository's main worktree is unavailable.");
    // The job owns one conflict workspace across all graph targets. Recover its
    // original identity from existing job records, including pre-fix jobs.
    if (workspaceId) {
      const workspace = snapshot.worktrees.find(tree => tree.worktreeId === workspaceId);
      const stored = (await this.store.getGitWorktree(workspaceId, input.repositoryId));
      if (!workspace || workspace.availability !== "available" || workspace.isMain
        || workspace.worktreeId === main.worktreeId || workspace.path !== stored?.path
        || workspace.branchName !== stored?.branchName
        || (firstWorkspace?.branchName && workspace.branchName !== firstWorkspace.branchName)
        || (firstWorkspace?.worktreePath && workspace.path !== firstWorkspace.worktreePath)
        || !workspace.branchName?.startsWith("integration/")) {
        throw integrationGitError("CONFLICT_PLAN_WORKSPACE_UNAVAILABLE", "The plan-owned conflict Worktree changed or is unavailable. Restore it before continuing.");
      }
      await assertTaskWorktree(this.store, input.repositoryId, workspace, binding?.projectId);
      return withWorktreeOperationLock(workspace.path, async () => {
        for (const route of (await this.store.listLogicalSessionsByWorkspaceId(workspaceId))) {
          const session = (await this.store.getSession(route.legacySessionId));
          if (["running", "blocked"].includes(session?.status)
            || (await this.store.getSessionRuntimeBlocker?.(route.legacySessionId, { includeQueued: true }))) {
            throw integrationGitError("CONFLICT_PLAN_SESSION_BUSY", "The plan Session still has unfinished work.");
          }
        }
        if (workspace.isLocked) throw integrationGitError("WORKTREE_LOCKED", "The conflict Worktree is locked.");
        await this.#assertNoUnfinishedGitOperation(workspace.path);
        const head = (await this.gitOutput(workspace.path, ["rev-parse", "HEAD"])).trim();
        if (head !== main.headOid) {
          const targets = snapshot.worktrees.filter(tree => tree.availability === "available"
            && tree.worktreeId !== workspaceId && (job.details.plan.reservedWorktreeIds ?? []).includes(tree.worktreeId));
          let retained = false;
          for (const target of targets) {
            if (await this.gitSucceeds(main.path, ["merge-base", "--is-ancestor", head, target.headOid])) { retained = true; break; }
          }
          if (!retained) throw integrationGitError("INTEGRATION_WORKSPACE_DIVERGED", "The previous conflict result has not been retained in a plan target. No workspace was reset.");
          // This clean scratch branch can move only after its old result is
          // retained by a reviewed target. Never reset a source or target tree.
          if ((await this.gitOutput(workspace.path, ["status", "--porcelain=v1"])).trim()) {
            throw integrationGitError("INTEGRATION_WORKSPACE_NOT_CLEAN",
              "Resetting the conflict Worktree to the next target would discard local changes. Preserve them before retrying.");
          }
          await this.runGit(workspace.path, ["reset", "--hard", main.headOid]);
        }
        const refreshed = await createGitWorkspaceSnapshot(workspace.path);
        this.invalidateInspectionCache(input.repositoryId);
        return (await this.#presentIntegrationWorkspace(refreshed, main,
          refreshed.worktrees.find(tree => tree.worktreeId === workspaceId), 0, true));
      });
    }
    const baseSuffix = String(input.runId ?? "integration")
      .replace(/^integration:/, "")
      .replace(/[^a-zA-Z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 24) || Date.now().toString(36);
    const maxAttempts = Math.max(1, Math.min(Number(input.maxAttempts) || 8, 32));
    let lastError = null;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (attempt > 0) {
        snapshot = await this.operationSnapshot(main.path, input);
        main = await this.#resolveIntegrationTarget(input, snapshot);
        if (!main) throw integrationGitError("MAIN_UNAVAILABLE", "The repository's main worktree became unavailable.");
      }
      const suffix = attempt === 0 ? baseSuffix : `${baseSuffix}-${attempt + 1}`;
      const branchName = `integration/${suffix}`;
      const legacyPath = resolve(dirname(main.path), `${basename(main.path)}-integration-${suffix}`);
      const targetPath = await pathExists(legacyPath) || snapshot.worktrees.some(tree => tree.path === legacyPath)
        ? legacyPath : resolve(dirname(main.path), shortWorktreeName("int", input.repositoryId, input.runId, branchName));
      if (await pathExists(targetPath)) snapshot = await this.operationSnapshot(targetPath, input);
      const byPath = snapshot.worktrees.find((worktree) => resolve(worktree.path) === targetPath);
      await assertTaskWorktree(this.store, input.repositoryId, byPath ?? { branchName }, binding?.projectId);
      if (byPath?.availability === "available" && byPath.branchName === branchName) {
        await this.#assertNoUnfinishedGitOperation(byPath.path);
        if (byPath.headOid !== main.headOid) {
          const canFastForward = await this.gitSucceeds(main.path, [
            "merge-base", "--is-ancestor", byPath.headOid, main.headOid
          ]);
          if (!canFastForward) {
            const error = integrationGitError(
              "INTEGRATION_WORKSPACE_DIVERGED",
              `The plan-owned Integration branch no longer follows the integration target: ${branchName}.`
            );
            error.recoverable = false;
            throw error;
          }
          await this.runGit(byPath.path, ["merge", "--no-autostash", "--ff-only", main.headOid]);
          snapshot = await this.operationSnapshot(byPath.path, input);
          main = await this.#resolveIntegrationTarget(input, snapshot);
          const advanced = snapshot.worktrees.find((worktree) => resolve(worktree.path) === targetPath);
          if (!main || !advanced) {
            throw integrationGitError(
              "INTEGRATION_WORKSPACE_INVENTORY_STALE",
              "The plan-owned Integration Worktree was advanced, but inventory could not resolve it."
            );
          }
          return (await this.#presentIntegrationWorkspace(snapshot, main, advanced, attempt, true));
        }
        return (await this.#presentIntegrationWorkspace(snapshot, main, byPath, attempt, true));
      }
      const branchOccupied = snapshot.worktrees.some((worktree) => worktree.branchName === branchName)
        || await this.gitSucceeds(main.path, ["show-ref", "--verify", `refs/heads/${branchName}`]);
      if (byPath || branchOccupied || await pathExists(targetPath)) {
        lastError = integrationGitError(
          "INTEGRATION_WORKSPACE_NAME_OCCUPIED",
          `Integration workspace name is occupied: ${branchName} (${targetPath}).`
        );
        continue;
      }
      try {
        this.invalidateInspectionCache(input.repositoryId, "create_integration_worktree");
        await createGitWorktree(this.runGit.bind(this), main.path, { targetPath, newBranch: branchName, baseRef: main.headOid });
        const updated = await this.operationSnapshot(targetPath, input);
        (await this.store.upsertGitWorkspaceSnapshot(updated));
        const created = updated.worktrees.find((worktree) => resolve(worktree.path) === targetPath);
        if (created?.availability === "available") {
          return (await this.#presentIntegrationWorkspace(updated, main, created, attempt, false));
        }
        lastError = integrationGitError(
          "INTEGRATION_WORKSPACE_INVENTORY_STALE",
          "Git created the Integration Worktree, but inventory had not observed it yet."
        );
      } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
        lastError = integrationGitError(
          "INTEGRATION_WORKSPACE_CREATE_RETRYABLE",
          safeGitError(error, "Could not create the Integration Worktree")
        );
      }
    }
    const error = integrationGitError(
      "INTEGRATION_WORKSPACE_RETRY_EXHAUSTED",
      `Could not allocate a unique Integration branch and Worktree after ${maxAttempts} attempts. Root cause: ${lastError?.message ?? "unknown Git error"}`
    );
    error.failureStage = "workspace_creation";
    error.retryCount = maxAttempts;
    error.recoverySuggestion = "Inspect the preserved integration/* branches and sibling Integration Worktrees, then retry; no existing Worktree or change was deleted.";
    throw error;
  }

  async #presentIntegrationWorkspace(snapshot, main, workspace, retryCount, reused) {
    const sharedAgentConfiguration = null;
    return {
      worktreeId: workspace.worktreeId,
      path: workspace.path,
      branchName: workspace.branchName,
      headOid: workspace.headOid,
      sharedAgentConfiguration,
      retryCount,
      reused
    };
  }

  async prepareParentForChild(input) {
    if (!input?.parentWorkerSessionId) return;
    const parent = await this.store.getWorkerSession(input.parentWorkerSessionId);
    if (!parent || parent.project_id !== input.projectId) throw integrationGitError("TASK_PARENT_INVALID", "Invalid parent task.");
    if (!(await this.store.getWorkerSessionWorkspaceContext(parent))?.repository) return;
    const hierarchy = new TaskWorktreeHierarchyService({store: this.store});
    const {binding, inventory} = await hierarchy.resolveWorkerSessionDelivery(parent.id);
    return this.withCommittedParent(inventory.canonicalPath || inventory.path, binding, input.id ?? parent.id);
  }

  async withCommittedParent(parentPath, binding, operationId, createWorktree) {
    return withWorktreeOperationLock(parentPath, async () => {
      const capture = await this.store.assertWorkerSessionWorkspaceCaptureAllowed?.(binding.repository_id, binding.worktree_id);
      const ref = (await this.gitOutput(parentPath, ["symbolic-ref", "--quiet", "HEAD"])).trim();
      const owner = this.acquireDirectCommit({repositoryId: binding.repository_id, worktreeId: binding.worktree_id,
        ref, operationId: operationId});
      try {
        const identity = await inspectGitWorkspace(parentPath,{execFile:this.execFile});
        await assertTaskWorktree(this.store, binding.repository_id, {
          worktreeId: identity.worktreeId, branchName: ref.replace(/^refs\/heads\//, "")
        });
        if (identity.repositoryId !== binding.repository_id || identity.worktreeId !== binding.worktree_id
            || !ref.startsWith("refs/heads/") || capture?.branchName && ref !== "refs/heads/"+capture.branchName)
          throw integrationGitError("TASK_DELIVERY_BINDING_CHANGED","父工作树或分支已变化。");
        const registrations = (await listGitWorktrees(parentPath,{execFile:this.execFile})).filter(tree=>tree.branchRef===ref);
        if (registrations.length!==1 || registrations[0].isLocked || registrations[0].isPrunable
            || await realpath(registrations[0].path)!==identity.canonicalPath)
          throw integrationGitError("TASK_HIERARCHY_BUSY","父工作树已锁定或分支被占用。");
        for (const lock of [resolve(identity.gitDirCanonicalPath,"index.lock"),resolve(identity.gitDirCanonicalPath,"HEAD.lock"),
            resolve(identity.commonGitDirCanonicalPath,ref+".lock")]) {
          try { await lstat(lock); } catch (error) { if (error.code==="ENOENT") continue; throw error; }
          throw integrationGitError("TASK_HIERARCHY_BUSY","父工作树仍有 Git 写入锁。");
        }
        if (await this.integrationOperationState(parentPath,identity.gitDirCanonicalPath))
          throw integrationGitError("GIT_OPERATION_IN_PROGRESS", "Finish the parent Git operation before creating a child.");
        const statusArgs = ["status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none"];
        if ((await this.gitOutput(parentPath, statusArgs)).trim()) {
          if (capture?.snapshotOnly) throw integrationGitError("TASK_HIERARCHY_BUSY","合并暂停时只能从干净的父工作树创建子任务。");
          await this.prepareCommitProtection?.(parentPath);
          await stageValidatedIntegrationTree({cwd: parentPath, execFile: this.execFile});
          if (!await this.gitSucceeds(parentPath, ["diff", "--cached", "--quiet", "HEAD"])) {
            await this.runGit(parentPath, ["commit", "-m", `Prepare parent worktree for child ${operationId}`]);
          }
        }
        const head = (await this.gitOutput(parentPath, ["rev-parse", "HEAD"])).trim();
        if ((await this.gitOutput(parentPath, statusArgs)).trim() ||
            (await this.gitOutput(parentPath, ["symbolic-ref", "--quiet", "HEAD"])).trim() !== ref)
          throw integrationGitError("WORKTREE_CHANGES_CHANGED", "The parent worktree changed before child creation.");
        const tree = (await this.gitOutput(parentPath, ["rev-parse", head + "^{tree}"])).trim();
        await createWorktree?.(head);
        return {version: 1, kind: "parent", baseCommitOid: head, baseTreeOid: tree};
      } finally {
        this.releaseDirectCommit(owner);
      }
    });
  }

  async ensureChildWorkerSessionWorktree(input, task) {
    // Restore legacy ownership through the same ready-startup proof resolver
    // used by integration. This does not scan or freeze the parent's Git tree.
    const hierarchy = new TaskWorktreeHierarchyService({ store: this.store });
    const binding = (await this.store.getWorkerSessionDeliveryBinding(task.parent_logical_session_id))
      ?? (await hierarchy.resolveWorkerSessionDelivery(task.parent_logical_session_id)).binding;
    const parent = (await this.store.getGitWorktree(binding.worktree_id, binding.repository_id));
    if (parent) await assertTaskWorktree(this.store, binding.repository_id, parent, task.project_id);
    const parentPath = parent?.canonicalPath || parent?.path;
    const repository = (await this.store.getGitRepository(binding.repository_id));
    if (!parentPath || !repository?.commonGitDirCanonicalPath) {
      throw hierarchy.deliveryFailure((await this.store.getWorkerSession(task.parent_logical_session_id)), binding, "WORKTREE_UNAVAILABLE");
    }
    const configured = typeof this.taskWorktreesRoot === "function"
      ? this.taskWorktreesRoot({ repositoryId: binding.repository_id, workerSessionId: task.id, mainPath: parentPath })
      : this.taskWorktreesRoot;
    const root = configured ? resolve(configured) : resolve(dirname(parentPath), ".corptie-children");
    const suffix = randomUUID(), branchName = `task/${suffix}`, targetPath = await availableShortWorktreePath(root, "ch", suffix);
    if(input.startupOperationId) await this.store.recordChildStartupWorktreeIntent({
      startupId:input.startupOperationId,workerSessionId:task.id,repositoryId:binding.repository_id,targetPath,branchName,parentPath
    });
    const base = await this.withCommittedParent(parentPath, binding, input.startupOperationId ?? task.id,
      head => createGitWorktree(this.runGit.bind(this), parentPath, { targetPath, newBranch: branchName, baseRef: head }));
    // Git has already created the worktree. Read its .git marker for registration only.
    const identity = await inspectListedGitWorktreeFromMarker({ path: targetPath }, {
      repositoryId: binding.repository_id, commonGitDirCanonicalPath: repository.commonGitDirCanonicalPath
    });
    const headOid = base.baseCommitOid, sourceTreeOid = base.baseTreeOid;
    const created = { ...identity, branchName, branchRef: `refs/heads/${branchName}`, headOid,
      availability: "available", isDetached: false, isLocked: false, isPrunable: false };
    (await this.store.upsertGitWorkspaceSnapshot({ partial: true, repository: { id: binding.repository_id,
      commonGitDirCanonicalPath: repository.commonGitDirCanonicalPath },
      worktrees: [created], inventoryVersion: created.worktreeId, observedAt: new Date().toISOString() }));
    this.invalidateInspectionCache(binding.repository_id, "child_worktree_created");
    return { worktreeId: created.worktreeId, path: created.canonicalPath, branchName, headOid, reused: false,
      workspaceMode: "dedicated-worktree", sourceTreeOid, inventoryVersion: created.worktreeId,
      baseContext: { ...base, rootWorkerSessionId: task.parent_logical_session_id, parentWorkerSessionId: task.parent_logical_session_id,
        parentWorktreeId: binding.worktree_id, parentBindingRevision: binding.binding_revision } };
  }

  async ensureWorkerSessionWorktreeForRepository(input) {
    const task = (await this.store.getWorkerSession?.(input.workerSessionId));
    if (task?.parent_logical_session_id) return (await this.ensureChildWorkerSessionWorktree(input, task));
    const timing = input.startupTiming;
    const repositoryId = requiredText(input.repositoryId, "repositoryId");
    const workerSessionId = requiredText(input.workerSessionId, "workerSessionId");
    const projectId = task?.project_id ?? task?.projectId ?? input.projectId;
    const binding = await projectGitBinding(this.store, repositoryId, projectId, input.projectGitBinding);
    const workingDirectory = absolutePath(binding ? await maintenancePath(this.store, binding) : input.workingDirectory);
    let snapshot = await measureStartup(timing, "git.inventory.before", async () => (await this.operationSnapshot(workingDirectory, input)));
    if (snapshot.repository.id !== repositoryId) {
      throw new Error("The Task project no longer belongs to the registered repository.");
    }
    const main = maintenanceTree(snapshot.worktrees, binding);
    if (!main || main.availability !== "available") throw new Error("The repository's main worktree is unavailable.");

    // A linked Worktree cannot contain the main checkout's untracked project
    // files before the repository has its first commit. Creating an orphan
    // Worktree would start the Worker in an empty directory, while creating an
    // implicit commit would mutate user data. Reuse the only authoritative
    // checkout for this bootstrap state and make the exception auditable.
    if (!main.headOid) {
      (await this.store.upsertGitWorkspaceSnapshot(snapshot));
      return presentEnsuredWorkerSessionWorkspace(main, true, null, "unborn-main");
    }

    const configuredRoot = typeof this.taskWorktreesRoot === "function"
      ? this.taskWorktreesRoot({ repositoryId, workerSessionId, mainPath: main.path })
      : this.taskWorktreesRoot;
    const worktreesRoot = configuredRoot
      ? absolutePath(configuredRoot)
      : resolve(dirname(main.path), `.corptie-worktrees-${repositoryId.split(":").at(-1)}`);
    const identity = await measureStartup(timing, "git.allocate-identity", async () => (await this.allocateWorkerSessionWorkspaceIdentity({
      workerSessionId,
      mainPath: main.path,
      worktreesRoot,
      worktrees: snapshot.worktrees
    })));
    const { suffix, branchName, targetPath } = identity;
    if (await pathExists(targetPath)) {
      const existingSnapshot = await this.operationSnapshot(targetPath, input).catch(() => {
        throw new Error(`The worktree target path already exists: ${targetPath}`);
      });
      snapshot.worktrees = existingSnapshot.worktrees;
      (await this.store.upsertGitWorkspaceSnapshot(existingSnapshot));
    }
    const matchingBranch = (worktree) => worktree.branchName === branchName;
    const matchingPath = (worktree) => resolve(worktree.path) === targetPath;
    const resolveExisting = (worktrees) => {
      const byBranch = worktrees.find(matchingBranch);
      const byPath = worktrees.find(matchingPath);
      if (byPath && byPath.branchName !== branchName) {
        throw new Error(`The Task Worktree path is already bound to branch ${byPath.branchName ?? "<detached>"}.`);
      }
      return byBranch ?? byPath;
    };
    let existing = resolveExisting(snapshot.worktrees);
    await assertTaskWorktree(this.store, repositoryId, existing ?? { branchName }, projectId);
    await assertGitBindingCurrent(this.store, binding);
    if (existing?.availability === "available") {
      return presentEnsuredWorkerSessionWorkspace(existing, true, null);
    }

    if (existing) await gitWriteBinding.run(binding, () => this.removeMissingWorktreeRegistration(main.path, existing));

    await assertPathMissing(targetPath);
    const branchExists = await measureStartup(timing, "git.branch-exists", async () => (await this.gitSucceeds(main.path, [
      "show-ref", "--verify", `refs/heads/${branchName}`
    ])));
    const checkout = branchExists ? { targetPath, branch: branchName } : { targetPath, newBranch: branchName, baseRef: main.headOid };
    await assertGitBindingCurrent(this.store, binding);
    try {
      this.invalidateInspectionCache(input.repositoryId, "create_task_worktree");
      await measureStartup(timing, "git.worktree-add", () => gitWriteBinding.run(binding,
        () => createGitWorktree(this.runGit.bind(this), main.path, checkout, input.onDirectoryReady)));
    } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
      throw new Error(safeGitError(error, "Could not create the Task Worktree"));
    }

    const updated = await measureStartup(timing, "git.inventory.after-create", async () => (await this.operationSnapshot(targetPath, input)));
    (await this.store.upsertGitWorkspaceSnapshot(updated));
    const created = resolveExisting(updated.worktrees);
    if (!created || created.availability !== "available") {
      throw new Error("The Task Worktree was created but could not be inventoried.");
    }
    if (identity.compact) await publishRepositoryPrivateState(main.canonicalPath || main.path,
      ownerStatePath(suffix), { workerSessionId });
    const sharedAgentConfiguration = null;
    return presentEnsuredWorkerSessionWorkspace(created, false, sharedAgentConfiguration);
  }

  async allocateWorkerSessionWorkspaceIdentity({ workerSessionId, mainPath, worktreesRoot, worktrees }) {
    await migrateRepositoryGitState(mainPath, (cwd, args) => this.runGit(cwd, args).then(result => String(result.stdout ?? "")));
    const legacySuffix = taskWorkspaceSuffix(workerSessionId);
    const legacyBranch = `task/${legacySuffix}`;
    const legacyPath = resolve(worktreesRoot, legacySuffix);
    if (await pathExists(legacyPath) || worktrees.some((worktree) =>
      worktree.branchName === legacyBranch || resolve(worktree.path) === legacyPath)) {
      return { suffix: legacySuffix, branchName: legacyBranch, targetPath: legacyPath, compact: false };
    }

    const compactCandidates = compactWorkerSessionWorkspaceSuffixes(workerSessionId);
    if (compactCandidates.length === 0 && legacySuffix.length > 16) {
      const digest = createHash("sha256").update(workerSessionId).digest("hex");
      for (let offset = 0; offset <= 48; offset += 8) compactCandidates.push(digest.slice(offset, offset + 8));
    }
    if (compactCandidates.length === 0) {
      return { suffix: legacySuffix, branchName: legacyBranch, targetPath: legacyPath, compact: false };
    }
    for (const suffix of compactCandidates) {
      const branchName = `task/${suffix}`;
      const targetPath = resolve(worktreesRoot, suffix);
      const byBranch = worktrees.find((worktree) => worktree.branchName === branchName);
      const byPath = worktrees.find((worktree) => resolve(worktree.path) === targetPath);
      if (byBranch && byPath && byBranch.worktreeId !== byPath.worktreeId) continue;
      const existing = byBranch ?? byPath;
      const ownership = await readRepositoryPrivateState(mainPath, ownerStatePath(suffix));
      const configuredOwner = ownership?.workerSessionId;
      // A pre-cutover or incomplete receipt cannot authorize reuse of this path.
      if (ownership !== null && configuredOwner !== workerSessionId) continue;
      if (existing) {
        if (configuredOwner === workerSessionId) {
          return { suffix, branchName, targetPath, compact: true };
        }
        continue;
      }
      if (await pathExists(targetPath)) {
        if (configuredOwner === workerSessionId) return { suffix, branchName, targetPath, compact: true };
        continue;
      }
      const branchExists = await this.gitSucceeds(mainPath, [
        "show-ref", "--verify", `refs/heads/${branchName}`
      ]);
      if (branchExists && configuredOwner !== workerSessionId) continue;
      return { suffix, branchName, targetPath, compact: true };
    }
    throw new Error("Could not allocate a unique compact Task Worktree name.");
  }

  async inspectLegacyConflict(input) {
    const snapshot = await this.operationSnapshot(input.mainPath, input);
    const target = await this.#resolveIntegrationTarget({...input, expectedMainHead:undefined}, snapshot);
    if (!input.targetBranchName || target.branchName !== input.targetBranchName)
      throw integrationGitError("INTEGRATION_TARGET_CHANGED", "父工作树分支已变化，请核对原作业的目标分支。");
    const state = await this.integrationOperationState(target.path);
    if (!state && target.headOid === input.expectedMainHead) return null;
    if (state !== "merge") throw integrationGitError("LEGACY_MERGE_EVIDENCE_MISSING",
      "父工作树缺少原作业的合并现场，请核对当前提交并重新规划合入。");
    await this.#checkLegacyMergeIndex(target.path, input, target.headOid);
    return target.headOid;
  }

  async #originalConflictFilesIntact(path) {
    if (!await this.gitSucceeds(path, ["rev-parse", "--verify", "AUTO_MERGE"])) return false;
    const paths = (await this.gitOutput(path, ["diff", "--diff-filter=U", "--name-only", "-z"])).split("\0").filter(Boolean);
    if (!paths.length) return false;
    // Git checks whether abort can update the remaining paths. Protect manual
    // resolutions, including ones already staged, before giving it control.
    return await this.gitSucceeds(path, ["diff", "--cached", "--quiet", "--diff-filter=ACDMRT", "AUTO_MERGE", "--"])
      && await this.gitSucceeds(path, ["diff", "--quiet", "AUTO_MERGE", "--", ...paths.map(name => ":(literal)" + name)]);
  }

  async #checkLegacyMergeIndex(path, input, head) {
    const branch = (await this.gitOutput(path, ["symbolic-ref","--short","HEAD"])).trim();
    const mergePath = (await this.gitOutput(path, ["rev-parse","--git-path","MERGE_HEAD"])).trim();
    const merging = (await readFile(resolve(path,mergePath),"utf8")).trim();
    if (branch !== input.targetBranchName || merging !== input.sourceHead)
      throw integrationGitError("UNRELATED_MERGE_IN_PROGRESS", "当前分支或 MERGE_HEAD 与原作业不同，请先处理当前合并。");
    if (!await this.gitSucceeds(path, ["rev-parse","--verify","ORIG_HEAD"]) ||
        (await this.gitOutput(path, ["rev-parse","ORIG_HEAD"])).trim() !== head)
      throw integrationGitError("LEGACY_MERGE_BASE_CHANGED", "ORIG_HEAD 与父工作树 HEAD 不一致，请核对合并起点。");
    const actual = (await this.gitOutput(path, ["diff","--name-only","--diff-filter=U","-z"])).split("\0").filter(Boolean).sort();
    const expected = [...(input.conflictFiles ?? [])].sort();
    if (!expected.length || actual.length !== expected.length || actual.some((name,i) => name !== expected[i])
        || !await this.#originalConflictFilesIntact(path))
      throw integrationGitError("INTEGRATION_CONFLICT_EDITS_PRESENT",
        "冲突路径、暂存区或文件内容已变化，或缺少 AUTO_MERGE 记录。已保留现场，请在父工作树完成或保存当前处理后重试。");
  }

  async prepareIntegrationConflictResolutionForRepository(input) {
    const snapshot = await this.operationSnapshot(absolutePath(input.workingDirectory), input);
    if (snapshot.repository.id !== input.repositoryId) {
      throw integrationGitError("REPOSITORY_IDENTITY_CHANGED", "The integration project identity changed.");
    }
    const main = await this.#resolveIntegrationTarget({ ...input, expectedMainHead: undefined,
      expectedTargetHead: undefined, targetPath: input.targetPath ?? input.mainPath ?? input.workingDirectory }, snapshot);
    if (!main) throw integrationGitError("MAIN_UNAVAILABLE", "The repository's main worktree is unavailable.");
    const operationState = await this.integrationOperationState(main.path);
    if (operationState && operationState !== "merge") {
      throw integrationGitError(
        "GIT_OPERATION_IN_PROGRESS",
        `main has an unrelated ${operationState} operation in progress.`
      );
    }
    const mainHead = (await this.gitOutput(main.path, ["rev-parse", "--verify", "HEAD"])).trim();
    if (!operationState) {
      await this.#assertNoUnfinishedGitOperation(main.path);
      if (await this.gitSucceeds(main.path, ["merge-base", "--is-ancestor", input.sourceHead, "HEAD"])) {
        const parents = (await this.gitOutput(main.path, ["rev-list", "--parents", "-n", "1", "HEAD"])).trim().split(/\s+/).slice(1);
        if (mainHead === input.expectedMainHead || (parents.length === 2
          && parents[0] === input.expectedMainHead && parents[1] === input.sourceHead)) {
          await this.#restoreLegacyIntegrationStash(input, main.path, input.expectedMainHead);
          return { alreadyResolved: true, mainHead };
        }
      }
      if (mainHead !== input.expectedMainHead) throw integrationGitError("MAIN_HEAD_CHANGED",
        `Integration target ${main.branchName} changed.\nExpected HEAD: ${input.expectedMainHead}\nActual HEAD: ${mainHead}`);
      await this.#restoreLegacyIntegrationStash(input, main.path, mainHead);
      const workspace = await this.createIntegrationWorktreeForRepository({
        repositoryId: input.repositoryId,
        workingDirectory: main.path,
        targetWorktreeId: main.worktreeId, targetPath: main.path, expectedTargetHead: input.expectedMainHead,
        runId: input.jobId
      });
      return workspace;
    }
    const mergeHead = (await this.gitOutput(main.path, ["rev-parse", "--verify", "MERGE_HEAD"])).trim();
    if (mergeHead !== input.sourceHead) {
      throw integrationGitError(
        "UNRELATED_MERGE_IN_PROGRESS",
        "main contains a merge for a different source. Resolve it manually before continuing."
      );
    }
    if (mainHead !== input.expectedMainHead) {
      throw integrationGitError("MAIN_HEAD_CHANGED", "main HEAD changed after the integration conflict was recorded.");
    }
    const conflicts = (await this.gitOutput(main.path, ["diff", "--name-only", "--diff-filter=U"]))
      .split(/\r?\n/).map((value) => value.trim()).filter(Boolean);
    if (input.recoveredConflictBaseline) await this.#checkLegacyMergeIndex(main.path,input,mainHead);
    if (conflicts.length === 0) {
      return { readyForRetry: true, mainHead };
    }
    await this.abortIntegrationMerge({ ...input, mainPath: main.path });
    return (await this.createIntegrationWorktreeForRepository({
      repositoryId: input.repositoryId,
      workingDirectory: main.path,
      targetWorktreeId: main.worktreeId, targetPath: main.path, expectedTargetHead: input.expectedMainHead,
      runId: input.jobId
    }));
  }

  async inspectIntegrationConflictResolutionForRepository(input) {
    const workspacePath = absolutePath(input.workspace?.path);
    try {
      await access(workspacePath);
    } catch {
      throw integrationGitError(
        "RESOLUTION_WORKTREE_UNAVAILABLE",
        "The dedicated conflict-resolution Worktree no longer exists. Restart conflict handling to create a replacement Worktree."
      );
    }
    const snapshot = await this.operationSnapshot(workspacePath, input);
    if (snapshot.repository.id !== input.repositoryId) {
      throw integrationGitError("RESOLUTION_REPOSITORY_CHANGED", "The conflict-resolution Worktree belongs to a different repository.");
    }
    const main = await this.#resolveIntegrationTarget(
      input.remainingHeads ? { ...input, expectedMainHead: undefined } : input, snapshot);
    const workspace = snapshot.worktrees.find((worktree) => (
      worktree.availability === "available"
        && (worktree.worktreeId === input.workspace?.worktreeId || resolve(worktree.path) === workspacePath)
    ));
    if (!main) throw integrationGitError("MAIN_UNAVAILABLE", "The repository's main worktree is unavailable.");
    if (!workspace || workspace.isMain || workspace.worktreeId === main.worktreeId) {
      throw integrationGitError("RESOLUTION_WORKTREE_UNAVAILABLE", "The dedicated conflict-resolution Worktree is unavailable.");
    }
    if (input.workspace?.branchName && workspace.branchName !== input.workspace.branchName) {
      throw integrationGitError("RESOLUTION_BRANCH_CHANGED", "The conflict-resolution Worktree is no longer on its recorded Integration branch.");
    }

    const mainHead = main.headOid;
    await this.#assertNoUnfinishedGitOperation(main.path);
    if ((input.recoveredConflictBaseline || input.remainingHeads) && main.branchName !== input.targetBranchName)
      throw integrationGitError("INTEGRATION_TARGET_CHANGED","目标工作树分支已变化，请重新核对目标。");
    const published = mainHead !== input.expectedMainHead;
    if (published && !input.remainingHeads) {
      throw integrationGitError(
        "MAIN_HEAD_CHANGED",
        "The recorded integration target changed while the conflict Session was working. The result was preserved; review a fresh plan before continuing."
      );
    }

    const workspaceOperation = await this.integrationOperationState(workspace.path);
    if (workspaceOperation && !(input.remainingHeads && workspaceOperation === "merge")) {
      throw integrationGitError("GIT_OPERATION_IN_PROGRESS", `The conflict Worktree has an unfinished ${workspaceOperation} operation.`);
    }
    if (!workspaceOperation) {
      const trackedDirty = !await this.gitSucceeds(workspace.path, ["diff", "--quiet"])
        || !await this.gitSucceeds(workspace.path, ["diff", "--cached", "--quiet"]);
      const untracked = changedFilesFromPorcelain(
        await this.gitOutput(workspace.path, ["status", "--porcelain=v1", "--untracked-files=all"])
      ).filter((path) => !DEFAULT_SHARED_AGENT_CONFIGURATION_PATHS.includes(path));
      if (trackedDirty || untracked.length > 0) {
        throw integrationGitError(
          "RESOLUTION_WORKTREE_DIRTY",
          "The conflict result still has uncommitted project files. Include the resolved changes in a commit before publishing it."
        );
      }
    }

    const resolvedHead = (await this.gitOutput(workspace.path, ["rev-parse", "--verify", "HEAD"])).trim();
    if (!await this.gitSucceeds(workspace.path, ["merge-base", "--is-ancestor", input.expectedMainHead, resolvedHead])) {
      throw integrationGitError("RESOLUTION_BASE_MISSING", "The Agent result is not based on the recorded integration target revision.");
    }
    if (input.remainingHeads) {
      // A delegated fast-forward may have finished before the Session event or a backend restart.
      // Never publish over a different target. A later descendant is safe to acknowledge only.
      if (published && resolvedHead !== mainHead &&
          !await this.gitSucceeds(main.path, ["merge-base", "--is-ancestor", resolvedHead, mainHead])) {
        throw integrationGitError("MAIN_HEAD_CHANGED", "目标分支已变化且未包含本次解决提交，已保留现场。");
      }
      const missingHeads = await this.#missingIntegrationHeads(main.path, published ? mainHead : resolvedHead, [...new Set(input.remainingHeads)]);
      if (workspaceOperation === "merge") {
        // An unfinished merge is only eligible for continuation, never promotion.
        const file = (await this.gitOutput(workspace.path, ["rev-parse", "--git-path", "MERGE_HEAD"])).trim();
        if (!missingHeads.includes((await readFile(resolve(workspace.path, file), "utf8")).trim())) {
          throw integrationGitError("UNRELATED_MERGE_IN_PROGRESS", "专用工作树中正在合并其他提交，已保留现场。");
        }
      }
      if (published && missingHeads.length && mainHead !== resolvedHead) {
        throw integrationGitError("MAIN_HEAD_CHANGED", "目标分支在合并期间发生变化，仍有来源未合入。");
      }
      if (published) {
        await this.assertCommitHasNoMainLinkedAgentConfiguration(workspace.path, main.path, resolvedHead);
        await this.assertIntegrationTreePolicy(main.path, resolvedHead, input.expectedMainHead);
      }
      return { resolvedHead, mainHead, published, missingHeads };
    }
    if (!await this.gitSucceeds(workspace.path, ["merge-base", "--is-ancestor", input.sourceHead, resolvedHead])) {
      throw integrationGitError("RESOLUTION_SOURCE_MISSING", "The Agent result does not contain the conflicted source changes.");
    }
    if (resolvedHead === input.expectedMainHead) {
      throw integrationGitError("RESOLUTION_COMMIT_MISSING", "The conflict Agent did not create a resolved Integration commit.");
    }
    return {
      resolvedHead,
      mainHead,
      workspaceId: workspace.worktreeId,
      workspacePath: workspace.path,
      branchName: workspace.branchName
    };
  }

  async #sourceTarget(input) {
    const { repositoryId, sourceWorktreeId, projectId } = input;
    const binding = await sourceGitBinding(this.store, repositoryId, [sourceWorktreeId], projectId, input.projectGitBinding);
    if (binding && input.targetWorktreeId && input.targetWorktreeId !== binding.worktreeId) throw gitTargetError();
    const snapshot = await this.operationSnapshot(input.workingDirectory, { ...input, targetWorktreeId: binding?.worktreeId });
    if (snapshot.repository.id !== repositoryId) throw gitTargetError("PROJECT_GIT_SCOPE_MISMATCH");
    const source = snapshot.worktrees.find(tree => tree.worktreeId === sourceWorktreeId);
    const main = maintenanceTree(snapshot.worktrees, binding);
    if (!main || main.availability !== "available") throw new Error("The repository's main worktree is unavailable.");
    if (source) await assertTaskWorktree(this.store, repositoryId, source, projectId);
    if (!binding && maintenanceBinding(await this.store.listProjectGitBindings?.(repositoryId) ?? [], main)) {
      throw gitTargetError("PROJECT_GIT_SCOPE_MISMATCH");
    }
    await assertGitBindingCurrent(this.store, binding);
    return { source, main, binding };
  }

  async mergeWorktreeIntoMain(input) {
    const logical = (await this.requireLogicalRoute(input.logicalSessionId));
    return (await this.mergeWorktreeIntoMainForRepository({
      ...input,
      projectId: await logicalProjectId(this.store, logical),
      repositoryId: logical.repositoryId,
      workingDirectory: logical.activeBinding?.boundCwd,
      sourceWorktreeId: input.sourceWorktreeId || logical.activeBinding?.worktreeId
    }));
  }

  async mergeWorktreeIntoMainForRepository(input) {
    (await this.store.assertStandaloneWorktreeMutation?.({worktreeIds:[input.sourceWorktreeId]}));
    const sourceWorktreeId = input.sourceWorktreeId;
    if (!input.repositoryId || !input.workingDirectory || !sourceWorktreeId) {
      throw new Error("The Session is not attached to a mergeable Git worktree.");
    }
    const { source, main, binding } = await this.#sourceTarget(input);
    if (!source || source.availability !== "available" || source.isMain) {
      throw new Error("The selected worktree is not an available non-main worktree.");
    }
    return gitWriteBinding.run(binding, () => this.#mergeWorktree(input, source, main));
  }

  async #mergeWorktree(input, source, main) {
    await this.#assertNoUnfinishedGitOperation(main.path);
    await this.#assertNoUnfinishedGitOperation(source.path);

    const sourceStatus = await this.gitOutput(source.path, ["status", "--porcelain=v1"]);
    let committed = false;
    let commitMessage = null;
    if (sourceStatus.trim()) {
      commitMessage = requiredCommitMessage(input.commitMessage);
      try {
        await this.runGit(source.path, ["add", "--all"]);
        await this.runGit(source.path, ["commit", "-m", commitMessage]);
        committed = true;
      } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
        const policyError = artifactMarkdownPolicyError(error);
        if (policyError) throw policyError;
        throw new Error(safeGitError(error, "Could not commit the worktree changes"));
      }
    }

    const sourceHead = (await this.gitOutput(source.path, ["rev-parse", "--verify", "HEAD"])).trim();
    const { mainHead, alreadyMerged } = await this.#mergeStandaloneWorktree(main.path, source.path, sourceHead);
    let sourceSynchronized = false;
    if (input.synchronizeSource === true && source.branchName) {
      try {
        await this.#assertNoUnfinishedGitOperation(source.path);
        await this.runGit(source.path, ["merge", "--no-autostash", "--ff-only", mainHead]);
        sourceSynchronized = true;
      } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
        throw new Error(safeGitError(error, "Merged into main, but could not synchronize the retained worktree"));
      }
    }
    this.invalidateInspectionCache(input.repositoryId);
    return {
      merged: !alreadyMerged,
      alreadyMerged,
      committed,
      commitMessage,
      sourceSynchronized,
      sourceHead,
      mainHead,
      sourceWorktreeId: source.worktreeId,
      sourceBranch: source.branchName,
      sourcePath: source.path,
      mainPath: main.path
    };
  }

  async synchronizeWorktreeWithMain(input) {
    const logical = (await this.requireLogicalRoute(input.logicalSessionId));
    return (await this.synchronizeWorktreeWithMainForRepository({
      ...input,
      projectId: await logicalProjectId(this.store, logical),
      repositoryId: logical.repositoryId,
      workingDirectory: logical.activeBinding?.boundCwd,
      sourceWorktreeId: input.sourceWorktreeId || logical.activeBinding?.worktreeId
    }));
  }

  async synchronizeWorktreeWithMainForRepository(input) {
    const sourceWorktreeId = input.sourceWorktreeId;
    await this.store.assertStandaloneWorktreeMutation?.({ worktreeIds: [sourceWorktreeId] });
    const registered = sourceWorktreeId && await this.store.getGitWorktree(sourceWorktreeId, input.repositoryId);
    if (!registered?.path || !input.repositoryId || !input.workingDirectory) {
      throw integrationGitError("WORKTREE_UNAVAILABLE", "Choose an available branch Worktree.");
    }
    const projectGitBinding = await sourceGitBinding(this.store, input.repositoryId, [sourceWorktreeId], input.projectId, input.projectGitBinding);
    return withWorktreeOperationLock(registered.path, () => gitWriteBinding.run(projectGitBinding,
      () => this.#synchronizeFromMainLocked({ ...input, projectGitBinding })));
  }

  async #synchronizeFromMainLocked(input) {
    const { sourceWorktreeId } = input;
    const { source, main } = await this.#sourceTarget(input);
    if (!source || source.availability !== "available" || source.isMain || !source.branchName) {
      throw new Error("The selected worktree is not an available branch worktree.");
    }
    if (input.expectedBranchName != null && input.expectedBranchName !== source.branchName) {
      throw integrationGitError("BRANCH_CHANGED", "The selected Worktree now checks out another branch.");
    }
    if (!main.headOid || !source.headOid) throw integrationGitError("NO_COMMITS", "Both branches need a commit before synchronization.");
    const operation = await this.integrationOperationState(source.path, source.gitDirCanonicalPath);
    if (operation) throw integrationGitError("GIT_OPERATION_IN_PROGRESS", `Finish the current ${operation} in ${source.branchName} before synchronizing.`);
    const alreadySynchronized = await this.revisionContains(source.path, main.headOid, source.headOid);
    if (!alreadySynchronized) {
      try {
        await this.runGit(source.path, ["merge", "--ff", "--no-squash", "--no-edit", "--commit", "--no-autostash", "--no-overwrite-ignore", main.headOid]);
      } catch (error) {
        if (isWorkspaceOutcomeUnknown(error)) throw error;
        const conflicts = (await this.gitOutput(source.path, ["diff", "--name-only", "--diff-filter=U", "-z"])).split("\0").filter(Boolean);
        throw integrationGitError(conflicts.length ? "GIT_MERGE_CONFLICT" : "GIT_SYNCHRONIZATION_FAILED",
          safeGitError(error, "Could not synchronize the worktree with main"), { conflictFiles: conflicts });
      }
    }
    this.invalidateInspectionCache(input.repositoryId);
    return {
      synchronized: !alreadySynchronized,
      alreadySynchronized,
      sourceWorktreeId,
      sourcePath: source.path,
      sourceBranch: source.branchName,
      mainHead: main.headOid
    };
  }

  async commitWorktreeChanges(input) {
    const logical = (await this.requireLogicalRoute(input.logicalSessionId));
    return (await this.commitWorktreeChangesForRepository({
      ...input,
      projectId: await logicalProjectId(this.store, logical),
      repositoryId: logical.repositoryId,
      workingDirectory: logical.activeBinding?.boundCwd
    }));
  }

  async commitWorktreeChangesForRepository(input) {
    if (!input.repositoryId || !input.workingDirectory || !input.sourceWorktreeId) {
      throw new Error("The Session is not attached to a committable Git repository.");
    }
    const snapshot = await this.operationSnapshot((await this.store.getGitWorktree(input.sourceWorktreeId, input.repositoryId))?.path ?? input.workingDirectory, { ...input, includeMain: false });
    if (snapshot.repository.id !== input.repositoryId) {
      throw new Error("The active workspace no longer belongs to the registered repository.");
    }
    const source = snapshot.worktrees.find((worktree) => worktree.worktreeId === input.sourceWorktreeId);
    if (!source || source.availability !== "available") {
      throw new Error("The selected worktree is unavailable.");
    }
    const binding = await sourceGitBinding(this.store, input.repositoryId, [input.sourceWorktreeId], input.projectId, input.projectGitBinding);
    if (binding?.worktreeId === source.worktreeId) maintenanceTree([source], binding);
    else await assertTaskWorktree(this.store, input.repositoryId, source, input.projectId);
    const status = await this.gitOutput(source.path, ["status", "--porcelain=v1"]);
    if (!status.trim()) throw new Error("The selected worktree has no uncommitted changes.");
    const commitMessage = requiredCommitMessage(input.commitMessage);
    try {
      await input.beforeStage?.();
      await gitWriteBinding.run(binding, () => this.runGit(source.path, ["add", "--all"]));
      await input.beforeCommit?.();
      await gitWriteBinding.run(binding, () => this.runGit(source.path, ["commit", "-m", commitMessage]));
    } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
      if(error?.code?.startsWith("COMMIT_REVIEW_")) throw error;
      const policyError = artifactMarkdownPolicyError(error);
      if (policyError) throw policyError;
      throw new Error(safeGitError(error, "Could not commit the worktree changes"));
    }
    const headOid = (await this.gitOutput(source.path, ["rev-parse", "--verify", "HEAD"])).trim();
    this.invalidateInspectionCache(input.repositoryId);
    return {
      committed: true,
      commitMessage,
      headOid,
      sourceWorktreeId: source.worktreeId,
      sourceBranch: source.branchName,
      sourcePath: source.path
    };
  }

  async revisionContains(workingDirectory, ancestorRevision, descendantRevision) {
    if (!ancestorRevision || !descendantRevision) return false;
    return (await this.gitSucceeds(workingDirectory, [
      "merge-base", "--is-ancestor", ancestorRevision, descendantRevision
    ]));
  }

  async removeMergedWorktree(input) {
    const logical = (await this.requireLogicalRoute(input.logicalSessionId));
    return (await this.removeWorktreeForRepository({
      ...input,
      projectId: await logicalProjectId(this.store, logical),
      repositoryId: logical.repositoryId,
      workingDirectory: logical.activeBinding?.boundCwd
    }));
  }

  async staleRegistrationCapability(tree, workingDirectory) {
    const action = await staleRegistrationAction(tree);
    if (!action) return null;
    let blocker = null;
    if (maintenanceBinding(await this.store.listProjectGitBindings?.(tree.repositoryId) ?? [], tree)) {
      blocker = { code: "PROJECT_MAINTENANCE_WORKTREE", reason: "项目维护工作树禁止清理。" };
    } else if ((await this.store.listLogicalSessionsByWorkspaceId(tree.worktreeId)).length
      || (await this.store.readWorktreeDeliveryOwner(tree.worktreeId))) {
      blocker = { code: "WORKTREE_IN_USE", reason: "The stale registration still has a Session or Task binding." };
    } else if (((await this.store.listWorktreeIntegrationJobsForWorktree?.(tree.repositoryId, tree.worktreeId)) ?? [])
      .some(job => ["queued", "running", "paused", "cancellation_requested", "replanning"].includes(job.status))) {
      blocker = { code: "ACTIVE_WORKTREE_INTEGRATION_JOB", reason: "An integration job still uses this Worktree." };
    } else if (tree.headOid && !(await this.gitOutput(workingDirectory,
      ["for-each-ref", `--contains=${tree.headOid}`, "--format=%(refname)"])).trim()) {
      blocker = { code: "UNREFERENCED_WORKTREE_HEAD", reason: "Preserve the Worktree commit in a branch before cleaning its registration." };
    }
    return { ...action, available: !blocker, blocker };
  }

  async removeStaleWorktreeRegistration(input) {
    return withWorktreeOperationLock(input.workingDirectory, async () => {
      (await this.store.assertStandaloneWorktreeMutation?.({ worktreeIds: [input.sourceWorktreeId] }));
      const snapshot = await this.operationSnapshot(input.workingDirectory, input);
      if (snapshot.repository.id !== input.repositoryId) throw deletionSafetyError("WORKTREE_SCOPE_CHANGED", "The repository identity changed. Refresh and retry.");
      const inventory = await this.repositoryInventory(input.workingDirectory, input.repositoryId, { force: true });
      const tree = inventory.byId.get(input.sourceWorktreeId);
      if (!tree || !(await staleRegistrationAction(tree))) {
        throw deletionSafetyError("WORKTREE_SCOPE_CHANGED", "The Worktree is no longer a removable stale registration. Refresh and retry.");
      }
      // Preserve every binding, including settled Sessions, for this operation.
      if ((await this.store.listLogicalSessionsByWorkspaceId(input.sourceWorktreeId)).length
        || (await this.store.readWorktreeDeliveryOwnerForRemoval(input.sourceWorktreeId))) {
        throw deletionSafetyError("WORKTREE_IN_USE", "The stale registration still has a Session or Task binding.");
      }
      const jobs = (await this.store.listWorktreeIntegrationJobsForWorktree?.(input.repositoryId, input.sourceWorktreeId)) ?? [];
      if (jobs.some(job => ["queued", "running", "paused", "cancellation_requested", "replanning"].includes(job.status))) {
        throw deletionSafetyError("ACTIVE_WORKTREE_INTEGRATION_JOB", "An integration job still uses this Worktree.");
      }
      // A detached HEAD may be the last reference to unmerged work. Do not
      // remove that registration unless another ref already retains its commit.
      if (tree.headOid && !(await this.gitOutput(input.workingDirectory,
        ["for-each-ref", `--contains=${tree.headOid}`, "--format=%(refname)"])).trim()) {
        throw deletionSafetyError("UNREFERENCED_WORKTREE_HEAD", "Preserve the Worktree commit in a branch before cleaning its registration.");
      }
      await assertTaskWorktree(this.store, input.repositoryId, tree, input.projectId);
      await gitWriteBinding.run(input.projectGitBinding, () => this.runGit(input.workingDirectory, ["worktree", "remove", tree.path]));
      this.invalidateInspectionCache(input.repositoryId);
      return { removed: true, registrationOnly: true, branchDeleted: false };
    });
  }

  async inspectWorkerSessionDeletionRecovery(operation) {
    return (await inspectTaskDeletionRecovery(this, operation));
  }

  async checkCleanupFiles(path, single = false) {
    // Git permits removal of ignored files. Keep --directory on the common
    // path so a dependency tree never needs to be enumerated just to reject it.
    const ignored = await this.gitOutput(path,
      ["ls-files","--others","--ignored","--exclude-standard","--directory","-z"]);
    const caches = [];
    const unsafe = () => deletionSafetyError("IGNORED_FILES_PRESENT","工作区有被 Git 忽略的文件，请检查后处理。");
    for (const entry of ignored.split("\0").filter(Boolean)) {
      if (single && isGeneratedCacheFile(entry)) continue;
      if (single && /(?:^|\/)node_modules\/$/.test(entry)) {
        const entries = await readdir(resolve(path,entry), {withFileTypes:true});
        if (entries.length !== 1 || entries[0].name !== ".cache" || !entries[0].isDirectory()) throw unsafe();
        caches.push(":(literal)" + entry + ".cache/");
        continue;
      }
      if (single && /(?:^|\/)(?:\.build|DerivedData|__pycache__|node_modules\/\.cache)\/$/.test(entry)) {
        caches.push(":(literal)" + entry);
        continue;
      }
      if (entry === ".corptie/" || entry === ".corptie/.gitignore") {
        const root = resolve(path,".corptie");
        if ((await lstat(root)).isDirectory() && (await readdir(root)).length === 1) {
          const marker = resolve(root,".gitignore");
          const stat = await lstat(marker);
          if (stat.isFile() && stat.size <= 3 && (await readFile(marker,"utf8")).trim() === "*") continue;
        }
      }
      throw unsafe();
    }
    if (caches.length) {
      const files = await this.gitOutput(path, ["ls-files","--others","--ignored","--exclude-standard","-z","--",...caches]);
      for (const file of files.split("\0")) if (file && !isGeneratedCacheFile(file)) throw unsafe();
    }
  }

  async removeWorktreeForRepository(input, startupAllocation = null) {
    (await this.store.assertStandaloneWorktreeMutation?.({worktreeIds:[input.sourceWorktreeId], workerSessionDeletionOperationId: input.taskDeletionOperationId}));
    const operation = input.taskDeletionOperationId && (await this.store.getWorkerSessionDeletionOperation(input.taskDeletionOperationId));
    const target = operation?.input?.target;
    if (input.taskDeletionOperationId && (!target || operation.state !== "running" || operation.workerSessionId !== target.workerSessionId
      || target.worktreeId !== input.sourceWorktreeId || target.repositoryId !== input.repositoryId)) {
      throw deletionSafetyError("TASK_DELETE_SCOPE_INVALID", "删除作业不拥有这个 Worktree。");
    }
    const strictCleanup = operation?.input?.quickCleanup === true;
    const discard = operation && isTaskDeletionUser(operation.input.actor) && !strictCleanup
      && operation.input.mode === "force" && operation.input.acknowledgeDataLoss === true
      && input.forceDeleteUnmerged && input.acknowledgeIrrecoverable;
    const task = target && await this.store.getWorkerSession(target.workerSessionId);
    const projectId = task?.project_id ?? input.projectId;
    const binding = await sourceGitBinding(this.store, input.repositoryId, [input.sourceWorktreeId], projectId,
      target?.projectGitBinding ?? input.projectGitBinding);
    await assertTaskWorktree(this.store, input.repositoryId, { worktreeId: input.sourceWorktreeId, branchName: target?.branchName }, projectId);
    if (target) {
      const delivery = (await this.store.getWorkerSessionDeliveryBinding?.(target.workerSessionId));
      if (task?.deletion_status !== "deleting" || operation.input.deleteWorktree === false ||
          delivery && (delivery.worktree_id !== input.sourceWorktreeId || delivery.repository_id !== target.repositoryId)) {
        throw deletionSafetyError("TASK_DELETE_SCOPE_INVALID", "删除作业与当前 Task 的 Worktree 不符。");
      }
    }
    const activeJob = (await this.store.listWorktreeIntegrationJobsForWorktree?.(input.repositoryId,input.sourceWorktreeId))
      ?.find(job => integrationOccupiesWorktree(job, input.sourceWorktreeId));
    if (activeJob) {
      throw deletionSafetyError("ACTIVE_WORKTREE_INTEGRATION_JOB", `工作树 ${input.sourceWorktreeId} 正由 Git 作业 ${activeJob.id} 使用（${activeJob.phase}）。`);
    }
    if (operation) {
      if ((await (this.taskDeletionProcessProbe ?? worktreeProcesses)(target.path)).length) {
        throw deletionSafetyError("TASK_BACKGROUND_WORK_RUNNING", "后台进程仍使用工作区，请等待退出后继续清理。");
      }
      const recovery = (operation.result?.cleanup || operation.input.resumeCleanup) && await this.inspectWorkerSessionDeletionRecovery(operation);
      if (strictCleanup && recovery) throw deletionSafetyError("CLEANUP_SCOPE_CHANGED", "工作区已变化，需要检查清理进度。");
      if (recovery) return gitWriteBinding.run(binding, () => resumeTaskDeletionCleanup(this, operation, recovery));
    }
    const sourceWorktreeId = input.sourceWorktreeId;
    const source = (await this.store.getGitWorktree(sourceWorktreeId, input.repositoryId));
    if (!source || source.repositoryId !== input.repositoryId || source.isMain) {
      throw new Error("The selected worktree does not belong to this project.");
    }
    const ignoredLogicalSessionIds = new Set(input.ignoreLogicalSessionIds ?? []);
    for (const route of await this.store.listLogicalSessionsByWorkspaceId(sourceWorktreeId)) {
      if (target) {
        if (target.sessionIds?.includes(route.legacySessionId)
            && (route.workerSessionId ?? (await this.store.getSession(route.legacySessionId))?.workerSessionId) === target.workerSessionId) continue;
      } else if (ignoredLogicalSessionIds.has(route.logicalSessionId)) {
        if (!input.requireArchivedSessions) continue;
        const session = route.legacySessionId ? await this.store.getSession(route.legacySessionId) : null;
        if (route.archived && session?.archived && !(await readSessionCleanupReason(this.store, session))) continue;
      }
      const error = new Error("The Worktree is being used by a Session. Switch or remove the Session before deleting it.");
      error.code = "WORKTREE_IN_USE";
      throw error;
    }
    const conflictCleanup = operation?.input.actor?.type === "conflict_cleanup";
    const cleanupJob = conflictCleanup ? await this.store.getWorktreeIntegrationJob(operation.input.actor.id) : null;
    const destination = conflictCleanup && conflictCleanupDestination(cleanupJob, sourceWorktreeId);
    if (cleanupJob?.details.plan.projectGitBinding) await assertGitBindingCurrent(this.store, cleanupJob.details.plan.projectGitBinding);
    const snapshot = await this.operationSnapshot(input.workingDirectory, { ...input,
      worktreeIds: [binding?.worktreeId, destination?.worktreeId].filter(Boolean) });
    if (snapshot.repository.id !== input.repositoryId) throw gitTargetError("PROJECT_GIT_SCOPE_MISMATCH");
    const main = maintenanceTree(snapshot.worktrees, binding);
    if (!main || main.availability !== "available") throw new Error("The repository's main worktree is unavailable.");
    const currentSource = snapshot.worktrees.find((worktree) => {
      return worktree.worktreeId === sourceWorktreeId && worktree.availability === "available";
    });
    if (!currentSource || currentSource.isMain || currentSource.worktreeId === main.worktreeId) {
      throw new Error("The selected worktree is no longer available.");
    }
    const startupCleanup = operation?.input.actor?.type === "startup_cleanup";
    if (target && !strictCleanup && !conflictCleanup && !startupCleanup && (currentSource.path !== target.path || currentSource.branchName !== target.branchName
        || target.headOid && currentSource.headOid !== target.headOid))
      throw deletionSafetyError("TASK_DELETE_SCOPE_INVALID","工作区或分支已更换，已保留现场。");
    const dirty = !discard && Boolean((await this.gitOutput(currentSource.path, ["status", "--porcelain=v1"])).trim());
    const operationState = !discard && await this.integrationOperationState(currentSource.path);
    const conflicts = discard ? [] : (await this.gitOutput(currentSource.path, ["diff", "--name-only", "--diff-filter=U"]))
      .split(/\r?\n/).map((value) => value.trim()).filter(Boolean);
    let merged;
    if (discard) merged = null;
    else if (conflictCleanup) {
      const owner = cleanupJob.details.conflictAutomation;
      const goal = snapshot.worktrees.find(tree => tree.worktreeId === destination.worktreeId && tree.availability === "available");
      if (owner?.workerSessionId !== target.workerSessionId || owner.workspaceId !== sourceWorktreeId ||
          currentSource.headOid !== target.headOid || currentSource.branchName !== target.branchName ||
          dirty || operationState || currentSource.isLocked || conflicts.length || !goal ||
          (destination.branchName && goal.branchName !== destination.branchName)) {
        throw deletionSafetyError("CONFLICT_CLEANUP_WORKTREE_CHANGED","目标分支或临时工作树已变化，已保留现场。");
      }
      merged = await this.revisionContains(goal.path, currentSource.headOid, "HEAD");
      if (!merged) throw deletionSafetyError("CONFLICT_CLEANUP_WORKTREE_CHANGED","无法确认合并目标已包含临时分支的最新提交，已保留现场。");
    } else if (startupAllocation) {
      if (!startupAllocation.sourceCommitOid || currentSource.headOid !== startupAllocation.sourceCommitOid ||
          currentSource.branchName !== startupAllocation.headIdentity.branch || dirty)
        throw deletionSafetyError("STARTUP_WORKTREE_CHANGED", "创建失败的工作树含有新的改动，已保留现场。");
      merged = true;
    } else if (startupCleanup) {
      if (currentSource.headOid !== target.headOid || currentSource.branchName !== target.branchName || dirty || operationState || conflicts.length || currentSource.isLocked)
        throw deletionSafetyError("STARTUP_WORKTREE_CHANGED", "创建失败的工作树已变化，已保留现场。");
      merged = true;
    } else if (task?.parent_logical_session_id) {
      merged = (await this.workerSessionDeletionDeliveryComparison(target.workerSessionId, currentSource)).delivered;
    } else {
      merged = await this.revisionContains(main.path, currentSource.headOid, main.headOid);
    }
    let discardedCommitCount = 0;
    if (merged === false) {
      const counts = await this.gitOutput(main.path, [
        "rev-list", "--left-right", "--count", `${main.headOid}...${currentSource.headOid}`
      ]);
      discardedCommitCount = Number(counts.trim().split(/\s+/)[1]) || 0;
    }
    const childDelivery = operation?.input.actor?.type === "child_delivery";
    if (childDelivery && (dirty || !merged)) {
      throw deletionSafetyError("CHILD_DELIVERY_NEW_CHANGES", "子工作树有新的改动需要合入父树，目录已保留。");
    }
    const requiresForceConfirmation = Boolean(discard || !merged || dirty);
    if ((target && !discard) || input.safeOnly === true || (binding && !target && !(input.forceDeleteUnmerged && input.acknowledgeIrrecoverable))) {
      let error = null;
      if (currentSource.isLocked) error = deletionSafetyError("WORKTREE_LOCKED", currentSource.lockReason || "This Worktree is locked by another operation.");
      else if (currentSource.isPrunable) error = deletionSafetyError("WORKTREE_PRUNABLE", currentSource.pruneReason || "This Worktree has invalid or prunable Git metadata.");
      else if (operationState) error = deletionSafetyError("GIT_OPERATION_IN_PROGRESS", `A ${operationState} operation is in progress in this Worktree.`);
      else if (conflicts.length > 0) error = deletionSafetyError("UNRESOLVED_CONFLICTS", "This Worktree contains unresolved conflicts.");
      else if (dirty) error = deletionSafetyError("UNCOMMITTED_CHANGES", "This Worktree has uncommitted changes. Commit or discard them before deleting it.");
      else if (!merged) error = deletionSafetyError("NOT_MERGED_INTO_MAIN", "This Worktree has commits that are not merged into main.");
      else if (currentSource.isDetached || !currentSource.branchName) error = deletionSafetyError("WORKTREE_BRANCH_AMBIGUOUS", "The branch for this Worktree cannot be determined safely.");
      if (error) throw error;
    }
    await assertTaskWorktree(this.store, input.repositoryId, currentSource, projectId);
    await assertGitBindingCurrent(this.store, binding);
    const directoryIdentity = operation ? await deletionDirectoryIdentity(currentSource.path) : null;
    if (target?.directory && directoryKey(directoryIdentity) !== target.directory)
      throw deletionSafetyError("TASK_DELETE_SCOPE_INVALID","原工作区目录已更换。");
    if (strictCleanup) {
      if (currentSource.path !== target.path || currentSource.headOid !== target.headOid
          || currentSource.branchName !== target.branchName || !directoryIdentity || !target.directoryIdentity
          || Object.keys(directoryIdentity).some(key => directoryIdentity[key] !== target.directoryIdentity[key])) {
        throw deletionSafetyError("CLEANUP_SCOPE_CHANGED","工作区或分支已改变。");
      }
    }
    if (target && !discard) await this.checkCleanupFiles(currentSource.path, strictCleanup && operation.input.cleanupIntent === "single");
    if (operation) (await this.store.updateWorkerSessionDeletionOperation(operation.operationId, {
      stage: "worktree_cleanup", result: { ...operation.result, cleanup: { removalStarted: true,
        directoryIdentity, sourceHead: currentSource.headOid, sourceWorktreeId,
        sourcePath: currentSource.path, sourceBranch: currentSource.branchName,
        forced: requiresForceConfirmation, discardedCommitCount } }
    }));
    try {
      await gitWriteBinding.run(binding, () => this.runGit(main.path, ["worktree", "remove",
        ...(target && !discard || startupAllocation || binding && !requiresForceConfirmation ? [] : ["--force","--force"]), currentSource.path]));
    } catch (error) {
      if (childDelivery && !isWorkspaceOutcomeUnknown(error) && /contains modified or untracked files/i.test(error.stderr ?? error.message)) {
        throw deletionSafetyError("CHILD_DELIVERY_NEW_CHANGES", "Git 在删除前发现新增改动，已保留子工作树。");
      }
      throw error;
    }
    if (operation) (await this.store.updateWorkerSessionDeletionOperation(operation.operationId, {
      stage: "branch_cleanup", result: { ...operation.result, cleanup: { worktreeRemoved: true, directoryIdentity, sourceHead: currentSource.headOid,
        sourceWorktreeId, sourcePath: currentSource.path, sourceBranch: currentSource.branchName,
        forced: requiresForceConfirmation, discardedCommitCount } }
    }));
    let branchDeleted = false;
    if (input.deleteBranch !== false && currentSource.branchName) {
      // Parent-delivered commits need not be on main. The service has already
      // verified the exact child ref, so -D here removes only that local ref.
      await assertTaskWorktree(this.store, input.repositoryId, currentSource, projectId);
      if (target || binding || startupAllocation) {
        await gitWriteBinding.run(binding, () => this.runGit(main.path,["update-ref","-d","refs/heads/"+currentSource.branchName,currentSource.headOid]));
      } else {
        await this.runGit(main.path, ["branch", merged ? "-d" : "-D", currentSource.branchName]);
      }
      branchDeleted = true;
    }

    this.invalidateInspectionCache(input.repositoryId);
    return {
      removed: true,
      branchDeleted,
      forced: requiresForceConfirmation,
      discardedCommitCount,
      sourceWorktreeId,
      sourcePath: currentSource.path,
      sourceBranch: currentSource.branchName
    };
  }


  async removeMissingWorktreeRegistration(mainPath, target) {
    await assertTaskWorktree(this.store, target.repositoryId, target);
    if (target.isMain || target.isLocked || !target.path || !target.branchName)
      throw integrationGitError("WORKTREE_RESTORE_UNSAFE", "The missing Worktree registration is protected.");
    await lstat(target.path).then(() => {
      throw integrationGitError("WORKTREE_RESTORE_UNSAFE", "The target path now exists.");
    }, error => { if (error.code !== "ENOENT") throw error; });
    // Git removes only this exact missing registration; sibling Worktrees,
    // including unavailable removable-media checkouts, are never pruned.
    await this.runGit(mainPath, ["worktree", "remove", target.path]);
  }

  async restoreMissingWorktree(input) {
    const logical = (await this.requireLogicalRoute(input.logicalSessionId));
    const source = logical.activeWorkspaceId
      ? (await this.store.getGitWorktree(logical.activeWorkspaceId, logical.repositoryId))
      : null;
    if (!source || source.isMain || !source.path || !source.branchName) {
      throw new Error("The missing workspace does not have a restorable Git branch.");
    }
    try {
      await access(source.path);
      throw new Error("The original workspace path still exists. Remove the conflict before rebuilding it.");
    } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
      if (error?.code !== "ENOENT") throw error;
    }
    const binding = await sourceGitBinding(this.store, logical.repositoryId, [source.worktreeId], await logicalProjectId(this.store, logical));
    const knownMain = maintenanceTree(await this.store.listGitWorktrees(logical.repositoryId), binding);
    if (!knownMain?.path || knownMain.availability !== "available") throw new Error("The repository's main worktree is unavailable.");
    const branchExists = await this.gitSucceeds(knownMain.path, [
      "show-ref", "--verify", `refs/heads/${source.branchName}`
    ]);
    if (!branchExists) {
      throw new Error(`The original branch ${source.branchName} no longer exists.`);
    }
    await assertGitBindingCurrent(this.store, binding);
    await gitWriteBinding.run(binding, () => this.removeMissingWorktreeRegistration(knownMain.path, source));
    try {
      await gitWriteBinding.run(binding, () => createGitWorktree(this.runGit.bind(this), knownMain.path,
        { targetPath: source.path, branch: source.branchName }));
    } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
      throw new Error(safeGitError(error, "Could not rebuild the missing worktree"));
    }
    const updated = await this.operationSnapshot(source.path, input);
    (await this.store.upsertGitWorkspaceSnapshot(updated));
    const restored = updated.worktrees.find((worktree) => worktree.path === source.path);
    if (!restored || restored.availability !== "available") {
      throw new Error("Git rebuilt the worktree, but Corptie could not validate it.");
    }
    const sharedAgentConfiguration = null;
    return { restored, sharedAgentConfiguration };
  }

  async sessionDeletionPlan(logicalSessionId) {
    const logical = (await this.requireLogicalRoute(logicalSessionId));
    const activeCwd = logical.activeBinding?.boundCwd;
    if (!logical.repositoryId || !activeCwd || !logical.activeBinding?.worktreeId) {
      return { requiresWorktreeMerge: false };
    }

    const binding = await sourceGitBinding(this.store, logical.repositoryId, [logical.activeWorkspaceId], await logicalProjectId(this.store, logical));
    const snapshot = await this.operationSnapshot(activeCwd, { sourceWorktreeId: logical.activeWorkspaceId, targetWorktreeId: binding?.worktreeId });
    if (snapshot.repository.id !== logical.repositoryId) {
      throw new Error("The active workspace no longer belongs to the registered repository.");
    }
    const source = snapshot.worktrees.find((worktree) => {
      return worktree.worktreeId === logical.activeBinding.worktreeId;
    });
    if (!source || source.availability !== "available" || source.isMain || source.worktreeId === binding?.worktreeId) {
      return { requiresWorktreeMerge: false };
    }
    await assertTaskWorktree(this.store, logical.repositoryId, source);
    const main = maintenanceTree(snapshot.worktrees, binding);
    if (!binding && main && maintenanceBinding(await this.store.listProjectGitBindings?.(logical.repositoryId) ?? [], main)) {
      throw gitTargetError("PROJECT_GIT_SCOPE_MISMATCH");
    }
    if (!main || main.availability !== "available") {
      throw new Error("The repository's main worktree is unavailable.");
    }
    const status = await this.gitOutput(source.path, ["status", "--short"]);
    const diffStat = await this.gitOutput(source.path, ["diff", "--stat", "HEAD"]);
    return {
      requiresWorktreeMerge: true,
      ...(binding ? { projectGitBinding: binding } : {}),
      repositoryId: snapshot.repository.id,
      sourceWorktreeId: source.worktreeId,
      sourcePath: source.path,
      sourceBranch: source.branchName,
      mainWorktreeId: main.worktreeId,
      mainPath: main.path,
      mainBranch: main.branchName,
      hasUncommittedChanges: Boolean(status.trim()),
      statusSummary: status.trim(),
      diffStat: diffStat.trim()
    };
  }

  async mergeSessionWorktreeIntoMain(input) {
    const plan = await this.sessionDeletionPlan(input.logicalSessionId);
    await assertGitBindingCurrent(this.store, input.projectGitBinding ?? gitWriteBinding.getStore());
    (await this.store.assertStandaloneWorktreeMutation?.({worktreeIds:[plan.sourceWorktreeId]}));
    if (!plan.requiresWorktreeMerge) {
      throw new Error("The Session is not bound to a non-main Git worktree.");
    }
    return gitWriteBinding.run(plan.projectGitBinding, () => this.#mergeSessionPlan(input, plan));
  }

  async #mergeSessionPlan(input, plan) {
    await this.#assertNoUnfinishedGitOperation(plan.mainPath);
    await this.#assertNoUnfinishedGitOperation(plan.sourcePath);

    let committed = false;
    let commitMessage = null;
    if (plan.hasUncommittedChanges) {
      commitMessage = requiredCommitMessage(input.commitMessage);
      try {
        await this.runGit(plan.sourcePath, ["add", "--all"]);
        await this.runGit(plan.sourcePath, ["commit", "-m", commitMessage]);
        committed = true;
      } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
        throw new Error(safeGitError(error, "Could not commit the Session worktree changes"));
      }
    }

    const sourceHead = (await this.gitOutput(plan.sourcePath, ["rev-parse", "--verify", "HEAD"])).trim();
    const { mainHead } = await this.#mergeStandaloneWorktree(plan.mainPath, plan.sourcePath, sourceHead);
    return {
      merged: true,
      committed,
      commitMessage,
      sourceHead,
      mainHead,
      sourceWorktreeId: plan.sourceWorktreeId,
      sourceBranch: plan.sourceBranch,
      sourcePath: plan.sourcePath,
      mainPath: plan.mainPath
    };
  }

  async #mergeStandaloneWorktree(mainPath, sourcePath, sourceHead) {
    return withWorktreeOperationLock(mainPath, async () => {
      await this.#assertNoUnfinishedGitOperation(mainPath);
      const expectedMainHead = (await this.gitOutput(mainPath, ["rev-parse", "--verify", "HEAD"])).trim();
      const input = { mainPath, sourcePath, sourceHead, expectedMainHead };
      try {
        return await this.mergeIntegrationSourceLocked(input);
      } catch (error) {
        if (error.code === "MERGE_CONFLICT") {
          // The standalone path historically aborts its own conflict. The
          // guarded abort verifies ownership and preserves later edits.
          await this.abortIntegrationMergeLocked({ ...input, preserveTargetChanges: true });
          error.stdout = error.cause?.stdout;
          error.stderr = error.cause?.stderr;
        }
        throw error;
      }
    });
  }

  async requireLogicalRoute(logicalSessionId) {
    const logical = (await this.store.getLogicalSession(logicalSessionId));
    if (!logical?.activeBinding) {
      throw new Error(`Logical session ${logicalSessionId} has no active workspace route.`);
    }
    return logical;
  }

  async assertCommitHasNoMainLinkedAgentConfiguration(sourcePath, mainPath, revision) {
    const unsafePaths = [];
    for (const relativePath of [".corptie", ...DEFAULT_SHARED_AGENT_CONFIGURATION_PATHS]) {
      const entry = await this.gitOutput(sourcePath, [
        "ls-tree", revision, "--", relativePath
      ]);
      if (!entry.startsWith("120000 ")) continue;
      const linkTarget = await this.gitOutput(sourcePath, [
        "show", `${revision}:${relativePath}`
      ]);
      const resolvedTarget = resolve(dirname(resolve(sourcePath, relativePath)), linkTarget.trim());
      if (resolvedTarget === resolve(mainPath, relativePath)) unsafePaths.push(relativePath);
    }
    if (unsafePaths.length === 0) return;
    const error = new Error(
      `The Worktree commit contains local Agent configuration links that would point back to themselves in the main Worktree: ${unsafePaths.join(", ")}. Remove these links from Git tracking before merging.`
    );
    error.code = "GIT_SHARED_AGENT_LINK_MERGE_BLOCKED";
    error.paths = unsafePaths;
    throw error;
  }

  async resolveWorktreeCheckout(input, snapshot, targetPath) {
    if (input.detach === true) {
      const baseRef = await this.validatedCommitish(
        input.baseRef || "HEAD",
        snapshot.worktrees[0]?.path
      );
      return { targetPath, baseRef };
    }
    const branch = requiredBranch(input.branch);
    await this.execFile("git", ["check-ref-format", "--branch", branch], {
      encoding: "utf8",
      maxBuffer: 1024 * 1024
    }).catch(() => {
      throw new Error(`Invalid Git branch name: ${branch}`);
    });
    if (snapshot.worktrees.some((worktree) => {
      return worktree.availability === "available" && worktree.branchName === branch;
    })) {
      throw new Error(`Branch ${branch} is already checked out in another worktree.`);
    }
    if (input.createBranch === false) {
      await this.validatedCommitish(branch, snapshot.worktrees[0]?.path);
      return { targetPath, branch };
    }
    const baseRef = await this.validatedCommitish(
      input.baseRef || "HEAD",
      snapshot.worktrees[0]?.path
    );
    return { targetPath, newBranch: branch, baseRef };
  }

  async validatedCommitish(value, cwd) {
    const ref = typeof value === "string" && value.trim() ? value.trim() : "HEAD";
    if (ref.startsWith("-") || ref.includes("\0")) throw new Error("Invalid Git base ref.");
    try {
      await this.execFile("git", ["-C", cwd, "rev-parse", "--verify", `${ref}^{commit}`], {
        encoding: "utf8",
        maxBuffer: 1024 * 1024
      });
    } catch {
      throw new Error(`Git base ref is not a commit: ${ref}`);
    }
    return ref;
  }

  async runGit(cwd, arguments_, mergeJobId) {
    if (gitArgumentsMutateWorkspace(arguments_)) return withWorktreeOperationLock(cwd,async ()=>(await this.runGitLocked(cwd,arguments_,mergeJobId)));
    return (await this.runGitLocked(cwd,arguments_));
  }

  async runGitLocked(cwd,arguments_,mergeJobId) {
    if (this.ensureCommitGate && ["commit","merge","cherry-pick","rebase","am"].includes(arguments_?.[0])) {
      await assertGitBindingCurrent(this.store, gitWriteBinding.getStore());
      await this.ensureCommitGate(cwd, arguments_);
    }
    const mutates=gitArgumentsMutateWorkspace(arguments_);
    const identity = mutates ? await inspectGitWorkspace(cwd, { execFile: this.execFile }) : null;
    const repositoryId = identity?.repositoryId;
    let branch = null;
    if (usesCurrentGitBranch(arguments_)) {
      try {
        const result = await this.execFile("git",["-C",cwd,"symbolic-ref","--quiet","HEAD"],
          {encoding:"utf8",maxBuffer:1024});
        if (result?.stdout?.trim().startsWith("refs/heads/")) branch=result.stdout.trim();
      } catch { /* Detached or unreadable HEAD uses the exclusive claim. */ }
    }
    const execute = async () => {
      const directory = mutates ? await stat(cwd, { bigint: true }) : null;
      const binding = mutates && gitWriteBinding.getStore();
      if (binding) {
        if (binding.repositoryId !== repositoryId) throw gitTargetError();
        if (usesCurrentGitBranch(arguments_)) {
          const live = await this.gitOptionalOutput(cwd, ["symbolic-ref", "--quiet", "HEAD"]);
          if (identity.worktreeId === binding.worktreeId) {
            if (live !== `refs/heads/${binding.branchName}`) throw gitTargetError();
          } else {
            if (branch !== live) throw gitTargetError();
            await assertTaskWorktree(this.store, repositoryId, {
              worktreeId: identity.worktreeId, branchName: live?.slice("refs/heads/".length)
            }, binding.projectId);
          }
        }
        if (arguments_[0] === "update-ref" && arguments_[1] === "-d" && arguments_[2]?.startsWith("refs/heads/")) {
          await assertTaskWorktree(this.store, repositoryId, { branchName: arguments_[2].slice("refs/heads/".length) });
        }
        await assertGitBindingCurrent(this.store, binding);
      }
      if (repositoryId) this.invalidateInspectionCache(repositoryId, "git_write");
      try {
        const result = await this.execFile("git", ["-C", cwd, ...arguments_], {
          encoding: "utf8", maxBuffer: 4 * 1024 * 1024,
          ...(arguments_[0] === "status" && { env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } })
        });
        if (directory) {
          const after = await stat(cwd, { bigint: true }).catch(() => null);
          if (directory.dev !== after?.dev || directory.ino !== after?.ino) {
            throw integrationGitError("WORKTREE_STATE_CHANGED", "The worktree directory changed during the Git command.");
          }
        }
        return result;
      } catch (error) {
        if (mutates && (error.killed || error.signal)) {
          error.outcome = "unknown";
          error.commandStarted = true;
        }
        throw error;
      } finally {
        if (repositoryId) this.invalidateInspectionCache(repositoryId, "git_write_finished");
      }
    };
    return mutates ? withGitWriteResources(repositoryId ?? cwd, cwd, branch, execute) : execute();
  }

  async #repositoryIdForPath(cwd) {
    return (await inspectGitWorkspace(cwd, { execFile: this.execFile })).repositoryId;
  }

  async gitOutput(cwd, arguments_) {
    try {
      const result = await this.runGit(cwd, arguments_);
      return String(result?.stdout ?? "");
    } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
      throw new Error(safeGitError(error, `git ${arguments_[0]} failed`), { cause: error });
    }
  }

  async gitOptionalOutput(cwd, arguments_) {
    try {
      const result = await this.runGit(cwd, arguments_);
      return String(result?.stdout ?? "").trim() || null;
    } catch {
      return null;
    }
  }

  async gitSucceeds(cwd, arguments_) {
    try {
      await this.runGit(cwd, arguments_);
      return true;
    } catch {
      return false;
    }
  }
}

function normalizedInspectionLevel(level, activeWorkspaceId) {
  const normalized = String(level || "full").trim().toLowerCase();
  if (normalized === "session") return `session:${String(activeWorkspaceId || "main")}`;
  if (["full", "management", "integration"].includes(normalized)) return normalized;
  throw new Error(`Unsupported Git inspection level: ${level}`);
}

function selectWorktreesForInspection(worktrees, options, targetId) {
  if (!String(options.inspectionLevel).startsWith("session:")) return worktrees;
  const activeWorkspaceId = options.activeWorkspaceId;
  return worktrees.filter((worktree) => worktree.worktreeId === targetId || worktree.worktreeId === activeWorkspaceId);
}

function gitArgumentsMutateWorkspace(arguments_) {
  const command = arguments_?.[0];
  if (["add", "commit", "merge", "cherry-pick", "rebase", "am", "reset", "checkout", "switch", "restore", "clean", "branch", "update-ref", "stash", "rm", "mv", "revert", "init"].includes(command)) {
    return true;
  }
  return command === "worktree" && ["add", "remove", "move", "prune", "repair"].includes(arguments_?.[1]);
}

function conflictCleanupDestination(job, sourceWorktreeId) {
  const plan = job?.details.plan;
  const worktreeId = plan?.orchestration?.mainWorktreeId ?? plan?.targetWorktreeId ?? plan?.mainWorktreeId;
  if (job?.status !== "completed" || !worktreeId || worktreeId === sourceWorktreeId) {
    throw deletionSafetyError("CONFLICT_CLEANUP_WORKTREE_CHANGED", "无法确定已完成作业的合并目标，已保留现场。");
  }
  const branchName = worktreeId === plan.targetWorktreeId ? plan.targetBranchName : job.details.completionEvidence?.branchName;
  return { worktreeId, branchName };
}

function deletionSafetyError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function taskWorkspaceSuffix(workerSessionId) {
  const identifier = String(workerSessionId).replace(/^(?:session|logical):/i, "");
  const normalized = identifier
    .replace(/[^a-zA-Z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (normalized === identifier && normalized.length <= 48) return normalized || "project";
  const digest = createHash("sha256").update(identifier).digest("hex").slice(0, 10);
  const readable = normalized.slice(0, 37) || "project";
  return `${readable}-${digest}`;
}

function compactWorkerSessionWorkspaceSuffixes(workerSessionId) {
  const identifier = String(workerSessionId).replace(/^(?:session|logical):/i, "");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-58][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(identifier)) {
    return [];
  }
  const compact = identifier.replace(/-/gu, "").toLowerCase();
  return Array.from({ length: compact.length - 3 }, (_, index) => compact.slice(0, index + 4));
}

async function presentEnsuredWorkerSessionWorkspace(
  worktree,
  reused,
  sharedAgentConfiguration,
  workspaceMode = "dedicated-worktree"
) {
  const localState = await ensureRepositoryLocalState(worktree.canonicalPath || worktree.path, { scope: "worktreeLocal" });
  return {
    worktreeId: worktree.worktreeId,
    path: worktree.canonicalPath || worktree.path,
    branchName: worktree.branchName,
    headOid: worktree.headOid,
    reused,
    sharedAgentConfiguration,
    workspaceMode,
    localState: { state: localState.state, scope: localState.scope, ignoreHash: localState.ignoreHash }
  };
}

function requiredText(value, field) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) throw new TypeError(`${field} is required.`);
  return text;
}

function absolutePath(value) {
  if (typeof value !== "string" || !isAbsolute(value)) {
    throw new Error("The worktree target path must be absolute.");
  }
  return resolve(value);
}

async function assertPathMissing(path) {
  try {
    await access(path);
    throw new Error(`The worktree target path already exists: ${path}`);
  } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
    if (error?.code !== "ENOENT") throw error;
  }
}

async function pathExists(path) {
  try {
    await access(path);
    return true;
  } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return false;
    throw error;
  }
}

async function mapConcurrentOrdered(values, concurrency, transform) {
  const items = Array.from(values);
  if (items.length === 0) return [];
  const results = new Array(items.length);
  const workerCount = Math.min(items.length, Math.max(1, Math.floor(concurrency)));
  let nextIndex = 0;
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      results[index] = await transform(items[index], index);
    }
  }));
  return results;
}

function changedFilesFromPorcelain(output) {
  const files = [];
  for (const line of String(output ?? "").split(/\r?\n/)) {
    if (line.length < 4) continue;
    const path = line.slice(3).trim();
    if (!path) continue;
    files.push(path.includes(" -> ") ? path.split(" -> ").at(-1) : path);
  }
  return files;
}

function roundedMilliseconds(value) {
  return Math.round(value * 10) / 10;
}

function integrationGitError(code, message, details = {}) {
  const error = new Error(message);
  error.code = code;
  return Object.assign(error, details);
}

function requiredBranch(value) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("A branch name is required unless detach is enabled.");
  }
  return value.trim();
}

function requiredCommitMessage(value) {
  const message = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  if (!message) throw new Error("The Session did not generate a usable commit message.");
  if (message.includes("\0")) throw new Error("The generated commit message is invalid.");
  return message.slice(0, 120);
}

function safeGitError(error, fallback) {
  const diagnostics = [error?.stdout, error?.stderr]
    .map((value) => String(value ?? "").replaceAll("\0", "").trim())
    .filter((value, index, values) => value && values.indexOf(value) === index)
    .join("\n");
  const detail = diagnostics || String(error?.message ?? "Git command failed").trim();
  const capture = error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
    ? `\nOutput capture limit reached: ${error.message}. The command output below is incomplete.\n` : "\n";
  return redactInlineSecrets(`${fallback}:${capture}${detail}`);
}
