import { projectWorkspaceDataHandlers } from "../src/store/projectWorkspaceDataCommands.mjs";
import {projectWorkspaceTestStore} from "./helpers/projectWorkspaceTestStore.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  WorktreeIntegrationJobService,
  presentJob
} from "../src/application/worktreeIntegrationJobService.mjs";
import { assignedConflictTargets, unresolvedMergeTarget, worktreeDispatchBlocker } from "../src/application/worktreeExecutionBarrier.mjs";
import { buildProjectSessionContext } from "../src/application/projectSessionContext.mjs";
import { withWorktreeOperationLock } from "../src/runtime/worktreeOperationLock.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";

test("only the assigned batch Session receives the local target and frozen sources remain usable", () => {
  const task = { id:"session:worker-merge", project_id:"project", legacy_session_id:"session:merge", title:"Merge",
    processing_source:"worktree_management", processing_job_id:"job", revision:1, ownership_revision:1 };
  const session = { id:task.legacy_session_id, projectId:task.project_id, workerSessionId:task.id, sessionKind:"worker", cwd:"/integration" };
  const job = { id:"job", repositoryId:"repo", status:"paused", phase:"conflict_resolution_running", details:{
    plan:{ mainPath:"/main", targetBranchName:"main", mainWorktreeId:"target", reservedWorktreeIds:["target","source"],
      orchestration:{mainWorktreeId:"target"} },
    graphExecution:{ phase:"steps", index:0, steps:[{kind:"merge", targetWorktreeId:"target", sourceWorktreeIds:["source"]}] },
    conflictAutomation:{status:"running", workerSessionId:task.id, sessionId:session.id},
    conflictResolution:{mergeRemaining:true,status:"running"},
    dispatchSafety:{safeWorktrees:[{worktreeId:"target"}]}
  }};
  const store = {getWorktreeIntegrationJob:()=>job, getLatestWorktreeIntegrationJob:()=>job,
    getGitWorktree:()=>({path:"/main", repositoryId:"repo", availability:"available"})};
  const assignedConflicts = assignedConflictTargets(store,task,session.id);
  const context = buildProjectSessionContext({task, session, coordination:{assignedConflicts}});
  assert.deepEqual(context.delegatedWorktrees, ["/integration","/main"]);
  assert.match(context.prompt,/fast-forward after verification/);
  assert.deepEqual(assignedConflictTargets(store,task,"another"),[]);
  const blocker = activeWorkspaceId => worktreeDispatchBlocker(store, { logicalSession:{repositoryId:"repo", activeWorkspaceId} });
  assert.equal(blocker("source"),null);
  assert.equal(blocker("target").reason,"WORKTREE_INTEGRATION_IN_PROGRESS");
  job.details.graphPolicyRecommit = {worktreeId:"source"};
  assert.equal(blocker("source").reason,"WORKTREE_INTEGRATION_IN_PROGRESS");
  delete job.details.graphPolicyRecommit;
  job.details.dispatchSafety.blockedWorktreeIds = ["source"];
  assert.equal(blocker("source").reason,"WORKTREE_CONFLICT_OR_RECOVERY");
  job.details.plan.taskScope = {rootWorkerSessionId:"parent"};
  assert.deepEqual(assignedConflictTargets(store,task,session.id),[]);
  job.details.plan.taskScope = null;
  job.status = "cancellation_requested";
  assert.deepEqual(assignedConflictTargets(store,task,session.id),[]);
});

function memoryFixture({
  conflictOnce = false,
  blockingRisk = false,
  featureAlreadyMerged = false,
  featureDirty = true,
  featureConflict = false,
  mainDirty = false,
  externalConflictResolved = false,
  commitGate = null,
  conflictAttempts = null,
  inspectRepositorySummary = null,
  inspectGitHubPushStatus = null,
  resolutionInspectionError = null,
  abortMergeError = null,
  conflictSessionStatus = "complete",
  conflictSessionHasQueuedWork = false,
  conflictSessionFailure = null,
  protectedPaths = [],
  activeFeatureSession = false,
  prepareConflictErrors = [],
  launchConflictErrors = [],
  commitErrors = [],
  mergeErrors = [],
  mutateWorktreeOnTracking = false,
  candidateTtlMs = undefined,
  now = undefined,
  inspectRepository = null,
  inspectCommitProtection = null
} = {}) {
  const jobs = new Map();
  let sequence = 0;
  const repository = { id: "repository:1", commonGitDirCanonicalPath: "/repo/.git" };
  const tasks = new Map();
  const worktrees = [
    {
      worktreeId: "wt:main", path: "/repo", isMain: true, availability: "available",
      headOid: "main:1", branchName: "main", dirty: mainDirty,
      statusSummary: mainDirty ? " M main.txt" : "",
      changedFiles: mainDirty ? ["main.txt"] : [],
      aheadOfMain: 0, behindMain: 0, mergedIntoMain: true,
      isLocked: false, isPrunable: false, isDetached: false, operationState: null, conflictFiles: [], sessions: []
    },
    {
      worktreeId: "wt:feature", path: "/repo-feature", isMain: false, availability: "available",
      headOid: "feature:1", branchName: "feature/one", dirty: featureDirty,
      statusSummary: featureDirty ? " M feature.txt" : "",
      changedFiles: featureDirty ? ["feature.txt"] : [],
      aheadOfMain: 1, behindMain: 0, mergedIntoMain: featureAlreadyMerged,
      isLocked: blockingRisk, lockReason: blockingRisk ? "owned by another process" : null,
      isPrunable: false, isDetached: false, operationState: featureConflict ? "merge" : null,
      conflictFiles: featureConflict ? ["shared.txt"] : [], sessions: activeFeatureSession ? [{
        logicalSessionId: "logical:active", sessionId: "session:active", title: "Active Agent", active: true
      }] : []
    }
  ];
  if ((conflictAttempts?.length ?? 0) > 1) {
    worktrees.push({
      worktreeId: "wt:feature-two", path: "/repo-feature-two", isMain: false, availability: "available",
      headOid: "feature:2", branchName: "feature/two", dirty: false,
      statusSummary: "", changedFiles: [], aheadOfMain: 1, behindMain: 0, mergedIntoMain: false,
      isLocked: false, isPrunable: false, isDetached: false, operationState: null, conflictFiles: [], sessions: []
    });
  }
  const store = {
    selectAll: () => [],
    readCommitPolicyArtifactBinding: async () => ({ projectId: "project:fixture", workerSessionId: null, sessionId: null }),
    readWorkerSessionDeliveryParticipation: () => ({byWorkerSessionId:new Map(),byParentWorkerSessionId:new Map()}),
    listWorktreeRepositorySummaries: () => [{ id: repository.id, path: "/repo/.git", name: "repo", mainPath: "/repo", availability: "available", worktreeCount: worktrees.filter(tree => tree.availability === "available").length }],
    getGitWorktree: (id, repo) => repo === repository.id ? worktrees.find(tree => tree.worktreeId === id) : null,
    listGitRepositories: () => [{ id: repository.id, path: "/repo/.git", name: "repo" }],
    getGitRepository: (id) => id === repository.id ? repository : null,
    listGitWorktrees: () => worktrees,
    resolveWorkspacePath: () => "/repo",
    listWorktreeIntegrationJobs: () => [...jobs.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    readIntegrationBlockerId: (repo,id,scope,delivery) => [...jobs.values()].find(other=>
      other.id!==id && other.repositoryId===repo && (delivery && scope.includes(unresolvedMergeTarget(other))
        || other.status==="paused" && other.details.conflictResolution?.status==="running"
          && (other.details.plan.reservedWorktreeIds ?? other.details.plan.items.map(item=>item.worktreeId)).some(tree=>scope.includes(tree))))?.id ?? null,
    listOverlappingQueuedJobIds: (repo,id,scope,deliveriesOnly) => [...jobs.values()].filter(other=>
      other.repositoryId===repo && other.id!==id && other.status==="queued" && (!deliveriesOnly || other.idempotencyKey?.startsWith("child-delivery:"))
        && (other.details.plan.reservedWorktreeIds ?? other.details.plan.items.map(item=>item.worktreeId)).some(tree=>scope.includes(tree))).map(job=>job.id),
    listIntegrationRecoveryIds: after => [...jobs.values()].filter(job=>job.id>after &&
      (["queued","running","paused","replanning","cancellation_requested"].includes(job.status)||job.phase==="canceled_conflict_preserved")).map(job=>job.id).sort().slice(0,128),
    findReplacementIntegrationJobId: (repo,id) => [...jobs.values()].reverse().find(job=>job.id!==id && job.repositoryId===repo && ["awaiting_confirmation","queued","running","paused"].includes(job.status))?.id ?? null,
    getLatestWorktreeIntegrationJob: () => [...jobs.values()].at(-1) ?? null,
    getWorktreeIntegrationJobByIdempotencyKey: (repositoryId, key) =>
      [...jobs.values()].find((job) => job.repositoryId === repositoryId && job.idempotencyKey === key) ?? null,
    getWorktreeIntegrationJob: (id) => jobs.get(id) ? structuredClone(jobs.get(id)) : null,
    listRecoverableWorktreeIntegrationJobs: () => [...jobs.values()].filter((job) =>
      ["queued", "running", "cancellation_requested", "replanning"].includes(job.status)
        || (job.status === "paused" && job.details.conflictAutomation?.status === "running")),
    createWorktreeIntegrationJob(input) {
      const now = new Date(Date.now() + sequence++).toISOString();
      const job = {
        id: `job:${sequence}`, repositoryId: input.repositoryId, status: input.status ?? "awaiting_confirmation",
        phase: input.phase ?? "preflight_complete", planFingerprint: input.planFingerprint,
        fingerprintVersion: input.fingerprintVersion ?? null,
        idempotencyKey: input.idempotencyKey ?? null,
        startRequestFingerprint: input.startRequestFingerprint ?? null,
        startRequestFingerprintVersion: input.startRequestFingerprintVersion ?? null,
        details: input.details, error: null, createdAt: now, updatedAt: now,
        confirmedAt: input.confirmedAt ?? null, completedAt: input.completedAt ?? null
      };
      jobs.set(job.id, job);
      return structuredClone(job);
    },
    updateWorktreeIntegrationJob(id, patch) {
      Object.assign(jobs.get(id), patch, { updatedAt: new Date(Date.now() + sequence++).toISOString() });
      return structuredClone(jobs.get(id));
    },
    createWorktreeIntegrationJobIdempotently(input) {
      const existing = [...jobs.values()].find((job) =>
        job.repositoryId === input.repositoryId && job.idempotencyKey === input.idempotencyKey);
      if (existing) {
        if (existing.startRequestFingerprint !== input.startRequestFingerprint) {
          throw Object.assign(new Error("reused"), { code: "IDEMPOTENCY_KEY_REUSED" });
        }
        return structuredClone(existing);
      }
      return this.createWorktreeIntegrationJob(input);
    },
    getLogicalSession: id => ["logical:done","logical:completed"].includes(id)
      ? { legacySessionId:"session:archived", activeWorkspaceId:id==="logical:done" ? "wt:feature" : "wt:completed" } : null,
    retireLogicalSessionWorkspace: (id, worktreeId) => {
      assert.equal(worktreeId,id==="logical:done" ? "wt:feature" : "wt:completed");
    },
    getSession: (id) => id === "session:archived" ? { id, status:"idle", archived:true, workerSessionId:worktrees.find(tree=>tree.sessions?.some(s=>s.sessionId===id))?.sessions.find(s=>s.sessionId===id).workerSessionId }
      : id?.startsWith("session:conflict")
      ? { id, status: conflictSessionStatus }
      : (id === "session:active" ? { id, status: "running" } : null),
    hasRunningWorktreeSession(id) {
      return worktrees.find(tree => tree.worktreeId === id)?.sessions?.some(({ sessionId }) =>
        this.getSession(sessionId)?.status === "running"
        || this.listUnsettledSessionTurns?.(sessionId).some(turn => turn.execution_status === "running"));
    },
    listAgentTasksForSession: (id, { statuses } = {}) => (
      id?.startsWith("session:conflict")
        && conflictSessionHasQueuedWork
        && (!statuses || statuses.includes("queued"))
        ? [{ operationId: "queued:conflict", status: "queued" }]
        : []
    ),
    latestFailedSessionTurn: (id) => id?.startsWith("session:conflict") && conflictSessionFailure
      ? { failure_json: JSON.stringify(conflictSessionFailure) }
      : null,
    getWorkerSession: (id) => tasks.get(id) ?? null
  };
  const calls = [];
  const removalInputs = [];
  const deletionFailures = [];
  const remainingConflicts = conflictAttempts
    ? [...conflictAttempts]
    : [conflictOnce ? 1 : 0];
  const configuredConflicts = [...remainingConflicts];
  let launchedSession = 0;
  const service = new WorktreeIntegrationJobService({
    store:projectWorkspaceTestStore(store),
    candidateTtlMs,
    now,
    inspectRepositorySummary,
    inspectGitHubPushStatus: inspectGitHubPushStatus ?? (async ({ workingDirectory }) => ({
      available: true,
      pending: workingDirectory !== "/repo",
      dirty: false,
      unpushedCommitCount: workingDirectory === "/repo" ? 0 : 1,
      branch: workingDirectory === "/repo" ? "main" : "feature/one",
      destinationUrl: "https://github.com/example/repository",
      error: null
    })),
    inspectRepository: inspectRepository ?? (async () => ({
      repositoryId: repository.id, inventoryVersion: "inventory:1", mainWorktreeId: "wt:main",
      mainPath: "/repo", mainHeadOid: worktrees[0].headOid, worktrees: structuredClone(worktrees)
    })),
    inspectCommitProtection: inspectCommitProtection ?? (async (path) => ({
      repositoryRoot: path,
      protectedPaths: path === "/repo-feature" ? protectedPaths : [],
      localSymlinkPaths: [],
      suggestedIgnorePatterns: protectedPaths.map((entry) => `/${entry}`),
      warningEnabled: true,
      requiresDecision: path === "/repo-feature" && protectedPaths.length > 0
    })),
    inspectCommitPolicyFiles: async ({ relativePaths }) => relativePaths.map((path) => ({
      path, contentHash: createHash("sha256").update(`content:${path}`).digest("hex"), byteLength: path.length
    })),
    ignoreCommitPolicyFile: async (input) => { calls.push(`ignore:${input.relativePath}`); },
    deleteCommitPolicyFile: async (input) => { calls.push(`delete:${input.relativePath}`); },
    convertCommitPolicyFileToArtifact: async (input) => {
      calls.push(`artifact:${input.relativePath}`);
      return { artifactId: `artifact:${input.relativePath}` };
    },
    allowCommitPolicyFileTracking: async (input) => {
      calls.push(`track:${input.relativePath}`);
      if (mutateWorktreeOnTracking) {
        const worktree = worktrees.find((entry) => entry.path === input.path);
        worktree.dirty = true;
        worktree.statusSummary = `${worktree.statusSummary}\n?? ${input.relativePath}`.trim();
        worktree.changedFiles = [...new Set([...(worktree.changedFiles ?? []), input.relativePath])];
      }
      return { artifactId: `artifact:${input.relativePath}` };
    },
    resolveCommitPolicyResidueFile: async (input) => {
      for (const decision of input.decisions) {
        calls.push(`residue:${decision.action}:${decision.relativePath}`);
      }
      const main = worktrees[0];
      main.dirty = true;
      main.statusSummary = "M  .gitignore";
      main.changedFiles = [".gitignore"];
      return {
        headOid: main.headOid,
        statusSummary: main.statusSummary,
        relativePath: input.relativePath,
        action: input.action
      };
    },
    recoverGitOperation: async (input) => {
      calls.push(`${input.action}:${input.path}`);
      return { action: input.action, operation: input.expectedOperation, remainingOperation: null };
    },
    isSessionActive: (session) => session.status === "running",
    commitChanges: async (input) => {
      calls.push(`commit:${input.path}`);
      const commitError = commitErrors.shift();
      if (commitError) throw commitError;
      if (input.protectionDecision) {
        calls.push(`protect:${input.path}:${input.protectionDecision}:${input.neverRemindPrivateFiles === true}`);
      }
      if (commitGate) await commitGate;
      const worktree = worktrees.find((entry) => entry.path === input.path);
      worktree.headOid = `${worktree.headOid}:commit`;
      worktree.dirty = false;
      worktree.statusSummary = "";
      return { committed: true, recovered: false, headOid: worktree.headOid };
    },
    mergeSource: async (input) => {
      calls.push(`merge:${input.sourceHead}`);
      const mergeError = mergeErrors.shift();
      if (mergeError) {
        if (mergeError.code === "GIT_ARTIFACT_POLICY_REJECTED") {
          worktrees[0].dirty = true;
          worktrees[0].statusSummary = "M  docs/merge-report.md";
          worktrees[0].changedFiles = ["docs/merge-report.md"];
          worktrees[0].operationState = "merge";
        }
        throw mergeError;
      }
      const worktreeIndex = worktrees.findIndex((entry) => !entry.isMain && input.sourceHead.includes(entry.headOid));
      const featureIndex = worktreeIndex - 1;
      if (!input.sourceHead.startsWith("integration:") && remainingConflicts[featureIndex] > 0) {
        remainingConflicts[featureIndex] -= 1;
        const error = new Error("Resolve the conflict");
        error.code = "MERGE_CONFLICT";
        error.conflictFiles = ["shared.txt"];
        throw error;
      }
      worktrees[0].headOid = `${input.expectedMainHead}:merge`;
      worktrees[0].dirty = false;
      worktrees[0].statusSummary = "";
      worktrees[0].changedFiles = [];
      worktrees[0].operationState = null;
      worktrees[worktreeIndex].mergedIntoMain = true;
      return {
        merged: true,
        alreadyMerged: false,
        recovered: configuredConflicts[featureIndex] > 0,
        mainHead: worktrees[0].headOid
      };
    },
    abortMerge: async (input) => {
      calls.push(`abort-merge:${input.sourceHead}`);
      if (abortMergeError) throw abortMergeError;
      return { aborted: true, alreadyClean: false, mainHead: input.expectedMainHead };
    },
    rebaseSource: async (input) => {
      calls.push(`rebase:${input.path}:${input.targetHead}`);
      const worktree = worktrees.find((entry) => entry.path === input.path);
      worktree.headOid = `${input.targetHead}:rebased:${worktree.branchName}`;
      return { rebased: true, alreadySynchronized: false, headOid: worktree.headOid };
    },
    fastForwardSource: async (input) => {
      calls.push(`fast-forward:${input.path}:${input.targetHead}`);
      const worktree = worktrees.find((entry) => entry.path === input.path);
      worktree.headOid = input.targetHead;
      return { headOid: input.targetHead };
    },
    prepareConvergence: async (input) => {
      calls.push(`prepare-convergence:${input.baseHead}`);
      return { worktreeId: "wt:convergence", path: "/repo-convergence", branchName: "integration/converge-test", headOid: input.baseHead };
    },
    cleanupConvergence: async (input) => {
      calls.push(`cleanup-convergence:${input.expectedHead}`);
      return { removed: true };
    },
    prepareConflictResolution: async (input) => {
      calls.push(`prepare-conflict:${input.sourceHead}`);
      const prepareError = prepareConflictErrors.shift();
      if (prepareError) throw prepareError;
      if (externalConflictResolved) {
        worktrees[0].headOid = `${input.expectedMainHead}:external-merge`;
        worktrees[1].mergedIntoMain = true;
        return { alreadyResolved: true, mainHead: worktrees[0].headOid };
      }
      return {
        worktreeId: "wt:integration", path: "/repo-integration", branchName: "integration/job-1",
        headOid: input.expectedMainHead
      };
    },
    inspectConflictResolution: async (input) => {
      calls.push(`inspect-resolution:${input.workspace.path}`);
      if (resolutionInspectionError) throw resolutionInspectionError;
      return {
        resolvedHead: `integration:${input.sourceHead}`,
        mainHead: input.expectedMainHead,
        workspaceId: input.workspace.worktreeId,
        workspacePath: input.workspace.path,
        branchName: input.workspace.branchName
      };
    },
    inspectMainIntegrationCompletion: async input => ({ mainWorktreeId: input.targetWorktreeId,
      mainHead: input.expectedTargetHead, verifiedHeads: input.requiredHeads }),
    launchConflictResolution: async (input) => {
      calls.push(`launch-agent:${input.item.worktreeId}`);
      const launchError = launchConflictErrors.shift();
      if (launchError) throw launchError;
      const existing = input.job.conflictAutomation;
      if (existing?.workerSessionId && existing?.sessionId) {
        calls.push(`continue-session:${existing.sessionId}`);
        return {
          workerSessionId: existing.workerSessionId,
          sessionId: existing.sessionId,
          sessionName: existing.sessionName,
          agentId: existing.agentId,
          agentName: existing.agentName,
          reused: true
        };
      }
      launchedSession += 1;
      calls.push("create-plan-task");
      return {
        workerSessionId: `session:worker-conflict:${launchedSession}`,
        sessionId: launchedSession === 1 ? "session:conflict" : `session:conflict:${launchedSession}`,
        sessionName: launchedSession === 1 ? "Resolve conflicts" : `Resolve conflicts ${launchedSession}`,
        agentId: "agent:one", agentName: "Conflict Agent", reused: false
      };
    },
    removeWorktree: async (input) => {
      removalInputs.push(structuredClone(input));
      calls.push(`remove:${input.worktreeId}`);
      const index = worktrees.findIndex((entry) => entry.worktreeId === input.worktreeId);
      if (index >= 0) worktrees.splice(index, 1);
      return { removed: true, branchDeleted: true };
    },
    onDeletionFailure: (failure) => deletionFailures.push(structuredClone(failure))
  });
  return { service, store, calls, worktrees, tasks, removalInputs, deletionFailures };
}

function releaseProjectFixture() {
  const fixture = memoryFixture({ featureDirty: false });
  const { worktrees, store, service, calls } = fixture;
  const target = { ...worktrees[0], worktreeId: "wt:release", isMain: false, branchName: "release/2",
    path: "/release", headOid: "release:1" };
  worktrees.push(target, { ...worktrees[1], worktreeId: "wt:other", path: "/other", branchName: "other" });
  const binding = { projectId: "work:release", repositoryId: "repository:1", worktreeId: target.worktreeId,
    branchName: target.branchName, revision: 4, status: "ready" };
  const main = { ...binding, projectId: "work:main", worktreeId: "wt:main", branchName: "main" };
  Object.assign(store, {
    getProjectGitBinding: id => [binding, main].find(row => row.projectId === id) ?? null,
    listProjectGitBindings: () => [binding, main],
    getWorktreeProjectId: id => ["wt:main", "wt:other"].includes(id) ? main.projectId : binding.projectId
  });
  service.mergeSource = async input => {
    calls.push([input.mainPath, input.expectedMainHead, input.sourceHead]);
    target.headOid = "release:2";
    worktrees[1].mergedIntoMain = true;
    return { merged: true, alreadyMerged: false, mainHead: target.headOid };
  };
  return { ...fixture, target, binding };
}

test("project preflight and completion use the linked maintenance tree and only its own sources", async () => {
  const { service, binding, calls, worktrees } = releaseProjectFixture();
  const job = await service.preflight(binding.repositoryId, { projectId: binding.projectId });
  assert.deepEqual(job.plan.items.map(item => item.worktreeId), ["wt:release", "wt:feature"]);
  assert.equal(job.plan.items[0].actualIsMain, false);
  assert.deepEqual(job.plan.projectGitBinding, binding);
  await service.confirm(job.id, { confirmed: true, planFingerprint: job.planFingerprint });
  const completed = await waitForJob(service, job.id, "completed");
  assert.equal(completed.completionEvidence.mainWorktreeId, "wt:release");
  assert.deepEqual(calls, [["/release", "release:1", "feature:1"]]);
  assert.equal(worktrees[0].headOid, "main:1");
});

test("graph preview resolves a project's implicit target and excludes the other project's inventory", async () => {
  const { service, binding } = releaseProjectFixture();
  const candidate = await service.createCandidate(binding.repositoryId, {
    operationType: "integrate", projectId: binding.projectId, sourceWorktreeIds: ["wt:feature"]
  });
  assert.equal(candidate.targetWorktreeId, "wt:release");
  assert.equal(candidate.plan.orchestration.mainWorktreeId, "wt:release");
  assert.deepEqual(candidate.plan.orchestration.steps.map(step => step.targetWorktreeId), ["wt:release"]);
  assert.deepEqual(candidate.plan.reservedWorktreeIds, ["wt:release", "wt:feature"]);
  assert.deepEqual(candidate.plan.projectGitBinding, binding);
});

test("same branch at a newer revision invalidates draft, cached and evicted candidates", async () => {
  const { service, binding, calls } = releaseProjectFixture();
  const options = { operationType: "sync", sourceWorktreeIds: ["wt:feature"], targetWorktreeId: "wt:release" };
  const candidate = await service.createCandidate(binding.repositoryId, options);
  const job = await service.preflight(binding.repositoryId, options);
  binding.revision += 2;
  const changed = { code: "PROJECT_GIT_BINDING_CHANGED" };
  await assert.rejects(service.confirm(job.id, { confirmed: true, planFingerprint: job.planFingerprint }), changed);
  for (const idempotencyKey of ["cached", "evicted"]) {
    await assert.rejects(service.startCandidate(binding.repositoryId, { ...options, idempotencyKey,
      candidateId: candidate.id, candidateFingerprint: candidate.planFingerprint }), changed);
    service.integrationCandidates.clear();
  }
  await service.cancel(job.id);
  assert.deepEqual(calls, []);
});

test("rebinding after confirmation retires a queued job without Git writes", async () => {
  const { service, binding, calls, store } = releaseProjectFixture();
  const job = await service.preflight(binding.repositoryId, { projectId: binding.projectId });
  store.readIntegrationBlockerId = () => { binding.revision++; return null; };
  await service.confirm(job.id, { confirmed: true, planFingerprint: job.planFingerprint });
  await waitForJob(service, job.id, "canceled");
  assert.deepEqual(calls, []);
});

test("repository operations reject mixed projects, stale targets and unavailable maintenance refs", async () => {
  const { service, binding, worktrees, removalInputs } = releaseProjectFixture();
  const repo = binding.repositoryId;
  await assert.rejects(service.preflight(repo), { code: "PROJECT_GIT_SCOPE_MISMATCH" });
  await assert.rejects(service.createCandidate(repo, { operationType: "merge",
    sourceWorktreeIds: ["wt:feature", "wt:other"], targetWorktreeId: binding.worktreeId }),
  { code: "PROJECT_GIT_SCOPE_MISMATCH" });
  await assert.rejects(service.preflight(repo, { operationType: "sync",
    sourceWorktreeIds: ["wt:feature"], targetWorktreeId: "wt:main" }), { code: "PROJECT_GIT_BINDING_CHANGED" });
  binding.status = "unavailable";
  await assert.rejects(service.preflight(repo, { projectId: binding.projectId }), { code: "PROJECT_GIT_BINDING_UNAVAILABLE" });
  worktrees.push({ ...worktrees[2], worktreeId: "wt:recreated", path: "/another-checkout" });
  for (const id of ["wt:release", "wt:recreated"]) {
    await assert.rejects(service.deleteWorktree(repo, id, { force: true }), { code: "PROJECT_MAINTENANCE_WORKTREE" });
  }
  assert.deepEqual(removalInputs, []);
});

function projectWithExternalCheckout() {
  const fixture = releaseProjectFixture();
  const { worktrees, store } = fixture;
  const owner = store.getWorktreeProjectId;
  store.getWorktreeProjectId = id => id === "wt:external" ? null : owner(id);
  worktrees.push({ ...worktrees[1], worktreeId: "wt:external", path: "/external", branchName: "external" });
  return fixture;
}

test("one-click merge accepts only selected unowned branches alongside project sources", async () => {
  const { service, binding, calls } = projectWithExternalCheckout();
  const preview = (...sourceWorktreeIds) => service.createCandidate(binding.repositoryId, {
    operationType: "integrate", sourceWorktreeIds, targetWorktreeId: binding.worktreeId
  });
  const single = await preview("wt:external");
  assert.deepEqual(single.plan.projectGitBinding, binding);
  assert.deepEqual(single.plan.orchestration.includedWorktreeIds, ["wt:external"]);
  const mixed = await preview("wt:feature", "wt:external");
  assert.deepEqual(mixed.plan.orchestration.includedWorktreeIds, ["wt:external", "wt:feature"]);
  assert.deepEqual(mixed.plan.orchestration.steps.map(step => step.targetWorktreeId), [binding.worktreeId]);
  await assert.rejects(preview("wt:external", "wt:other"), { code: "PROJECT_GIT_SCOPE_MISMATCH" });
  await assert.rejects(preview("wt:main"), { code: "PROJECT_GIT_SCOPE_MISMATCH" });
  assert.deepEqual(calls, []);
});

test("a reviewed external integration source cannot follow a transfer to another project", async () => {
  const { service, binding, store, calls } = projectWithExternalCheckout();
  const options = { operationType: "integrate", sourceWorktreeIds: ["wt:external"], targetWorktreeId: binding.worktreeId };
  const candidate = await service.createCandidate(binding.repositoryId, options);
  const owner = store.getWorktreeProjectId;
  store.getWorktreeProjectId = id => id === "wt:external" ? "work:main" : owner(id);
  await assert.rejects(service.startCandidate(binding.repositoryId, { ...options,
    candidateId: candidate.id, candidateFingerprint: candidate.planFingerprint, idempotencyKey: "changed-owner"
  }), { code: "PROJECT_GIT_SCOPE_MISMATCH" });
  assert.deepEqual(calls, []);
});

for (const event of ["commit_started", "merge_started"]) {
  test(`one-click integration rechecks unowned sources before writing (${event})`, async () => {
    const { service, binding, store, worktrees, calls } = projectWithExternalCheckout();
    if (event === "commit_started") {
      Object.assign(worktrees.find(tree => tree.worktreeId === "wt:external"),
        { dirty: true, statusSummary: " M local.txt", changedFiles: ["local.txt"] });
    }
    const owner = store.getWorktreeProjectId;
    service.onEvent = (_, { job }) => {
      if (job?.audit.at(-1)?.event === event) {
        store.getWorktreeProjectId = id => id === "wt:external" ? "work:main" : owner(id);
      }
    };
    const options = { operationType: "integrate", sourceWorktreeIds: ["wt:external"], targetWorktreeId: binding.worktreeId };
    const candidate = await service.createCandidate(binding.repositoryId, options);
    const started = await service.startCandidate(binding.repositoryId, { ...options, candidateId: candidate.id,
      candidateFingerprint: candidate.planFingerprint, idempotencyKey: event });
    const canceled = await waitForJob(service, started.id, "canceled");
    assert.ok(canceled.audit.some(entry => entry.event === "project_binding_changed" && entry.code === "PROJECT_GIT_BINDING_CHANGED"));
    assert.deepEqual(calls, []);
  });
}

test("merge and sync distinguish a registered checkout outside the project from a vanished selection", async () => {
  const { service, binding, calls } = projectWithExternalCheckout();
  for (const operationType of ["batch_merge", "one_way_sync"]) {
    const candidate = id => service.createCandidate(binding.repositoryId, {
      operationType, sourceWorktreeIds: ["wt:feature", id], targetWorktreeId: binding.worktreeId
    });
    await assert.rejects(candidate("wt:external"), { code: "PROJECT_GIT_SCOPE_MISMATCH", statusCode: 409 });
    await assert.rejects(candidate("wt:missing"), error => {
      assert.equal(error.code, "WORKTREE_NOT_FOUND");
      assert.equal(error.statusCode, 404);
      assert.doesNotMatch(error.message, /wt:missing/);
      return true;
    });
  }
  assert.deepEqual(calls, []);
});

test("child integration stays on the parent Worktree even with a linked maintenance target", async () => {
  const { service, binding, tasks, worktrees } = releaseProjectFixture();
  const task = { id: "session:worker-parent", project_id: binding.projectId, hierarchy_revision: 3 };
  tasks.set(task.id, task);
  worktrees.push({ ...worktrees[1], worktreeId: "wt:parent", path: "/parent", branchName: "parent" });
  service.hierarchy.resolveScopedDelivery = async () => ({ task,
    binding: { worktree_id: "wt:parent", repository_id: binding.repositoryId, binding_revision: 2 } });
  service.hierarchy.deliveryChildren = async () => [{ id: "session:worker-child", parent_logical_session_id: task.id, project_id: binding.projectId,
    worktree_id: "wt:feature", binding_revision: 1 }];
  service.hierarchy.assertIdle = async () => {};
  const options = { operationType: "merge", sourceWorktreeIds: ["wt:feature"], targetWorktreeId: "wt:parent",
    taskScope: { version: 1, rootWorkerSessionId: task.id, action: "merge_children", expectedHierarchyRevision: 3, expectedBindingRevision: 2 } };
  const job = await service.preflight(binding.repositoryId, options);
  assert.equal(job.plan.mainPath, "/parent");
  assert.deepEqual(job.plan.writeWorktreeIds, ["wt:parent"]);
  assert.deepEqual(job.plan.items.map(item => item.worktreeId), ["wt:parent", "wt:feature"]);
});

test("repository listing uses the lightweight summary while preflight keeps the deep inspection", async () => {
  let summaryCalls = 0;
  const pushStatusPaths = [];
  const summaryWorktrees = [{
    worktreeId: "wt:summary", path: "/repo-summary", isMain: true,
    availability: "available", headOid: "summary:1", branchName: "main",
    dirty: false, statusSummary: "", changedFiles: [], aheadOfMain: 0,
    behindMain: 0, mergedIntoMain: true, synchronizedWithMain: true,
    pendingIntegration: false, isLocked: false, isPrunable: false,
    isDetached: false, operationState: null, conflictFiles: [], sessions: []
  }];
  const { service } = memoryFixture({
    inspectRepositorySummary: async () => {
      summaryCalls += 1;
      return {
        repositoryId: "repository:1", inventoryVersion: "inventory:summary",
        mainWorktreeId: "wt:summary", mainPath: "/repo-summary",
        mainHeadOid: "summary:1", worktrees: structuredClone(summaryWorktrees)
      };
    },
    inspectGitHubPushStatus: async ({ workingDirectory }) => {
      pushStatusPaths.push(workingDirectory);
      return {
        available: true, pending: true, dirty: false, unpushedCommitCount: 1,
        branch: "feature/one", destinationUrl: "https://github.com/example/repository", error: null
      };
    }
  });

  const listed = await service.repository("repository:1");
  assert.equal(summaryCalls, 1);
  assert.deepEqual(listed.inventory.worktrees.map((worktree) => worktree.worktreeId), ["wt:summary"]);
  assert.equal(listed.inventory.worktrees[0].gitHubPush, null);
  assert.deepEqual(pushStatusPaths, []);

  const selectedPush = await service.worktreeGitHubPushStatus("repository:1", "wt:feature");
  assert.equal(selectedPush.worktreeId, "wt:feature");
  assert.equal(selectedPush.gitHubPush.pending, true);
  assert.deepEqual(pushStatusPaths, ["/repo-feature"]);

  const plan = await service.preflight("repository:1");
  assert.equal(summaryCalls, 1);
  assert.deepEqual(plan.plan.items.map((item) => item.worktreeId), ["wt:main", "wt:feature"]);
});

test("Git operation recovery is bound to the freshly inspected Worktree state", async () => {
  const { service, calls } = memoryFixture({ featureConflict: true });

  const result = await service.handleWorktreeGitOperation("repository:1", "wt:feature", {
    action: "continue",
    expectedOperation: "merge",
    expectedHead: "feature:1"
  });

  assert.equal(result.action, "continue");
  assert.deepEqual(calls, ["continue:/repo-feature"]);
  await assert.rejects(
    () => service.handleWorktreeGitOperation("repository:1", "wt:feature", {
      action: "abort", expectedOperation: "rebase", expectedHead: "feature:1"
    }),
    { code: "GIT_OPERATION_CHANGED", statusCode: 409 }
  );
});

test("main verification failure preserves a paused Job instead of reporting completion", async () => {
  const { service, calls } = memoryFixture({ featureDirty: false });
  let checks = 0;
  service.inspectMainIntegrationCompletion = async input => {
    checks++;
    assert.equal(input.targetWorktreeId, "wt:main");
    assert.ok(input.requiredHeads.includes("feature:1"));
    throw Object.assign(new Error("Source feature:1 is missing from main"), { code: "INTEGRATION_RESULT_MISSING" });
  };
  const plan = await service.preflight("repository:1");
  await service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint });
  const paused = await waitForJob(service, plan.id, "paused");
  assert.equal(checks, 1);
  assert.equal(paused.completedAt, null);
  assert.equal(paused.completionEvidence, undefined);
  assert.match(paused.error, /missing from main/);
  assert.ok(calls.some(call => call.startsWith("merge:")));
});

test("completion proof is persisted only after matching main verification", async () => {
  const { service, store } = memoryFixture({ featureDirty: false });
  const plan = await service.preflight("repository:1");
  await service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint });
  const completed = await waitForJob(service, plan.id, "completed");
  assert.equal(completed.completionEvidence.schemaVersion, 1);
  assert.equal(completed.completionEvidence.mainWorktreeId, "wt:main");
  assert.ok(completed.completionEvidence.verifiedHeads.includes("feature:1"));
  assert.deepEqual(store.getWorktreeIntegrationJob(plan.id).details.completionEvidence, completed.completionEvidence);
});

test("canceling a completed Job returns completion without Git or persistence writes", async () => {
  const { service, store, calls } = memoryFixture({ featureDirty: false });
  const plan = await service.preflight("repository:1");
  await service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint });
  const completed = await waitForJob(service, plan.id, "completed");
  const stored = structuredClone(store.getWorktreeIntegrationJob(plan.id));
  const previousCalls = [...calls];
  const result = await service.cancel(plan.id, { replan: false });
  assert.equal(result.status, "completed");
  assert.deepEqual(result.completionEvidence, completed.completionEvidence);
  assert.deepEqual(store.getWorktreeIntegrationJob(plan.id), stored);
  assert.deepEqual(calls, previousCalls);
  await assert.rejects(service.cancel(plan.id, { replan: true }), { code: "JOB_NOT_CANCELABLE" });
});

test("wrapped HEAD drift keeps exact diagnostics and requires a fresh plan instead of an ineffective retry", async () => {
  const failure = Object.assign(new Error("target HEAD changed"), {
    code: "MAIN_HEAD_CHANGED", recoverable: false, expectedHead: "expected-head", actualHead: "actual-head"
  });
  const { service } = memoryFixture({ featureDirty: false, mergeErrors: [failure] });
  const plan = await service.preflight("repository:1");
  await service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint });
  const paused = await waitForJob(service, plan.id, "paused");
  assert.equal(paused.failureDiagnostic.rootCauseCode, "MAIN_HEAD_CHANGED");
  assert.equal(paused.failureDiagnostic.actualHead, "actual-head");
  assert.match(paused.diagnosticText, /Expected HEAD: expected-head/);
  assert.match(paused.diagnosticText, /Actual HEAD: actual-head/);
  assert.deepEqual(paused.availableActions,["retry","cancel"]);
  (await service.retry(plan.id));
  assert.equal((await waitForJob(service,plan.id,"completed")).status,"completed");
});

test("a cancellation during final verification is preserved instead of being overwritten by completion", async () => {
  const { service } = memoryFixture({ featureDirty: false });
  let release, admitted;
  const entered = new Promise(resolve => { admitted = resolve; });
  service.inspectMainIntegrationCompletion = async input => {
    admitted();
    await new Promise(resolve => { release = resolve; });
    return { mainWorktreeId: input.targetWorktreeId, mainHead: input.expectedTargetHead, verifiedHeads: input.requiredHeads };
  };
  const plan = await service.preflight("repository:1");
  await service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint });
  await entered;
  assert.equal((await service.cancel(plan.id)).status, "cancellation_requested");
  release();
  const canceled = await waitForJob(service, plan.id, "canceled");
  assert.equal(canceled.completionEvidence, undefined);
});

test("failure diagnostics retain complete redacted command output and causes in the stored Job", async () => {
  const cause = Object.assign(new Error("underlying Git failure"), { code: 128, stderr: "deep detail\nLAST_CAUSE_DETAIL" });
  const failure = Object.assign(new Error("merge failed", { cause }), {
    code: "MERGE_FAILED", recoverable: false, stderr: "line\n".repeat(3_000) + "password=private-value\n\"api_key\": \"json-private\"\nANTHROPIC_API_KEY=env-private\nLAST_STDERR_DETAIL"
  });
  const { service, store } = memoryFixture({ featureDirty: false, mergeErrors: [failure] });
  const plan = await service.preflight("repository:1");
  await service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint });
  const paused = await waitForJob(service, plan.id, "paused");
  const diagnostic = store.getWorktreeIntegrationJob(plan.id).details.failureDiagnostic;
  assert.match(JSON.stringify(diagnostic), /LAST_STDERR_DETAIL/);
  assert.match(paused.diagnosticText, /LAST_STDERR_DETAIL/);
  assert.match(paused.diagnosticText, /LAST_CAUSE_DETAIL/);
  assert.doesNotMatch(JSON.stringify(diagnostic), /private-value|json-private|env-private/);
});

test("graph cancellation clears its owned conflict and preserves completed commits and resolution references", async () => {
  const { service, store } = memoryFixture({ featureDirty: false });
  const plan = await service.preflight("repository:1");
  const raw = store.getWorktreeIntegrationJob(plan.id);
  store.updateWorktreeIntegrationJob(plan.id, { status: "paused", phase: "failed", details: {
    ...raw.details, currentWorktreeId: "wt:feature", plan: { ...raw.details.plan,
      orchestration: { version: 1, mainWorktreeId: "wt:main" },
      items: raw.details.plan.items.map(item => item.isMain ? item : { ...item, mergeStatus: "conflict" }) },
    conflictResolution: { sessionId: "session:resolved", status: "ready", workspace: { path: "/resolution" } }
  } });
  let aborts = 0;
  service.abortMerge = async input => {
    aborts++;
    assert.equal(input.mainPath, "/repo");
    assert.equal(input.sourceHead, "feature:1");
    return { aborted: true, mainHead: "main:1" };
  };
  const canceled = await service.cancel(plan.id);
  assert.equal(aborts, 1);
  assert.equal(canceled.phase, "canceled");
  assert.equal(canceled.cleanupResult.status, "completed");
  assert.equal(canceled.cleanupResult.restoredHead, "main:1");
  assert.equal(canceled.cleanupResult.expectedHead, "main:1");
  assert.equal(canceled.cleanupResult.sourceHead, "feature:1");
  assert.equal((await service.get(plan.id)).conflictResolution.workspace.path, "/resolution");
});

test("full error presentation preserves the last diagnostic line and redacts credentials", () => {
  const message = "Git rejected the target\n" + "detail\n".repeat(2_000) + "Expected HEAD: old\nActual HEAD: new\npassword=hidden\nLAST_DIAGNOSTIC_LINE";
  const job = presentJob({ id: "job", status: "paused", phase: "failed", error: message,
    details: { plan: { targetBranchName: "parent", mainPath: "/parent", orchestration: {}, items: [] },
      audit: [{ code: "MAIN_HEAD_CHANGED" }] } });
  assert.deepEqual(job.availableActions, ["retry", "cancel"]);
  assert.match(job.diagnosticText, /LAST_DIAGNOSTIC_LINE/);
  assert.match(job.diagnosticText, /Expected HEAD: old\nActual HEAD: new/);
  assert.match(job.diagnosticText, /Current target: parent/);
  assert.doesNotMatch(job.diagnosticText, /hidden/);
  assert.doesNotMatch(job.error, /hidden/);
});

async function waitForJob(service, id, status) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const job = (await service.get(id));
    if (job.status === status) return job;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`job ${id} did not reach ${status}`);
}

function enableRollback(fixture) {
  const { service, worktrees } = fixture;
  service.inspectRollbackTarget = async ({ target }) => {
    const tree = worktrees.find(tree => tree.worktreeId === target.worktreeId);
    return { ...target, currentHead: tree.headOid, changedFiles: [], additionalCommits: [], published: false,
      requiresPreservation: false, mode: tree.headOid === target.baselineHead ? "already_restored" : "restore_baseline",
      reviewState: { head: tree.headOid } };
  };
  service.rollbackTarget = async ({ target }) => {
    const tree = worktrees.find(tree => tree.worktreeId === target.worktreeId);
    tree.headOid = target.baselineHead;
    return { mainHead: tree.headOid, aborted: false };
  };
  return fixture;
}

test("cancel review stops the Job but does not reset Git until explicit confirmation", async () => {
  const fixture = enableRollback(memoryFixture({ featureDirty: false, conflictOnce: true }));
  const { service, worktrees } = fixture;
  const plan = await service.preflight("repository:1");
  await service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint });
  await waitForJob(service, plan.id, "paused");
  const source = worktrees[1].headOid;
  worktrees[0].headOid = "manually-resolved";
  const review = await service.prepareRollback(plan.id);
  assert.equal(review.job.phase, "rollback_review");
  assert.equal(worktrees[0].headOid, "manually-resolved");
  assert.ok(!JSON.stringify(review.rollback).includes("reviewState"));
  (await assert.rejects(async () => (await service.retry(plan.id)), { code: "JOB_ACTION_UNAVAILABLE" }));
  const canceled = await service.confirmRollback(plan.id, { confirmed: true, reviewId: review.rollback.id });
  assert.equal(canceled.phase, "canceled_rolled_back");
  assert.equal(worktrees[0].headOid, "main:1");
  assert.equal(worktrees[1].headOid, source);
  assert.equal((await service.confirmRollback(plan.id, { reviewId: review.rollback.id })).status, "canceled");
});

test("changed or lost rollback previews cannot reset a target", async () => {
  const { service, worktrees } = enableRollback(memoryFixture({ featureDirty: false, conflictOnce: true }));
  const plan = await service.preflight("repository:1");
  await service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint });
  await waitForJob(service, plan.id, "paused");
  const review = await service.prepareRollback(plan.id);
  worktrees[0].headOid = "later-head";
  await assert.rejects(service.confirmRollback(plan.id, { confirmed: true, reviewId: review.rollback.id }),
    { code: "ROLLBACK_REVIEW_REQUIRED" });
  assert.equal(worktrees[0].headOid, "later-head");
  const replacement = await service.prepareRollback(plan.id);
  service.rollbackReviews.clear(); // A process restart discards only the ephemeral review.
  await assert.rejects(service.confirmRollback(plan.id, { confirmed: true, reviewId: replacement.rollback.id }),
    { code: "ROLLBACK_REVIEW_REQUIRED" });
  assert.equal((await service.get(plan.id)).phase, "rollback_review");
  assert.equal(worktrees[0].headOid, "later-head");
});

test("a rollback review can explicitly return to integration without resetting branches", async () => {
  const { service, worktrees } = enableRollback(memoryFixture({ featureDirty: false, conflictOnce: true }));
  const plan = await service.preflight("repository:1");
  await service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint });
  await waitForJob(service, plan.id, "paused");
  await service.prepareRollback(plan.id);
  const before = worktrees[0].headOid;
  assert.equal((await service.resumeRollbackReview(plan.id)).status, "queued");
  await waitForJob(service, plan.id, "completed");
  assert.notEqual(worktrees[0].headOid, before);
  assert.equal((await service.get(plan.id)).phase, "completed");
});

test("failed rollback names its target and a fresh review can finish it", async () => {
  const { service, worktrees } = enableRollback(memoryFixture({ featureDirty: false, conflictOnce: true }));
  const plan = await service.preflight("repository:1");
  await service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint });
  await waitForJob(service, plan.id, "paused");
  worktrees[0].headOid = "manually-resolved";
  const preview = await service.prepareRollback(plan.id);
  const reset = service.rollbackTarget;
  service.rollbackTarget = async () => { throw Object.assign(new Error("permission failure with full details"), { code: "GIT_WRITE_FAILED" }); };
  const failed = await service.confirmRollback(plan.id, { confirmed: true, reviewId: preview.rollback.id });
  assert.equal(failed.status, "paused");
  assert.equal(failed.cleanupResult.targetPath, "/repo");
  assert.equal(failed.failureDiagnostic.targetPath, "/repo");
  assert.match(failed.diagnosticText, /full details/);
  assert.ok(failed.availableActions.includes("rollback"));
  assert.equal(worktrees[0].headOid, "manually-resolved");
  service.rollbackTarget = reset;
  const retry = await service.prepareRollback(plan.id);
  assert.equal((await service.confirmRollback(plan.id, { confirmed: true, reviewId: retry.rollback.id })).status, "canceled");
});

test("canceling an in-flight Git step drains it and waits for rollback review", async () => {
  const { service, worktrees } = enableRollback(memoryFixture({ featureDirty: false }));
  let release, entered;
  const admitted = new Promise(resolve => { entered = resolve; });
  service.mergeSource = async () => {
    entered(); await new Promise(resolve => { release = resolve; });
    worktrees[0].headOid = "just-merged";
    return { mainHead: "just-merged", merged: true };
  };
  const plan = await service.preflight("repository:1");
  await service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint });
  await admitted;
  const pending = await service.prepareRollback(plan.id);
  assert.equal(pending.job.phase, "rollback_stopping");
  assert.equal(pending.rollback, null);
  release();
  await waitForJobWhere(service, plan.id, job => job.phase === "rollback_review");
  assert.equal(worktrees[0].headOid, "just-merged");
  const review = await service.prepareRollback(plan.id);
  assert.equal(review.rollback.targets[0].baselineHead, "main:1");
  assert.equal((await service.confirmRollback(plan.id, { confirmed: true, reviewId: review.rollback.id })).status, "canceled");
  assert.equal(worktrees[0].headOid, "main:1");
});

test("stale rollback_running gives a new read-only preview without restarting canceled merge steps", async () => {
  const { service, store, worktrees } = enableRollback(memoryFixture({ featureDirty: false, conflictOnce: true }));
  const plan = await service.preflight("repository:1");
  await service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint });
  await waitForJob(service, plan.id, "paused");
  store.updateWorktreeIntegrationJob(plan.id, { status: "cancellation_requested", phase: "rollback_running" });
  worktrees[0].headOid = "retained-main";
  const preview = await service.prepareRollback(plan.id);
  assert.equal(preview.rollbackState, "reviewing");
  assert.equal(preview.job.phase, "rollback_review");
  assert.ok(preview.job.audit.some(event => event.event === "rollback_interrupted"));
  assert.equal(worktrees[0].headOid, "retained-main");
  assert.ok(!preview.job.availableActions.includes("resume"));
  await assert.rejects(service.resumeRollbackReview(plan.id), { code: "JOB_ACTION_UNAVAILABLE" });
  const done = await service.confirmRollback(plan.id, { confirmed: true, reviewId: preview.rollback.id });
  assert.equal(done.phase, "canceled_rolled_back");
  assert.ok(done.audit.some(event => event.event === "rollback_confirmed"));
});

test("lost Git rollback receipt leaves a named blocked target and a fresh preview", async () => {
  const { service, worktrees } = enableRollback(memoryFixture({ featureDirty: false, conflictOnce: true }));
  const plan = await service.preflight("repository:1");
  await service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint });
  await waitForJob(service, plan.id, "paused");
  const before = worktrees[0].headOid;
  const review = await service.prepareRollback(plan.id);
  let release, enter;
  const entered = new Promise(resolve => { enter = resolve; });
  service.rollbackTarget = async () => {
    enter();
    await new Promise(resolve => { release = resolve; });
    throw Object.assign(new Error("Git receipt unavailable"), { code: "WORKSPACE_EFFECT_OUTCOME_UNKNOWN", outcome: "unknown" });
  };
  const completion = service.confirmRollback(plan.id, { confirmed: true, reviewId: review.rollback.id });
  await entered;
  assert.equal((await service.prepareRollback(plan.id)).rollbackState, "rolling_back");
  release();
  const failed = await completion;
  assert.equal(failed.phase, "cancellation_cleanup_failed");
  assert.equal(failed.cleanupResult.targetPath, "/repo");
  const retry = await service.prepareRollback(plan.id);
  assert.equal(retry.rollbackState, "reviewing");
  assert.equal(retry.job.rollbackConfirmation.reviewId, review.rollback.id);
  assert.equal(worktrees[0].headOid, before);
});

test("dispatch safety coalesces inspections, fails closed and discards stale lifecycle results", async () => {
  const { service, store, worktrees } = memoryFixture({ featureDirty: false });
  const plan = await service.preflight("repository:1");
  store.updateWorktreeIntegrationJob(plan.id, { status: "paused", phase: "failed" });
  service.inspectRepository = async () => { throw new Error("Git state unavailable"); };
  await service.reconcileDispatchSafety(plan.id);
  assert.equal((await service.get(plan.id)).dispatchSafety, undefined);
  let finish, scans = 0;
  service.inspectRepository = () => { scans++; return new Promise(resolve => { finish = resolve; }); };
  const first = service.reconcileDispatchSafety(plan.id), second = service.reconcileDispatchSafety(plan.id);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(scans, 1);
  store.updateWorktreeIntegrationJob(plan.id, { status: "running" });
  finish({ worktrees: structuredClone(worktrees) });
  await Promise.all([first, second]);
  assert.equal((await service.get(plan.id)).dispatchSafety, undefined);
});

test("startup and manual retry inspect an interrupted merge before executing its step", async () => {
  const { service, store, calls } = memoryFixture({ featureDirty: false });
  const plan = await service.preflight("repository:1");
  const job = store.getWorktreeIntegrationJob(plan.id);
  store.updateWorktreeIntegrationJob(plan.id, { status: "running", phase: "merging", details: {
    ...job.details, currentWorktreeId: "wt:feature", plan: { ...job.details.plan,
      items: job.details.plan.items.map(item => item.isMain ? item : { ...item, mergeStatus: "running" }) }
  } });
  service.reconcileMergeEffect = async () => { throw Object.assign(new Error("dirty: user-file"), { code: "INTEGRATION_RECOVERY_BLOCKED" }); };
  await service.recover();
  const blocked = await service.get(plan.id);
  assert.equal(blocked.phase, "outcome_unknown");
  assert.deepEqual(blocked.availableActions, ["retry", "cancel"]);
  await assert.rejects(service.retry(plan.id), /dirty: user-file/);
  assert.ok(!calls.some(call => call.startsWith("merge:")));
  service.reconcileMergeEffect = async input => {
    assert.equal(input.jobId, plan.id);
    assert.equal(input.expectedMainHead, "main:1");
    return "clean_baseline";
  };
  await service.retry(plan.id);
  const done = await waitForJob(service, plan.id, "completed");
  assert.ok(done.audit.some(entry => entry.event === "merge_effect_reconciled"));
  assert.equal(calls.filter(call => call.startsWith("merge:")).length, 1);
});

test("startup reconciles legacy paused reservations without replaying their Git operations", async () => {
  const { service, store, calls } = memoryFixture({ featureDirty: false });
  const job = await service.preflight("repository:1");
  store.updateWorktreeIntegrationJob(job.id, { status: "paused", phase: "failed", error: "unfinished message deliveries" });
  assert.equal(store.listRecoverableWorktreeIntegrationJobs().length, 0);
  await service.recover();
  const recovered = (await service.get(job.id));
  assert.equal(recovered.status, "paused");
  assert.ok(recovered.dispatchSafety.safeWorktrees.some(tree => tree.worktreeId === "wt:feature"));
  assert.equal(recovered.dispatchSafety.verifiedRevision, recovered.dispatchRevision);
  assert.deepEqual(calls, []);
});

test("canceled graph jobs inspect reservations outside the current step before releasing dispatch", async () => {
  const { service, store, worktrees } = memoryFixture({ featureDirty: false });
  const plan = await service.preflight("repository:1");
  const job = store.getWorktreeIntegrationJob(plan.id);
  store.updateWorktreeIntegrationJob(plan.id, { status: "canceled", phase: "canceled_conflict_preserved",
    details: { ...job.details, plan: { ...job.details.plan,
      items: job.details.plan.items.filter(item => item.isMain),
      reservedWorktreeIds: ["wt:main", "wt:feature"] } } });
  const requested = [];
  service.inspectRepository = async (_, options) => {
    requested.push(options.worktreeIds);
    return { worktrees: structuredClone(worktrees.filter(tree => options.worktreeIds.includes(tree.worktreeId))) };
  };
  await service.reconcileDispatchSafety(plan.id);
  assert.deepEqual(new Set(requested[0]), new Set(["wt:main", "wt:feature"]));
  assert.ok((await service.get(plan.id)).dispatchSafety.safeWorktrees.some(tree => tree.worktreeId === "wt:feature"));
  const feature = worktrees.find(tree => tree.worktreeId === "wt:feature");
  feature.operationState = "merge";
  feature.conflictFiles = ["conflict.txt"];
  await service.reconcileDispatchSafety(plan.id);
  assert.ok((await service.get(plan.id)).dispatchSafety.blockedWorktreeIds.includes("wt:feature"));
});

async function pausedAcceptanceFixture() {
  const f = memoryFixture({ featureDirty: false });
  const plan = await f.service.preflight("repository:1");
  const job = f.store.getWorktreeIntegrationJob(plan.id);
  f.store.updateWorktreeIntegrationJob(plan.id, { status: "paused", phase: "awaiting_integration_acceptance",
    details: { ...job.details, plan: { ...job.details.plan,
      orchestration: { version: 1, mainWorktreeId:"wt:main",requestedWorktreeIds:["wt:feature"],includedWorktreeIds:["wt:feature"],groups:[],steps:[] }, reservedWorktreeIds: ["wt:main", "wt:feature"] },
    graphExecution: { index: 0, phase: "executing", reviewedItems: job.details.plan.items,
      steps: [{id:"legacy:acceptance",kind:"acceptance",rootWorkerSessionId:"session:worker-parent",targetWorktreeId:"wt:main",sourceWorktreeIds:[]},
        {id:"legacy:merge",kind:"merge",rootWorkerSessionId:null,targetWorktreeId:"wt:main",sourceWorktreeIds:["wt:feature"]}] } } });
  return { ...f, id: plan.id };
}

test("startup automatically resumes legacy acceptance gates without replaying completed steps", async () => {
  const { service, store, id } = await pausedAcceptanceFixture();
  await service.recover();
  const completed=await waitForJob(service,id,"completed");
  assert.equal(completed.status,"completed");
  const state=store.getWorktreeIntegrationJob(id).details.graphExecution;
  assert.equal(state.steps.find(step=>step.id==="legacy:acceptance").status,"skipped");
  assert.equal(state.steps.find(step=>step.id==="legacy:acceptance").reason,"ACCEPTANCE_SEPARATE_FROM_GIT");
});

test("acceptance waits do not release a source with an unfinished Git operation", async () => {
  const { service, store, worktrees, id } = await pausedAcceptanceFixture();
  worktrees[1].operationState = "rebase";
  await service.reconcileDispatchSafety(id);
  assert.ok(store.getWorktreeIntegrationJob(id).details.dispatchSafety.blockedWorktreeIds.includes("wt:feature"));
});

for (const change of ["commit", "uncommitted edit"]) {
  test(`integration revalidates a released source after an acceptance wait: ${change}`, async () => {
    const { service, store, worktrees, calls, id } = await pausedAcceptanceFixture();
    await service.reconcileDispatchSafety(id);
    const baseline = store.getWorktreeIntegrationJob(id).details.dispatchSafety;
    if (change === "commit") worktrees[1].headOid = "feature:2";
    else { worktrees[1].dirty = true; worktrees[1].statusSummary = " M feature.txt"; }
    await service.reconcileDispatchSafety(id);
    assert.deepEqual(store.getWorktreeIntegrationJob(id).details.dispatchSafety, baseline);
    (await service.retry(id));
    const resumed=await waitForJob(service,id,"completed");
    assert.equal(resumed.resumeRequiresReplan,false);
    assert.ok(calls.some(call=>call.startsWith("merge:")));
  });
}

test("a resumed ordinary merge waits for already running target work before touching Git", async () => {
  const { service, store, calls } = memoryFixture({ featureDirty: false });
  const job = await service.preflight("repository:1");
  store.updateWorktreeIntegrationJob(job.id, { status: "paused", phase: "failed" });
  store.listLogicalSessionsByWorkspaceId = id => id === "wt:main" ? [{ legacySessionId: "session:target" }] : [];
  store.getSession = () => ({ id: "session:target", title: "Target", status: "running" });
  (await service.retry(job.id));
  const waiting = await waitForJob(service, job.id, "paused");
  assert.equal(waiting.phase, "awaiting_session_idle");
  assert.equal(waiting.waitingForSession.reason, "ACTIVE_TURN");
  assert.equal(calls.some(call => call.startsWith("merge:")), false);
});

test("a standalone commit that starts after child delivery admission pauses the original merge until release", async () => {
  const { service, store, calls } = memoryFixture({ featureDirty: false });
  const job = await service.preflight("repository:1");
  store.updateWorktreeIntegrationJob(job.id, {
    idempotencyKey: "child-delivery:accepted:merge:feature", status: "paused", phase: "awaiting_session_idle"
  });
  let commitRunning = true;
  service.assertRepositoryWritable = repositoryId => {
    assert.equal(repositoryId, "repository:1");
    if (commitRunning) throw Object.assign(new Error("A standalone commit is running."), {
      code: "REPOSITORY_BUSY", waitingForDirectCommit: true
    });
  };
  (await service.retry(job.id));
  const waiting = await waitForJob(service, job.id, "paused");
  assert.equal(waiting.phase, "awaiting_repository_commit");
  assert.equal(waiting.failureDiagnostic.code, "REPOSITORY_BUSY");
  assert.equal(calls.some(call => call.startsWith("merge:")), false);
  commitRunning = false;
  (await service.retry(job.id));
  await waitForJob(service, job.id, "completed");
  assert.equal(calls.filter(call => call.startsWith("merge:")).length, 1);
});

async function waitForJobWhere(service, id, predicate) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const job = (await service.get(id));
    if (predicate(job)) return job;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`job ${id} did not reach the expected state`);
}

test("repository summary counts only currently available Worktrees", async () => {
  const { service, worktrees } = memoryFixture();
  worktrees.push({
    worktreeId: "wt:historical", path: "/repo-removed", isMain: false, availability: "missing"
  });

  const [repository] = (await service.repositories());

  assert.equal(repository.worktreeCount, 2);
  assert.equal(repository.mainPath, "/repo");
  assert.equal(repository.availability, "available");
});

test("Worktree links preserve same-title user Sessions and omit coordination shadows without releasing their bindings", async () => {
  const {service, store, worktrees} = memoryFixture({mainDirty:false, featureAlreadyMerged:true, featureDirty:false});
  const tree = worktrees[1];
  const association = id => ({sessionId:id, logicalSessionId:"logical:" + id, title:"Shared title"});
  tree.sessions = ["first", "shadow", "second"].map(association);
  store.getSession = id => ({id, title:"Shared title", status:"complete",
    sessionPurpose:id === "shadow" ? "coordinationShadow" : "ordinary"});
  const readTree = async () => (await service.repository("repository:1")).inventory.worktrees[1];
  assert.deepEqual((await readTree()).associations.map(row => row.sessionId), ["first", "second"]);
  tree.sessions = [association("shadow")];
  const onlyShadow = await readTree();
  assert.deepEqual(onlyShadow.associations, []);
  assert.ok(onlyShadow.deletionBlocker);
  await assert.rejects(service.deleteWorktree("repository:1", tree.worktreeId), {code:"WORKTREE_IN_USE"});
});

test("an archived Session releases only its settled Worktree route", async () => {
  const { service, calls, worktrees, tasks, removalInputs } = memoryFixture({
    mainDirty: false,
    featureAlreadyMerged: true,
    featureDirty: false
  });
  tasks.set("logical:done", { id:"logical:done",legacy_session_id:"session:archived",title: "Finished", status: "done" });
  worktrees[1].sessions = [{
    logicalSessionId: "logical:done", sessionId: "session:archived", active: false, workerSessionId: "logical:done"
  }];

  const detail = await service.repository("repository:1");
  assert.deepEqual(detail.inventory.worktrees[1].associations, []);
  assert.equal(detail.inventory.worktrees[1].deletionBlocker, null);

  const result = await service.deleteWorktree("repository:1", "wt:feature");
  assert.equal(result.status, "removed");
  assert.deepEqual(calls, ["remove:wt:feature"]);
  assert.deepEqual(removalInputs[0].ignoreLogicalSessionIds, ["logical:done"]);
});

test("a running Session still blocks deletion despite an archive marker", async () => {
  const { service, calls, worktrees, tasks } = memoryFixture({
    mainDirty: false,
    featureAlreadyMerged: true,
    featureDirty: false
  });
  tasks.set("logical:done", { id:"logical:done",legacy_session_id:"session:archived",title: "Finished", status: "completed" });
  worktrees[1].sessions = [{
    logicalSessionId: "logical:done", sessionId: "session:archived", active: true, workerSessionId: "logical:done"
  }];

  const detail = await service.repository("repository:1");
  assert.deepEqual(detail.inventory.worktrees[1].associations.map((entry) => entry.workerSessionId), [null]);
  await assert.rejects(() => service.deleteWorktree("repository:1", "wt:feature"), {
    code: "WORKTREE_IN_USE"
  });
  assert.deepEqual(calls, []);
});

test("a legacy done flag alone cannot detach a Session from a Worktree", async () => {
  const { service, calls, worktrees, tasks } = memoryFixture({mainDirty:false,featureAlreadyMerged:true,featureDirty:false});
  tasks.set("session:worker-old", {id:"session:worker-old",status:"done"});
  worktrees[1].sessions = [{logicalSessionId:"logical:old",sessionId:null,active:false,workerSessionId:"session:worker-old"}];
  await assert.rejects(service.deleteWorktree("repository:1","wt:feature"),{code:"TASK_ASSOCIATED"});
  assert.deepEqual(calls, []);
});

test("detail and deletion share effective Task associations and report an actionable failure", async () => {
  const { service, calls, worktrees, tasks, deletionFailures } = memoryFixture({
    mainDirty: false,
    featureAlreadyMerged: true,
    featureDirty: false
  });
  tasks.set("session:worker-active", {
    id: "session:worker-active", title: "Repair workspace routing", status: "in_progress"
  });
  worktrees[1].sessions = [{
    logicalSessionId: "logical:active-task", sessionId: null, active: false,
    workerSessionId: "session:worker-active"
  }];

  const detail = await service.repository("repository:1");
  const associations = detail.inventory.worktrees[1].associations;
  assert.deepEqual(associations.map((entry) => entry.workerSessionId), ["session:worker-active"]);
  assert.deepEqual(detail.inventory.worktrees[1].deletionBlocker, {
    code: "TASK_ASSOCIATED",
    reason: "This Worktree is still associated with Session “Repair workspace routing” (session:worker-active). Archive or move it before deleting the Worktree."
  });

  await assert.rejects(
    () => service.deleteWorktree("repository:1", "wt:feature"),
    (error) => error.code === "TASK_ASSOCIATED"
      && error.message.includes("Repair workspace routing")
      && error.message.includes("session:worker-active")
      && error.message.includes("Archive or move it")
  );
  assert.deepEqual(calls, []);
  assert.deepEqual(deletionFailures, [{
    repositoryId: "repository:1",
    worktreeId: "wt:feature",
    code: "TASK_ASSOCIATED",
    reason: "This Worktree is still associated with Session “Repair workspace routing” (session:worker-active). Archive or move it before deleting the Worktree."
  }]);
});

test("reviewed plan preserves main and commits each dirty task Worktree before deterministic merge", async () => {
  const { service, calls } = memoryFixture();
  const plan = await service.preflight("repository:1");
  assert.deepEqual(plan.plan.items.map((item) => item.worktreeId), ["wt:main", "wt:feature"]);
  assert.deepEqual(plan.plan.mergeOrder, ["wt:feature"]);
  assert.equal(plan.status, "awaiting_confirmation");
  await service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint });
  const completed = await waitForJob(service, plan.id, "completed");
  assert.deepEqual(calls, ["commit:/repo-feature", "merge:feature:1:commit"]);
  assert.equal(completed.progress.fraction, 1);
  assert.equal(completed.plan.items[1].mergeStatus, "completed");
  assert.ok(completed.audit.some((entry) => entry.event === "plan_confirmed"));
  assert.ok(completed.audit.some((entry) => entry.event === "execution_completed"));
});

test("batch merge honors the reviewed source order and explicit target", async () => {
  const { service, calls } = memoryFixture({ featureDirty: false, conflictAttempts: [0, 0] });
  const plan = await service.preflight("repository:1", {
    operationType: "batch_merge",
    sourceWorktreeIds: ["wt:feature-two", "wt:feature"],
    targetWorktreeId: "wt:main"
  });
  assert.equal(plan.plan.operationType, "merge");
  assert.deepEqual(plan.plan.mergeOrder, ["wt:feature-two", "wt:feature"]);
  await service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint });
  const completed = await waitForJob(service, plan.id, "completed");
  assert.equal(completed.plan.targetWorktreeId, "wt:main");
  assert.deepEqual(calls, ["merge:feature:2", "merge:feature:1"]);
});

test("one-way synchronization rebases every source independently and leaves the target out of the steps", async () => {
  const { service, calls } = memoryFixture({ featureDirty: false, conflictAttempts: [0, 0] });
  const plan = await service.preflight("repository:1", {
    operationType: "one_way_sync",
    sourceWorktreeIds: ["wt:feature", "wt:feature-two"],
    targetWorktreeId: "wt:main"
  });
  await service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint });
  const completed = await waitForJob(service, plan.id, "completed");
  assert.equal(completed.plan.operationType, "sync");
  assert.deepEqual([...calls].sort(), [
    "rebase:/repo-feature-two:main:1",
    "rebase:/repo-feature:main:1"
  ]);
});

function concurrentSyncFixture(count = 7) {
  const fixture = memoryFixture({ featureDirty: false });
  const template = fixture.worktrees.find(item => !item.isMain);
  fixture.worktrees.splice(1, fixture.worktrees.length - 1, ...Array.from({ length: count }, (_, index) => ({
    ...structuredClone(template), worktreeId: `wt:sync-${index}`, path: `/sync-${index}`,
    branchName: `feature/sync-${index}`, headOid: `source-${index}`, associations: []
  })));
  fixture.service.inspectSyncWorktree = async ({ item }) => structuredClone(fixture.worktrees.find(row => row.worktreeId === item.worktreeId));
  fixture.start = async () => {
    const plan = await fixture.service.preflight("repository:1", {
      operationType: "one_way_sync", sourceWorktreeIds: fixture.worktrees.slice(1).map(item => item.worktreeId),
      targetWorktreeId: "wt:main"
    });
    await fixture.service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint });
    return plan;
  };
  return fixture;
}

test("sync runs at most three sources concurrently, persists independent results, and avoids execution inventory scans", async () => {
  const fixture = concurrentSyncFixture();
  let running = 0, maximum = 0, scans = 0;
  const gates = [];
  const inspect = fixture.service.inspectRepository;
  fixture.service.inspectRepository = async (...args) => { scans++; return inspect(...args); };
  fixture.service.rebaseSource = async input => {
    running++; maximum = Math.max(maximum, running);
    await new Promise(resolve => gates.push(resolve));
    running--;
    return { headOid: `${input.path}-rebased` };
  };
  const plan = await fixture.start();
  await waitForJobWhere(fixture.service, plan.id, job => job.syncExecution.runningWorktreeIds.length === 3);
  const active = await fixture.service.get(plan.id);
  assert.equal(fixture.service.executionOwner(active.plan.targetWorktreeId), null);
  for (const id of active.syncExecution.runningWorktreeIds) {
    assert.equal(fixture.service.executionOwner(id), plan.id);
  }
  assert.equal(maximum, 3);
  const scansBeforeRebases = scans;
  for (let attempt = 0; attempt < 100 && (await fixture.service.get(plan.id)).status !== "completed"; attempt++) {
    gates.splice(0).forEach(resolve => resolve());
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  const completed = await waitForJob(fixture.service, plan.id, "completed");
  assert.equal(maximum, 3);
  assert.equal(scans, scansBeforeRebases);
  assert.equal(completed.plan.items.filter(item => item.mergeStatus === "completed").length, 7);
  assert.equal(completed.progress.fraction, 1);
  assert.deepEqual(completed.syncExecution.runningWorktreeIds, []);
});

test("sync defers a running Session and a conflict, drains other sources and retries only outstanding items", async () => {
  const fixture = concurrentSyncFixture();
  fixture.worktrees[2].sessions = [{sessionId: "session:active"}];
  const gates = [];
  const started = [];
  fixture.service.rebaseSource = async input => {
    started.push(input.path);
    if (started.length <= 3) await new Promise(resolve => gates.push({ path: input.path, resolve }));
    if (input.path === "/sync-0") throw Object.assign(new Error("conflict"), { code: "REBASE_CONFLICT", conflictFiles: ["shared.txt"] });
    return { headOid: "resolved" };
  };
  const plan = await fixture.start();
  await waitForJobWhere(fixture.service, plan.id, job => job.syncExecution.runningWorktreeIds.length === 3);
  gates.find(gate => gate.path === "/sync-0").resolve();
  await waitForJobWhere(fixture.service, plan.id, job => job.syncExecution.blockedWorktreeIds.length === 2);
  assert.equal((await fixture.service.get(plan.id)).status, "running");
  gates.forEach(gate => gate.resolve());
  const paused = await waitForJob(fixture.service, plan.id, "paused");
  assert.equal(started.length, 6);
  assert.match(paused.error, /feature\/sync-0/);
  assert.match(paused.error, /feature\/sync-1/);
  fixture.worktrees[2].sessions = [];
  assert.equal(paused.plan.items.filter(item => item.mergeStatus === "completed").length, 5);
  fixture.service.rebaseSource = async input => { started.push(input.path); return { headOid: "resolved" }; };
  await fixture.service.retry(plan.id);
  await waitForJob(fixture.service, plan.id, "completed");
  assert.equal(started.filter(path => path === "/sync-1").length, 1);
  assert.equal(started.filter(path => path === "/sync-2").length, 1);
});

test("sync cancellation waits for all started operations and never dispatches remaining sources", async () => {
  const fixture = concurrentSyncFixture();
  const gates = [];
  fixture.service.rebaseSource = async () => {
    await new Promise(resolve => gates.push(resolve));
    return { headOid: "resolved" };
  };
  const plan = await fixture.start();
  await waitForJobWhere(fixture.service, plan.id, job => job.syncExecution.runningWorktreeIds.length === 3);
  await fixture.service.cancel(plan.id);
  assert.equal((await fixture.service.get(plan.id)).status, "cancellation_requested");
  gates[0]();
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal((await fixture.service.get(plan.id)).phase, "stopping");
  gates.forEach(resolve => resolve());
  const canceled = await waitForJob(fixture.service, plan.id, "canceled");
  assert.equal(gates.length, 3);
  assert.equal(canceled.plan.items.filter(item => item.mergeStatus === "completed").length, 3);
  assert.deepEqual(canceled.syncExecution.runningWorktreeIds, []);
});

test("sync cancel aborts each conflicted source, retains success and retries only failed cleanup", async () => {
  const fixture = concurrentSyncFixture(3);
  fixture.service.rebaseSource = async ({ path }) => {
    if (path === "/sync-2") return { headOid: "synced" };
    throw Object.assign(new Error("source rebase conflict"), { code: "REBASE_CONFLICT", conflictFiles: ["shared.txt"] });
  };
  const attempts = [];
  fixture.service.abortSyncSource = async ({ item }) => {
    if (item.path === "/sync-1" && !attempts.includes(item.path)) {
      attempts.push(item.path);
      throw new Error("Git lock");
    }
    attempts.push(item.path);
  };
  const plan = await fixture.start();
  await waitForJob(fixture.service, plan.id, "paused");
  const blocked = await fixture.service.cancel(plan.id);
  assert.equal(blocked.phase, "cancellation_cleanup_failed");
  assert.match(blocked.error, /feature\/sync-1.*Git lock/);
  assert.deepEqual(blocked.availableActions, ["cancel"]);
  const canceled = await fixture.service.cancel(plan.id);
  assert.equal(canceled.phase, "canceled");
  assert.deepEqual(attempts.sort(), ["/sync-0", "/sync-1", "/sync-1"]);
  assert.equal(canceled.plan.items.find(item => item.path === "/sync-2").mergeStatus, "completed");
});

test("automatic sync requires a persisted grant and checks it again at execution", async () => {
  const { service, calls } = memoryFixture({ featureDirty: false });
  const plan = await service.preflight("repository:1", {
    operationType: "one_way_sync", sourceWorktreeIds: ["wt:feature"], targetWorktreeId: "wt:main"
  });
  const input = { confirmed: true, planFingerprint: plan.planFingerprint,
    automaticFollow: { worktreeId: "wt:feature", revision: 1 } };
  await assert.rejects(service.confirm(plan.id, input), { code: "AUTO_FOLLOW_NOT_AUTHORIZED" });
  service.authorizeAutomaticFollow = () => true;
  await service.confirm(plan.id, input);
  service.authorizeAutomaticFollow = () => false;
  const paused = await waitForJob(service, plan.id, "paused");
  assert.match(paused.error, /disabled or its binding changed/);
  assert.deepEqual(calls, []);
  assert.equal(paused.notification.automaticFollow, true);
  (await service.retry(plan.id)); // Explicit manual retry is not constrained by a revoked auto grant.
  await waitForJob(service, plan.id, "completed");
  assert.equal((await service.get(plan.id)).automaticFollow, null);
  assert.deepEqual(calls, ["rebase:/repo-feature:main:1"]);
});

test("sync consults executing turns and ignores the delivery queue", async () => {
  for (const automatic of [false, true]) {
    for (const dispatched of [false, true]) {
      const { service, store, calls, worktrees } = memoryFixture({ featureDirty: false });
      const plan = await service.preflight("repository:1", {
        operationType: "one_way_sync", sourceWorktreeIds: ["wt:feature"], targetWorktreeId: "wt:main"
      });
      service.authorizeAutomaticFollow = () => true;
      worktrees[1].sessions = [{sessionId: "session:idle"}];
      let checks = 0;
      store.getSessionRuntimeBlocker = () => assert.fail("sync must not consult delivery state");
      if (automatic) store.readIntegrationBlockerId = () => assert.fail("auto-follow must not consult paused reviews");
      store.listUnsettledSessionTurns = id => {
        assert.equal(id, "session:idle");
        checks++;
        return dispatched ? [{execution_status:"running"}] : [];
      };
      await service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint,
        ...(automatic && { automaticFollow: { worktreeId: "wt:feature", revision: 1 } }) });
      await waitForJob(service, plan.id, dispatched ? "paused" : "completed");
      assert.ok(checks > 0);
      assert.deepEqual(calls, dispatched ? [] : ["rebase:/repo-feature:main:1"]);
    }
  }
});

test("automatic sync preserves dirty inputs while active Session writes still wait", async () => {
  for (const kind of ["dirty-source", "busy-source", "dirty-target", "busy-target"]) {
    const { service, calls, worktrees } = memoryFixture({ featureDirty: false });
    service.authorizeAutomaticFollow = () => true;
    const plan = await service.preflight("repository:1", {
      operationType: "one_way_sync", sourceWorktreeIds: ["wt:feature"], targetWorktreeId: "wt:main"
    });
    await service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint,
      automaticFollow: { worktreeId: "wt:feature", revision: 1 } });
    if(kind==="dirty-source") {worktrees[1].dirty=true;worktrees[1].statusSummary=" M new.txt";}
    if(kind==="dirty-target") worktrees[0].dirty=true;
    if(kind==="busy-source") worktrees[1].sessions=[{sessionId:"session:active",logicalSessionId:"logical:active"}];
    if(kind==="busy-target") worktrees[0].sessions=[{sessionId:"session:active",logicalSessionId:"logical:active"}];
    const result=await waitForJob(service,plan.id,kind==="busy-source" ? "paused" : "completed");
    if(kind==="busy-source") {assert.match(result.error,/会话正在执行/);assert.deepEqual(calls,[]);}
    else {assert.ok(calls.some(call=>call.startsWith("rebase:/repo-feature:")));assert.ok(!calls.includes("commit:/repo-main"));}
  }
});

test("convergence merges all selected heads then fast-forwards every non-base branch to one result", async () => {
  const { service, calls, worktrees } = memoryFixture({ featureDirty: false, conflictAttempts: [0, 0] });
  const plan = await service.preflight("repository:1", {
    operationType: "converge",
    sourceWorktreeIds: ["wt:main", "wt:feature", "wt:feature-two"],
    targetWorktreeId: "wt:main"
  });
  await service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint });
  const completed = await waitForJob(service, plan.id, "completed");
  assert.equal(completed.plan.operationType, "converge");
  assert.equal(new Set(worktrees.map((worktree) => worktree.headOid)).size, 1);
  assert.deepEqual(calls, [
    "prepare-convergence:main:1",
    "merge:feature:1",
    "merge:feature:2",
    "fast-forward:/repo:main:1:merge:merge",
    "fast-forward:/repo-feature:main:1:merge:merge",
    "fast-forward:/repo-feature-two:main:1:merge:merge",
    "cleanup-convergence:main:1:merge:merge"
  ]);
});

test("branch operation survives candidate cache loss using its explicit source and target",async()=>{
 const {service}=memoryFixture({featureDirty:false,conflictAttempts:[0,0]});
 const options={operationType:"merge",sourceWorktreeIds:["wt:feature-two","wt:feature"],targetWorktreeId:"wt:main"};
 const candidate=await service.createCandidate("repository:1",options);service.integrationCandidates.clear();
 await assert.rejects(()=>service.startCandidate("repository:1",{candidateId:candidate.id,idempotencyKey:"missing-options"}),{code:"CANDIDATE_OPTIONS_REQUIRED"});
 const job=await service.startCandidate("repository:1",{...options,candidateId:candidate.id,candidateFingerprint:candidate.planFingerprint,idempotencyKey:"current-options"});
 assert.equal(job.status,"queued");assert.deepEqual(job.plan.mergeOrder,options.sourceWorktreeIds);
});

test("integration candidates are non-persistent and start one durable idempotent execution", async () => {
  const { service, store } = memoryFixture();
  const candidate = await service.createCandidate("repository:1");

  assert.match(candidate.id, /^integration_candidate:/);
  assert.equal(candidate.fingerprint, candidate.planFingerprint);
  assert.equal(candidate.fingerprintVersion, 1);
  assert.ok(candidate.expiresAt > candidate.generatedAt);
  assert.deepEqual(store.listWorktreeIntegrationJobs("repository:1"), []);

  const input = {
    candidateId: candidate.id,
    candidateFingerprint: candidate.planFingerprint,
    idempotencyKey: "confirm:one"
  };
  const started = await service.startCandidate("repository:1", input);
  const repeated = await service.startCandidate("repository:1", input);

  assert.equal(started.id, repeated.id);
  assert.equal(started.status, "queued");
  assert.equal(started.idempotencyKey, "confirm:one");
  assert.equal(started.fingerprintVersion, 1);
  assert.equal(started.startRequestFingerprintVersion, 1);
  assert.match(started.startRequestFingerprint, /^[a-f0-9]{64}$/);
  assert.equal(store.listWorktreeIntegrationJobs("repository:1").length, 1);
  await assert.rejects(
    () => service.startCandidate("repository:1", { ...input, candidateFingerprint: "different" }),
    { code: "IDEMPOTENCY_KEY_REUSED", statusCode: 409 }
  );
});

test("candidate routes reject non-object request bodies", async () => {
  const { service } = memoryFixture();
  for (const body of [null, []]) {
    await assert.rejects(
      () => service.createCandidate("repository:1", body),
      { code: "INVALID_REQUEST_BODY", statusCode: 400 }
    );
    await assert.rejects(
      () => service.startCandidate("repository:1", body),
      { code: "INVALID_REQUEST_BODY", statusCode: 400 }
    );
  }
});

test("legacy awaiting-confirmation rows do not count as active durable executions", async () => {
  const { service, store } = memoryFixture({ featureAlreadyMerged: true, featureDirty: false });
  const legacy = await service.preflight("repository:1");
  assert.equal(legacy.status, "completed");

  const activeFixture = memoryFixture();
  const awaiting = await activeFixture.service.preflight("repository:1");
  assert.equal(awaiting.status, "awaiting_confirmation");
  const candidate = await activeFixture.service.createCandidate("repository:1");
  const started = await activeFixture.service.startCandidate("repository:1", {
    candidateId: candidate.id,
    candidateFingerprint: candidate.planFingerprint,
    idempotencyKey: "confirm:alongside-legacy-review"
  });
  assert.equal(started.status, "queued");
  assert.equal(activeFixture.store.listWorktreeIntegrationJobs("repository:1").length, 2);
  assert.equal(store.listWorktreeIntegrationJobs("repository:1").length, 1);
});

test("candidate protected-file decisions are bound to the reviewed candidate and paths", async () => {
  const { service } = memoryFixture({ protectedPaths: [".corptie/private.json"] });
  const candidate = await service.createCandidate("repository:1");
  const feature = candidate.plan.items.find((item) => item.worktreeId === "wt:feature");
  assert.match(feature.commitProtection.protectedPathsDigest, /^[a-f0-9]{64}$/);

  const baseInput = {
    candidateId: candidate.id,
    candidateFingerprint: candidate.planFingerprint,
    commitProtectionDecisions: [{
      worktreeId: "wt:feature", decision: "ignore", neverRemind: false,
      candidateFingerprint: candidate.planFingerprint,
      protectedPathsDigest: feature.commitProtection.protectedPathsDigest
    }]
  };
  await assert.rejects(
    () => service.startCandidate("repository:1", {
      candidateId: candidate.id,
      candidateFingerprint: candidate.planFingerprint,
      idempotencyKey: "confirm:missing-bindings",
      commitProtectionDecisions: [{
        worktreeId: "wt:feature", decision: "ignore", neverRemind: false
      }]
    }),
    { code: "COMMIT_PROTECTION_DECISION_STALE", statusCode: 409 }
  );
  await assert.rejects(
    () => service.startCandidate("repository:1", {
      ...baseInput,
      idempotencyKey: "confirm:wrong-digest",
      commitProtectionDecisions: [{
        ...baseInput.commitProtectionDecisions[0], protectedPathsDigest: "wrong"
      }]
    }),
    { code: "COMMIT_PROTECTION_DECISION_STALE", statusCode: 409 }
  );
  await assert.rejects(
    () => service.startCandidate("repository:1", {
      ...baseInput,
      idempotencyKey: "confirm:wrong-candidate",
      commitProtectionDecisions: [{
        ...baseInput.commitProtectionDecisions[0], candidateFingerprint: "wrong"
      }]
    }),
    { code: "COMMIT_PROTECTION_DECISION_STALE", statusCode: 409 }
  );
  const started = await service.startCandidate("repository:1", {
    ...baseInput,
    idempotencyKey: "confirm:protected"
  });
  assert.equal(
    started.commitProtectionDecisions["wt:feature"].candidateFingerprint,
    candidate.planFingerprint
  );
  assert.equal(
    started.commitProtectionDecisions["wt:feature"].protectedPathsDigest,
    feature.commitProtection.protectedPathsDigest
  );
});

test("candidate generation and serialized confirmation always request fresh inspections", async () => {
  const inspectionOptions = [];
  const inspection = {
    repositoryId: "repository:1", inventoryVersion: "inventory:fresh", mainWorktreeId: "wt:main",
    mainPath: "/repo", mainHeadOid: "main:1", worktrees: [{
      worktreeId: "wt:main", path: "/repo", isMain: true, availability: "available",
      headOid: "main:1", branchName: "main", dirty: false, statusSummary: "", changedFiles: [],
      aheadOfMain: 0, behindMain: 0, mergedIntoMain: true, isLocked: false, isPrunable: false,
      isDetached: false, operationState: null, conflictFiles: [], sessions: []
    }]
  };
  const { service, store } = memoryFixture({
    featureAlreadyMerged: true,
    featureDirty: false,
    inspectRepository: async (_repositoryId, options) => {
      inspectionOptions.push(structuredClone(options));
      return structuredClone(inspection);
    }
  });
  const candidate = await service.createCandidate("repository:1");
  const input = {
    candidateId: candidate.id,
    candidateFingerprint: candidate.planFingerprint,
    idempotencyKey: "confirm:concurrent"
  };
  const [first, second] = await Promise.all([
    service.startCandidate("repository:1", input),
    service.startCandidate("repository:1", input)
  ]);

  assert.equal(first.id, second.id);
  assert.equal(store.listWorktreeIntegrationJobs("repository:1").length, 1);
  assert.deepEqual(inspectionOptions, [
    { forceFresh: true, reason: "integration_candidate_generation" },
    { forceFresh: true, reason: "integration_current_plan" }
  ]);
});

test("distinct concurrent execution requests serialize admission without rejecting unrelated intent", async () => {
  const inspection = {
    repositoryId: "repository:1", inventoryVersion: "inventory:bounded", mainWorktreeId: "wt:main",
    mainPath: "/repo", mainHeadOid: "main:1", worktrees: [{
      worktreeId: "wt:main", path: "/repo", isMain: true, availability: "available",
      headOid: "main:1", branchName: "main", dirty: false, statusSummary: "", changedFiles: [],
      aheadOfMain: 0, behindMain: 0, mergedIntoMain: true, isLocked: false, isPrunable: false,
      isDetached: false, operationState: null, conflictFiles: [], sessions: []
    }]
  };
  let inspections = 0;
  let releaseConfirmation;
  let confirmationStarted;
  const entered = new Promise((resolve) => { confirmationStarted = resolve; });
  const gate = new Promise((resolve) => { releaseConfirmation = resolve; });
  const { service } = memoryFixture({
    inspectRepository: async () => {
      inspections += 1;
      if (inspections === 2) {
        confirmationStarted();
        await gate;
      }
      return structuredClone(inspection);
    }
  });
  const candidate = await service.createCandidate("repository:1");
  const first = service.startCandidate("repository:1", {
    candidateId: candidate.id,
    candidateFingerprint: candidate.planFingerprint,
    idempotencyKey: "confirm:first"
  });
  await entered;
  const second=service.startCandidate("repository:1",{candidateId:candidate.id,candidateFingerprint:candidate.planFingerprint,idempotencyKey:"confirm:distinct"});
  releaseConfirmation();
  const [one,two]=await Promise.all([first,second]);
  assert.notEqual(one.id,two.id);assert.equal(inspections,3);
});

test("starting an old candidate automatically builds the current input without another confirmation",async()=>{
 const {service,worktrees}=memoryFixture();const candidate=await service.createCandidate("repository:1");
 worktrees[1].statusSummary=" M feature.txt\n?? newly-added.txt";worktrees[1].changedFiles.push("newly-added.txt");
 const job=await service.startCandidate("repository:1",{candidateId:candidate.id,candidateFingerprint:candidate.planFingerprint,idempotencyKey:"current-input"});
 assert.equal(job.status,"queued");assert.ok(job.plan.items[1].changedFiles.includes("newly-added.txt"));
});

test("a changed inventory version refreshes automatically even when no Git effect is needed",async()=>{
 const {service}=memoryFixture({featureAlreadyMerged:true,featureDirty:false});
 const candidate=await service.createCandidate("repository:1");
 const job=await service.startCandidate("repository:1",{candidateId:candidate.id,candidateFingerprint:"old-inventory",idempotencyKey:"inventory-refresh"});
 assert.equal(job.status,"completed");
});

test("expired candidates execute the authorized current request without a refresh prompt",async()=>{
 let clock=10000;const {service,store}=memoryFixture({candidateTtlMs:1000,now:()=>clock});
 const candidate=await service.createCandidate("repository:1");clock+=2000;
 const job=await service.startCandidate("repository:1",{candidateId:candidate.id,candidateFingerprint:candidate.planFingerprint,idempotencyKey:"expired-current"});
 assert.equal(job.status,"queued");assert.equal(store.listWorktreeIntegrationJobs("repository:1").length,1);
});

test("candidate cache keeps at most eight entries per repository", async () => {
  const { service } = memoryFixture({ featureAlreadyMerged: true, featureDirty: false });
  for (let index = 0; index < 12; index += 1) {
    await service.createCandidate("repository:1");
  }
  assert.equal(service.integrationCandidates.size, 8);
  assert.equal(
    [...service.integrationCandidates.values()]
      .filter((entry) => entry.repositoryId === "repository:1").length,
    8
  );
});

test("an awaiting-confirmation plan prevents duplicate preflight jobs", async () => {
  const { service } = memoryFixture();
  const plan = await service.preflight("repository:1");

  const another=await service.preflight("repository:1");
  assert.notEqual(another.id,plan.id);
  assert.equal((await service.get(plan.id)).id, plan.id);
});

test("a stale review can be canceled with an audit record before creating a fresh preflight", async () => {
  const { service } = memoryFixture();
  const stale = await service.preflight("repository:1");
  const canceled = await service.cancel(stale.id);

  assert.equal(canceled.status, "canceled");
  assert.equal(canceled.phase, "canceled");
  assert.ok(canceled.completedAt);
  assert.equal(canceled.audit.at(-1).event, "execution_canceled");
  const fresh = await service.preflight("repository:1");
  assert.equal(fresh.status, "awaiting_confirmation");
  assert.notEqual(fresh.id, stale.id);
});

test("legacy confirmation maps an active-index race to INTEGRATION_JOB_ACTIVE", async () => {
  const { service, store } = memoryFixture();
  const plan = await service.preflight("repository:1");
  const update = store.updateWorktreeIntegrationJob.bind(store);
  store.updateWorktreeIntegrationJob = (id, patch) => {
    if (patch.status === "queued") {
      throw new Error("UNIQUE constraint failed: worktree_integration_jobs.repository_id");
    }
    return update(id, patch);
  };
  await assert.rejects(
    () => service.confirm(plan.id, {
      confirmed: true,
      planFingerprint: plan.planFingerprint
    }),
    { code: "INTEGRATION_JOB_ACTIVE", statusCode: 409 }
  );
});

test("confirmation revalidates the reviewed plan before queuing any Git operation", async () => {
  const { service, calls, worktrees } = memoryFixture();
  const plan = await service.preflight("repository:1");
  worktrees[1].statusSummary = " M feature.txt\n?? added-after-review.txt";
  worktrees[1].changedFiles.push("added-after-review.txt");

  const stale = await service.confirm(plan.id, {
    confirmed: true,
    planFingerprint: plan.planFingerprint
  });

  assert.equal(stale.status,"queued");
  assert.ok(stale.plan.items[1].changedFiles.includes("added-after-review.txt"));
  await waitForJob(service,plan.id,"completed");
});

test("main changes introduced after review produce a recoverable stale plan without Git operations", async () => {
  const { service, calls, worktrees } = memoryFixture();
  const plan = await service.preflight("repository:1");
  worktrees[0].dirty = true;
  worktrees[0].statusSummary = " M local-main.txt";
  worktrees[0].changedFiles = ["local-main.txt"];

  const stale = await service.confirm(plan.id, {
    confirmed: true,
    planFingerprint: plan.planFingerprint
  });

  assert.equal(stale.status,"queued");
  await waitForJob(service,plan.id,"completed");
  assert.equal(calls.includes("commit:/repo"),false);
});

test("a running task stops at the next safe boundary and automatically creates a fresh plan", async () => {
  let releaseCommit;
  const commitGate = new Promise((resolve) => { releaseCommit = resolve; });
  const { service, store, calls } = memoryFixture({ commitGate });
  const plan = await service.preflight("repository:1");
  await service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint });
  await waitForJobWhere(service, plan.id, (job) => job.phase === "committing");

  const stopping = await service.cancel(plan.id, { replan: true });
  assert.equal(stopping.status, "cancellation_requested");
  assert.equal(stopping.phase, "stopping");
  releaseCommit();

  const canceled = await waitForJob(service, plan.id, "canceled");
  assert.equal(canceled.plan.items.find((item) => item.worktreeId === "wt:feature").commitStatus, "completed");
  assert.deepEqual(calls, ["commit:/repo-feature"]);
  const replacement = store.listWorktreeIntegrationJobs("repository:1")
    .find((job) => job.id !== plan.id && job.status === "awaiting_confirmation");
  assert.ok(replacement, JSON.stringify(store.listWorktreeIntegrationJobs("repository:1")));
  assert.equal(canceled.replacementJobId, replacement.id);
});

test("stop and re-preflight is idempotent for an inactive task", async () => {
  const { service, store } = memoryFixture();
  const plan = await service.preflight("repository:1");
  const replacement = await service.cancel(plan.id, { replan: true });
  const retried = await service.cancel(plan.id, { replan: true });

  assert.equal(replacement.id, retried.id);
  assert.equal(store.listWorktreeIntegrationJobs("repository:1").length, 2);
});

test("a persisted stop request completes and rebuilds its plan after backend recovery", async () => {
  const { service, store } = memoryFixture();
  const plan = await service.preflight("repository:1");
  const persisted = store.getWorktreeIntegrationJob(plan.id);
  store.updateWorktreeIntegrationJob(plan.id, {
    status: "cancellation_requested",
    phase: "stopping",
    details: { ...persisted.details, replanAfterCancel: true }
  });

  assert.equal(await service.recover(), 1);
  assert.equal((await service.get(plan.id)).status, "canceled");
  const replacement = store.listWorktreeIntegrationJobs("repository:1")
    .find((job) => job.id !== plan.id);
  assert.equal(replacement.status, "awaiting_confirmation");
});

test("merge conflict preserves a paused item and retry resumes the same idempotent task", async () => {
  const { service } = memoryFixture({ conflictOnce: true });
  const plan = await service.preflight("repository:1");
  await service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint });
  const paused = await waitForJob(service, plan.id, "paused");
  assert.equal(paused.phase, "conflict");
  assert.equal(paused.plan.items[1].mergeStatus, "conflict");
  assert.deepEqual(paused.plan.items[1].conflictFiles, ["shared.txt"]);

  (await service.retry(plan.id));
  const completed = await waitForJob(service, plan.id, "completed");
  assert.equal(completed.plan.items[1].mergeStatus, "recovered");
  assert.equal(completed.plan.items[0].commitStatus, "not_needed");
});

test("a queued child merge lets the owner of an unresolved merge finish first", async () => {
  const {service,store,calls}=memoryFixture({conflictAttempts:[1,0],featureDirty:false});
  const options=id=>({operationType:"merge",sourceWorktreeIds:[id],targetWorktreeId:"wt:main"});
  const start=async (id,key)=>{
    const input=options(id);
    const candidate=await service.createCandidate("repository:1",input);
    return service.startCandidate("repository:1",{...input,candidateId:candidate.id,
      candidateFingerprint:candidate.planFingerprint,idempotencyKey:key});
  };
  const first=await start("wt:feature","child-delivery:first");
  assert.equal((await waitForJob(service,first.id,"paused")).phase,"conflict");
  const second=await start("wt:feature-two","child-delivery:second");
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal((await service.get(second.id)).status,"queued");
  assert.ok(!calls.includes("merge:feature:2"));
  (await service.retry(first.id));
  await waitForJob(service,first.id,"completed");
  await waitForJob(service,second.id,"completed");
  assert.equal(calls.filter(call=>call==="merge:feature:2").length,1);
  assert.equal(store.listWorktreeIntegrationJobs("repository:1").length,2);
});

test("stop and re-preflight aborts the task-owned main merge before creating a replacement plan", async () => {
  const { service, store, calls } = memoryFixture({ conflictOnce: true });
  const plan = await service.preflight("repository:1");
  await service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint });
  const paused = await waitForJob(service, plan.id, "paused");

  const replacement = await service.cancel(paused.id, { replan: true });

  assert.equal(replacement.status, "awaiting_confirmation");
  assert.deepEqual(calls.slice(-1), ["abort-merge:feature:1:commit"]);
  const canceled = store.getWorktreeIntegrationJob(paused.id);
  assert.equal(canceled.status, "canceled");
  assert.equal(canceled.phase, "canceled");
  assert.equal(canceled.details.replacementJobId, replacement.id);
  assert.ok(canceled.details.audit.some((entry) => entry.event === "conflict_merge_aborted"));
  assert.ok(canceled.details.audit.some((entry) => entry.event === "replacement_preflight_ready"));
});

test("cancel aborts the task-owned main merge without creating a replacement plan", async () => {
  const { service, store, calls } = memoryFixture({ conflictOnce: true });
  const plan = await service.preflight("repository:1");
  await service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint });
  const paused = await waitForJob(service, plan.id, "paused");

  const canceled = await service.cancel(paused.id, { replan: false });

  assert.equal(canceled.status, "canceled");
  assert.equal(canceled.phase, "canceled");
  assert.deepEqual(calls.slice(-1), ["abort-merge:feature:1:commit"]);
  assert.equal(store.listWorktreeIntegrationJobs("repository:1").length, 1);
  assert.ok(canceled.audit.some((entry) => entry.event === "conflict_merge_aborted"));
});

test("a plain stop retires a stale conflict even after a failed replan", async () => {
  const { service, store } = memoryFixture({ conflictOnce: true });
  const plan = await service.preflight("repository:1");
  await service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint });
  await waitForJob(service, plan.id, "paused");
  const job = store.getWorktreeIntegrationJob(plan.id);
  store.updateWorktreeIntegrationJob(plan.id, { phase: "replanning_cleanup_failed",
    details: { ...job.details, replanAfterCancel: true } });
  service.abortMerge = async input => {
    assert.equal(input.preserveTargetChanges, true);
    return { aborted: false, mainHead: "main:advanced" };
  };

  const stopped = await service.cancel(plan.id, { replan: false });
  assert.equal(stopped.status, "canceled");
  assert.equal(stopped.cleanupResult.restoredHead, "main:advanced");
  assert.equal(stopped.cleanupResult.aborted, false);
  assert.equal(store.listWorktreeIntegrationJobs("repository:1").length, 1);
});

test("cancel stays paused when the task-owned main merge cannot be restored", async () => {
  const restoreError = new Error("main did not return to its recorded clean state");
  restoreError.code = "MAIN_NOT_RESTORED";
  const { service, store, calls } = memoryFixture({ conflictOnce: true, abortMergeError: restoreError });
  const plan = await service.preflight("repository:1");
  await service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint });
  const paused = await waitForJob(service, plan.id, "paused");

  const failed = await service.cancel(paused.id, { replan: false });

  assert.equal(failed.status, "paused");
  assert.equal(failed.phase, "cancellation_cleanup_failed");
  assert.equal(failed.error, restoreError.message);
  assert.deepEqual(calls.slice(-1), ["abort-merge:feature:1:commit"]);
  assert.equal(store.listWorktreeIntegrationJobs("repository:1").length, 1);
});

test("stop and re-preflight never creates a replacement plan when main cannot be restored", async () => {
  const restoreError = new Error("Git aborted the merge, but main did not return to its recorded clean state.");
  restoreError.code = "MAIN_NOT_RESTORED";
  const { service, store, calls } = memoryFixture({ conflictOnce: true, abortMergeError: restoreError });
  const plan = await service.preflight("repository:1");
  await service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint });
  const paused = await waitForJob(service, plan.id, "paused");

  const failed = await service.cancel(paused.id, { replan: true });

  assert.equal(failed.id, plan.id);
  assert.equal(failed.status, "paused");
  assert.equal(failed.phase, "replanning_cleanup_failed");
  assert.match(failed.error, /did not return to its recorded clean state/);
  assert.deepEqual(calls.slice(-1), ["abort-merge:feature:1:commit"]);
  assert.equal(store.listWorktreeIntegrationJobs("repository:1").length, 1);
  assert.ok(failed.audit.some((entry) =>
    entry.event === "conflict_merge_cleanup_failed" && entry.code === "MAIN_NOT_RESTORED"));
});

test("a paused merge conflict launches an Agent and resumes automatically when its Session completes", async () => {
  const { service, calls, worktrees } = memoryFixture({ conflictOnce: true });
  const plan = await service.preflight("repository:1");
  await service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint });
  const paused = await waitForJob(service, plan.id, "paused");

  const delegated = await service.resolveConflictWithAgent(paused.id);

  assert.equal(delegated.status, "paused");
  assert.equal(delegated.phase, "conflict_resolution_running");
  assert.equal(delegated.conflictResolution.workspace.path, "/repo-integration");
  assert.equal(delegated.conflictResolution.sessionId, "session:conflict");
  assert.equal(delegated.conflictResolution.worktreeId, "wt:feature");
  assert.equal(delegated.conflictResolution.conflictKey, createHash("sha256").update(JSON.stringify({
    jobId: delegated.id,
    worktreeId: "wt:feature",
    sourceHead: "feature:1:commit",
    expectedMainHead: "main:1",
    conflictFiles: ["shared.txt"]
  })).digest("hex"));
  assert.equal(delegated.conflictResolution.agentName, "Conflict Agent");
  assert.deepEqual(calls.slice(-3), [
    "prepare-conflict:feature:1:commit",
    "launch-agent:wt:feature",
    "create-plan-task"
  ]);
  assert.ok(delegated.audit.some((entry) => entry.event === "conflict_workspace_created"));
  assert.ok(delegated.audit.some((entry) => entry.event === "conflict_agent_started"));
  worktrees.push({
    worktreeId: "wt:integration", path: "/repo-integration", isMain: false, availability: "available",
    headOid: "integration:feature:1:commit", branchName: "integration/job-1", dirty: false,
    statusSummary: "", changedFiles: [], aheadOfMain: 1, behindMain: 0, mergedIntoMain: false,
    isLocked: false, isPrunable: false, isDetached: false, operationState: null, conflictFiles: [], sessions: []
  });
  const [resuming] = await service.reconcileConflictResolutionSession(delegated.conflictResolution.sessionId);
  assert.equal(resuming.status, "queued");
  assert.equal(resuming.phase, "conflict_resolution_resume_queued");
  assert.equal(resuming.conflictResolution.status, "ready");
  assert.ok(resuming.audit.some((entry) =>
    entry.event === "conflict_agent_completed" && entry.automaticResume === true));
  const completed = await waitForJob(service, plan.id, "completed");
  assert.ok(completed.audit.some((entry) => entry.event === "conflict_resolution_verified"
    && entry.sessionName === "Resolve conflicts"
    && entry.branchName === "integration/job-1"
    && entry.worktreePath === "/repo-integration"
    && entry.retryCount === 0
    && entry.failureStage === "completed"));
});

test("legacy child delivery persists the observed conflict base and finishes the original job", async () => {
  const {service,store,worktrees} = memoryFixture({conflictOnce:true});
  const plan = await service.preflight("repository:1");
  await service.confirm(plan.id, {confirmed:true,planFingerprint:plan.planFingerprint});
  await waitForJob(service, plan.id, "paused");
  const raw = store.getWorktreeIntegrationJob(plan.id);
  const item = raw.details.plan.items.find(entry => entry.mergeStatus === "conflict");
  delete item.conflictTargetHead;
  raw.details.plan.mainHeadBefore = "old-parent";
  store.updateWorktreeIntegrationJob(plan.id, {details:raw.details,idempotencyKey:"child-delivery:legacy:merge:aa"});
  store.readApprovedChildDeliveryRow = () => null;
  service.inspectLegacyConflict = async evidence => {
    assert.equal(evidence.expectedMainHead, "old-parent");
    assert.equal(evidence.sourceHead, item.commitHead ?? item.sourceHeadBefore);
    return worktrees[0].headOid;
  };
  const delegated = await service.resolveConflictWithAgent(plan.id);
  const saved = delegated.plan.items.find(entry => entry.worktreeId === item.worktreeId);
  assert.equal(saved.conflictTargetHead, worktrees[0].headOid);
  assert.equal(saved.recoveredConflictBaseline,true);
  assert.ok(delegated.audit.some(event => event.event === "conflict_target_head_recovered" && event.previousHead === "old-parent"));
  await service.reconcileConflictResolutionSession(delegated.conflictResolution.sessionId);
  const completed = await waitForJob(service,plan.id,"completed");
  assert.equal(completed.plan.items.find(entry => entry.worktreeId === item.worktreeId).mergeMainHead, saved.conflictTargetHead+":merge");
});

test("a conflict decision publishes one actionable notice and defers Git verification until answered",async()=>{
  const {service,store,calls}=memoryFixture({conflictOnce:true});
  const plan=await service.preflight("repository:1");
  await service.confirm(plan.id,{confirmed:true,planFingerprint:plan.planFingerprint});
  await waitForJob(service,plan.id,"paused");
  const delegated=await service.resolveConflictWithAgent(plan.id);
  const notices=[];
  service.onEvent=(type,payload)=>{if(type==="ChildTaskAttentionRequired") notices.push(payload.notice);};
  store.readConflictDecisionWait=()=>({stepId:"choice",question:"恢复原操作还是返回原页面？"});
  const waiting=await service.get(plan.id);
  assert.equal(waiting.phase,"conflict_waiting_for_user");
  await service.get(plan.id);
  assert.equal(notices.length,1);
  assert.equal(notices[0].messageId,notices[0].id);
  assert.equal(notices[0].sessionId,delegated.conflictResolution.sessionId);
  assert.equal(calls.some(value=>value.startsWith("inspect-resolution:")),false);
  store.readConflictDecisionWait=()=>null;
  await service.reconcileConflictResolutionSession(notices[0].sessionId);
  await waitForJob(service,plan.id,"completed");
  assert.equal(notices[1].id,notices[0].id);
  assert.equal(notices[1].resolved,true);
});

test("a completed Session with a queued conflict instruction remains running until delivery settles", async () => {
  const { service } = memoryFixture({ conflictOnce: true, conflictSessionHasQueuedWork: true });
  const plan = await service.preflight("repository:1");
  await service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint });
  const paused = await waitForJob(service, plan.id, "paused");
  const delegated = await service.resolveConflictWithAgent(paused.id);

  const [unchanged] = await service.reconcileConflictResolutionSession(delegated.conflictResolution.sessionId);
  assert.equal(unchanged.status, "paused");
  assert.equal(unchanged.phase, "conflict_resolution_running");
  assert.equal(unchanged.conflictResolution.status, "running");
  assert.equal(unchanged.audit.some((entry) => entry.event === "conflict_agent_completed"), false);
});

test("a failed conflict Session preserves the Provider failure and retryability", async () => {
  const providerFailure = {
    code: "UPSTREAM_PROVIDER_UNAVAILABLE",
    message: "All inference gateway upstream providers failed. Check gateway and upstream account status.",
    retryable: true
  };
  const { service } = memoryFixture({
    conflictOnce: true,
    conflictSessionStatus: "failed",
    conflictSessionFailure: providerFailure
  });
  const plan = await service.preflight("repository:1");
  await service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint });
  const paused = await waitForJob(service, plan.id, "paused");
  const delegated = await service.resolveConflictWithAgent(paused.id);

  const [failed] = await service.reconcileConflictResolutionSession(delegated.conflictResolution.sessionId);
  assert.equal(failed.status, "paused");
  assert.equal(failed.phase, "conflict");
  assert.equal(failed.error, providerFailure.message);
  assert.equal(failed.conflictResolution.status, "failed");
  assert.equal(failed.conflictResolution.failureCode, providerFailure.code);
  assert.equal(failed.conflictResolution.retryable, true);
  assert.equal(failed.conflictAutomation.status, "blocked");
  assert.equal(failed.conflictAutomation.failureCode, providerFailure.code);
  assert.equal(failed.conflictAutomation.failureReason, providerFailure.message);
  assert.ok(failed.audit.some((entry) => entry.event === "conflict_agent_stopped"
    && entry.code === providerFailure.code && entry.retryable === true));
});

test("conflict Session title collisions are retried automatically with structured identifiers", async () => {
  const titleConflict = new Error("A session with that title already exists.");
  titleConflict.code = "SESSION_TITLE_CONFLICT";
  const concurrentCreation = new Error("Another session is being created.");
  concurrentCreation.code = "SESSION_CREATION_IN_PROGRESS";
  const { service, calls, removalInputs } = memoryFixture({
    conflictOnce: true,
    launchConflictErrors: [titleConflict, concurrentCreation]
  });
  const plan = await service.preflight("repository:1");
  await service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint });
  await waitForJob(service, plan.id, "paused");

  const delegated = await service.resolveConflictWithAgent(plan.id);

  assert.equal(delegated.conflictResolution.sessionName, "Resolve conflicts");
  assert.equal(delegated.conflictResolution.retryCount, 2);
  assert.equal(calls.filter((call) => call === "launch-agent:wt:feature").length, 3);
  assert.equal(removalInputs.length, 0);
  assert.ok(delegated.audit.some((entry) => entry.event === "conflict_fallback_retry"
    && entry.failureStage === "session_creation"
    && entry.code === "SESSION_TITLE_CONFLICT"
    && entry.branchName === "integration/job-1"
    && entry.worktreePath === "/repo-integration"));
  assert.ok(delegated.audit.some((entry) => entry.event === "conflict_fallback_retry"
    && entry.failureStage === "session_creation"
    && entry.code === "SESSION_CREATION_IN_PROGRESS"
    && entry.retryCount === 2));
  assert.ok(delegated.audit.some((entry) => entry.event === "conflict_agent_started"
    && entry.sessionName === "Resolve conflicts"
    && entry.retryCount === 2));
});

test("concurrent duplicate triggers share the same in-flight conflict launch instead of returning a race error", async () => {
  const { service, calls } = memoryFixture({ conflictOnce: true, conflictSessionStatus: "running" });
  const plan = await service.preflight("repository:1");
  await service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint });
  await waitForJob(service, plan.id, "paused");

  const [left, right] = await Promise.all([
    service.resolveConflictWithAgent(plan.id),
    service.resolveConflictWithAgent(plan.id)
  ]);

  assert.equal(left.conflictResolution.sessionId, right.conflictResolution.sessionId);
  assert.equal(left.conflictResolution.workspace.worktreeId, right.conflictResolution.workspace.worktreeId);
  assert.equal(calls.filter((call) => call === "launch-agent:wt:feature").length, 1);
});

test("conflict fallback retries are bounded and preserve every existing Worktree on failure", async () => {
  const failures = Array.from({ length: 3 }, () => {
    const error = new Error("main is temporarily dirty");
    error.code = "MAIN_DIRTY";
    return error;
  });
  const { service, removalInputs } = memoryFixture({
    conflictOnce: true,
    prepareConflictErrors: failures
  });
  const diagnostics = [];
  service.allocateConflictSessionWorkspace = async () => ({
    worktreeId: "wt:integration", path: "/repo-integration", branchName: "integration/job-1"
  });
  service.notifyConflictPreparationFailure = (job, item, error) => {
    diagnostics.push([job.conflictAutomation.sessionId, item.worktreeId, error.code]);
  };
  const plan = await service.preflight("repository:1");
  await service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint });
  await waitForJob(service, plan.id, "paused");

  await assert.rejects(
    () => service.resolveConflictWithAgent(plan.id),
    (error) => error.code === "CONFLICT_FALLBACK_RETRY_EXHAUSTED"
      && error.failureStage === "workspace_creation"
      && error.retryCount === 3
      && /Root cause: main is temporarily dirty/.test(error.message)
      && /Preserved all branches, Worktrees, commits/.test(error.message)
  );
  const failed = (await service.get(plan.id));
  assert.equal(failed.conflictAutomation.sessionId, "session:conflict");
  assert.equal(failed.conflictAutomation.status, "blocked");
  assert.deepEqual(diagnostics, [["session:conflict", "wt:feature", "CONFLICT_FALLBACK_RETRY_EXHAUSTED"]]);
  assert.equal(failed.status, "paused");
  assert.equal(removalInputs.length, 0);
  assert.equal(failed.audit.filter((entry) => entry.event === "conflict_fallback_retry").length, 2);
  const resumed = await service.resolveConflictWithAgent(plan.id);
  assert.equal(resumed.conflictResolution.sessionId, failed.conflictAutomation.sessionId);
  assert.equal(resumed.conflictResolution.workspace.worktreeId, failed.conflictAutomation.workspaceId);

});

test("a recoverable commit failure re-detects state and retries without manual intervention", async () => {
  const commitFailure = new Error("transient commit hook failure");
  commitFailure.code = "WORKTREE_COMMIT_FAILED";
  const { service, calls } = memoryFixture({ commitErrors: [commitFailure] });
  const plan = await service.preflight("repository:1");
  await service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint });
  const completed = await waitForJob(service, plan.id, "completed");

  assert.equal(calls.filter((call) => call === "commit:/repo-feature").length, 2);
  assert.ok(completed.audit.some((entry) => entry.event === "worktree_state_refreshed"));
  assert.ok(completed.audit.some((entry) => entry.event === "integration_stage_retry"
    && entry.failureStage === "worktree_commit"
    && entry.retryCount === 1));
});

test("unsafe staged-tree rejection preserves structured paths for recovery", async () => {
  const rejection = Object.assign(new Error("Integration staged-tree validation rejected 1 unsafe path(s)."), {
    code: "INTEGRATION_STAGED_TREE_REJECTED",
    violations: [{
      code: "SYMLINK_ESCAPES_REPOSITORY",
      path: ".venv",
      mode: "120000",
      target: "/repo/.venv"
    }]
  });
  const { service } = memoryFixture({ commitErrors: [rejection] });
  const plan = await service.preflight("repository:1");
  await service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint });
  const paused = await waitForJob(service, plan.id, "paused");

  assert.deepEqual(paused.stagedTreeBlocker, {
    worktreeId: "wt:feature",
    branchName: "feature/one",
    violations: [{
      code: "SYMLINK_ESCAPES_REPOSITORY",
      path: ".venv",
      mode: "120000",
      target: "/repo/.venv"
    }]
  });
  assert.equal(paused.recovery.kind, "review_staged_tree");
  assert.deepEqual(paused.availableActions, ["retry", "cancel"]);
});

test("a dirty integration postcondition pauses once with exact target paths", async () => {
  const rejection = Object.assign(new Error("target remained dirty"), {
    code: "INTEGRATION_POSTCONDITION_DIRTY",
    recoverable: false,
    changedFiles: [".gitignore"],
    statusSummary: "M  .gitignore"
  });
  const { service, calls } = memoryFixture({ featureDirty: false, mergeErrors: [rejection] });
  const plan = await service.preflight("repository:1");
  await service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint });
  const paused = await waitForJob(service, plan.id, "paused");

  assert.deepEqual(paused.integrationPostconditionBlocker.changedFiles, [".gitignore"]);
  assert.equal(paused.integrationPostconditionBlocker.statusSummary, "M  .gitignore");
  assert.equal(calls.filter((call) => call.startsWith("merge:")).length, 1);
  assert.deepEqual(paused.availableActions, ["retry", "cancel"]);
});

test("Markdown policy rejection pauses once for a user decision and resumes after ignore", async () => {
  const policy = Object.assign(new Error("Markdown approval required"), {
    code: "GIT_ARTIFACT_POLICY_REJECTED",
    recoverable: false,
    violations: [{ code: "GIT_MARKDOWN_PROMOTION_REQUIRED", path: "docs/new-report.md" }]
  });
  const { service, calls } = memoryFixture({ commitErrors: [policy] });
  const plan = await service.preflight("repository:1");
  await service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint });
  const paused = await waitForJob(service, plan.id, "paused");

  assert.equal(paused.phase, "awaiting_commit_policy_resolution");
  assert.equal(paused.commitPolicyBlocker.files[0].path, "docs/new-report.md");
  assert.equal(calls.filter((call) => call === "commit:/repo-feature").length, 1);
  assert.equal(paused.audit.filter((entry) => entry.event === "integration_stage_retry").length, 0);
  (await assert.rejects(async () => (await service.retry(plan.id)), { code: "COMMIT_POLICY_DECISION_REQUIRED" }));

  await service.resolveCommitPolicy(plan.id, {
    blockerId: paused.commitPolicyBlocker.id,
    version: paused.commitPolicyBlocker.version,
    decisions: [{ path: "docs/new-report.md", action: "ignore" }]
  });
  const completed = await waitForJob(service, plan.id, "completed");
  assert.ok(calls.includes("ignore:docs/new-report.md"));
  assert.equal(calls.filter((call) => call === "commit:/repo-feature").length, 2);
  assert.equal(completed.commitPolicyBlocker, undefined);
});

test("graph commit resumes after exact Markdown tracking approval without invalidating its own state changes", async () => {
  const policy = Object.assign(new Error("Markdown approval required"), { code: "GIT_ARTIFACT_POLICY_REJECTED", recoverable: false,
    violations: [{ code: "GIT_MARKDOWN_PROMOTION_REQUIRED", path: "docs/graph.md" }] });
  const { service, calls } = memoryFixture({ commitErrors: [policy], mutateWorktreeOnTracking: true });
  service.hierarchy.decorateInspection = async inspection => inspection;
  const options = { operationType: "integrate", sourceWorktreeIds: ["wt:feature"], targetWorktreeId: "wt:main" };
  const candidate = await service.createCandidate("repository:1", options);
  const job = await service.startCandidate("repository:1", { ...options, candidateId: candidate.id,
    candidateFingerprint: candidate.planFingerprint, idempotencyKey: "graph:markdown" });
  const paused = await waitForJob(service, job.id, "paused");
  assert.equal(paused.phase, "awaiting_commit_policy_resolution");
  await service.resolveCommitPolicy(job.id, { blockerId: paused.commitPolicyBlocker.id, version: paused.commitPolicyBlocker.version,
    decisions: [{ path: "docs/graph.md", action: "track" }] });
  const completed = await waitForJob(service, job.id, "completed");
  assert.equal(completed.graphExecution.steps[0].status, "completed");
  assert.ok(calls.includes("track:docs/graph.md"));
  assert.equal(completed.audit.some(entry => entry.code === "PLAN_STALE"), false);
});

test("a pending batch source with a document decision pauses before Session delivery and resumes the same job", async () => {
  const policy = Object.assign(new Error("Approval required"), {
    code: "GIT_ARTIFACT_POLICY_REJECTED", policySourceId: "wt:feature-two",
    violations: [{ code: "GIT_MARKDOWN_PROMOTION_REQUIRED", path: "pending.md" }]
  });
  const { service, calls } = memoryFixture({ featureDirty:false, conflictAttempts:[2,0], launchConflictErrors:[policy] });
  service.hierarchy.decorateInspection = async inspection => inspection;
  const options = { operationType:"integrate", sourceWorktreeIds:["wt:feature","wt:feature-two"], targetWorktreeId:"wt:main" };
  const candidate = await service.createCandidate("repository:1",options);
  const job = await service.startCandidate("repository:1",{...options, candidateId:candidate.id,
    candidateFingerprint:candidate.planFingerprint, idempotencyKey:"graph:pending-policy"});
  const paused = await waitForJobWhere(service, job.id, value => value.phase === "awaiting_commit_policy_resolution");
  assert.equal(paused.status, "paused");
  assert.equal(paused.commitPolicyBlocker.worktreeId, "wt:feature-two");
  assert.equal(paused.commitPolicyBlocker.decisionPath, "/repo-feature-two");
  service.inspectConflictResolution = async input => ({resolvedHead:"integration:"+input.sourceHead, mainHead:input.expectedMainHead,
    missingHeads:[], published:false});
  await service.resolveCommitPolicy(job.id, {blockerId:paused.commitPolicyBlocker.id, version:paused.commitPolicyBlocker.version,
    decisions:[{path:"pending.md",action:"track"}]});
  const completed = await waitForJob(service, job.id, "completed");
  assert.equal(completed.status, "completed");
  assert.ok(calls.includes("track:pending.md"));
});

test("an unresolved Markdown owner blocks a mixed batch before deleting or ignoring any file", async () => {
  const paths = ["a.md", "b.md", "c.md"];
  const policy = Object.assign(new Error("Approval required"), {
    code: "GIT_ARTIFACT_POLICY_REJECTED",
    violations: paths.map(path => ({ code: "GIT_MARKDOWN_PROMOTION_REQUIRED", path }))
  });
  const { service, calls, store } = memoryFixture({ commitErrors: [policy] });
  const job = await service.preflight("repository:1");
  await service.confirm(job.id, { confirmed: true, planFingerprint: job.planFingerprint });
  const { commitPolicyBlocker: blocker } = await waitForJob(service, job.id, "paused");
  const before = [...calls];
  store.readCommitPolicyArtifactBinding = (id, worktreeId) => {
    assert.equal(id, job.id);
    assert.equal(worktreeId, blocker.worktreeId);
    throw Object.assign(new Error(), { code: "COMMIT_POLICY_ARTIFACT_OWNER_AMBIGUOUS" });
  };
  for (const action of ["artifact", "track"]) {
    await assert.rejects(service.resolveCommitPolicy(job.id, {
      blockerId: blocker.id, version: blocker.version,
      decisions: [{ path: "a.md", action: "delete" }, { path: "b.md", action: "ignore" }, { path: "c.md", action }]
    }), { code: "COMMIT_POLICY_ARTIFACT_OWNER_AMBIGUOUS" });
  }
  assert.deepEqual(calls, before);
  assert.deepEqual((await service.get(job.id)).commitPolicyBlocker, blocker);
});

test("Markdown policy decisions apply a different supported action to every file", async () => {
  const paths = ["docs/keep.md", "docs/remove.md", "docs/archive.md", "docs/track.md"];
  const policy = Object.assign(new Error("Markdown approval required"), {
    code: "GIT_ARTIFACT_POLICY_REJECTED",
    recoverable: false,
    violations: paths.map((path) => ({ code: "GIT_MARKDOWN_PROMOTION_REQUIRED", path }))
  });
  const { service, calls, store } = memoryFixture({
    commitErrors: [policy],
    mutateWorktreeOnTracking: true
  });
  const plan = await service.preflight("repository:1");
  await service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint });
  const paused = await waitForJob(service, plan.id, "paused");

  assert.deepEqual(paused.availableActions, ["resolve_commit_policy", "cancel"]);
  assert.equal(paused.recovery.kind, "resolve_commit_policy");
  assert.deepEqual(paused.commitPolicyBlocker.files[0].supportedActions, [
    "ignore", "delete", "artifact", "track"
  ]);
  const stored = store.getWorktreeIntegrationJob(plan.id);
  store.updateWorktreeIntegrationJob(plan.id, {
    details: {
      ...stored.details,
      commitPolicyBlocker: {
        ...stored.details.commitPolicyBlocker,
        files: stored.details.commitPolicyBlocker.files.map((file) => ({
          ...file,
          supportedActions: ["ignore"]
        }))
      }
    }
  });
  await service.resolveCommitPolicy(plan.id, {
    blockerId: paused.commitPolicyBlocker.id,
    version: paused.commitPolicyBlocker.version,
    decisions: [
      { path: paths[0], action: "ignore" },
      { path: paths[1], action: "delete" },
      { path: paths[2], action: "artifact" },
      { path: paths[3], action: "track" }
    ]
  });
  const completed = await waitForJob(service, plan.id, "completed");

  assert.ok(calls.includes(`ignore:${paths[0]}`));
  assert.ok(calls.includes(`delete:${paths[1]}`));
  assert.ok(calls.includes(`artifact:${paths[2]}`));
  assert.ok(calls.includes(`track:${paths[3]}`));
  assert.equal(completed.audit.filter((entry) => entry.event === "commit_policy_file_resolved").length, 4);
  assert.equal(completed.audit.filter((entry) => entry.event === "execution_validation_completed").length, 1);
});

test("Markdown tracking approval during a main merge resumes the merge without invalidating its own staged state", async () => {
  const policy = Object.assign(new Error("Artifact Markdown commit policy rejected the staged tree."), {
    code: "GIT_ARTIFACT_POLICY_REJECTED",
    recoverable: false,
    violations: [{ code: "GIT_MARKDOWN_PROMOTION_REQUIRED", path: "docs/merge-report.md" }]
  });
  const { service, calls, worktrees } = memoryFixture({
    mergeErrors: [policy],
    mutateWorktreeOnTracking: true
  });
  const plan = await service.preflight("repository:1");
  await service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint });
  const paused = await waitForJob(service, plan.id, "paused");

  assert.equal(paused.phase, "awaiting_commit_policy_resolution");
  assert.equal(paused.commitPolicyBlocker.resumeStage, "merge_source");
  assert.equal(paused.commitPolicyBlocker.decisionPath, "/repo-feature");
  assert.equal(paused.plan.items.find((item) => item.worktreeId === "wt:feature").commitStatus, "completed");
  assert.equal(paused.plan.items.find((item) => item.worktreeId === "wt:feature").mergeStatus, "blocked");

  await service.resolveCommitPolicy(plan.id, {
    blockerId: paused.commitPolicyBlocker.id,
    version: paused.commitPolicyBlocker.version,
    decisions: [{ path: "docs/merge-report.md", action: "track" }]
  });
  const completed = await waitForJob(service, plan.id, "completed");

  assert.equal(calls.filter((call) => call === "commit:/repo-feature").length, 2);
  assert.equal(calls.filter((call) => call.startsWith("merge:")).length, 2);
  assert.ok(calls.includes("track:docs/merge-report.md"));
  assert.equal(worktrees[0].dirty, false);
  assert.equal(worktrees[0].operationState, null);
  assert.equal(completed.audit.filter((entry) => entry.event === "execution_validation_completed").length, 1);
});

test("a persisted legacy Markdown failure is upgraded into an actionable blocker", async () => {
  const { service, store, calls } = memoryFixture();
  const plan = await service.preflight("repository:1");
  const stored = store.getWorktreeIntegrationJob(plan.id);
  store.updateWorktreeIntegrationJob(plan.id, {
    status: "paused",
    phase: "failed",
    error: [
      "Conflict handling failed during worktree_commit after 3 attempt(s).",
      "GIT_ARTIFACT_POLICY_REJECTED: Artifact Markdown commit policy rejected the staged tree.",
      "GIT_MARKDOWN_PROMOTION_REQUIRED: \"backtest_viewer/README.md\"."
    ].join(" "),
    details: { ...stored.details, currentWorktreeId: "wt:feature" }
  });

  const upgraded = await service.prepareCommitPolicyResolution(plan.id);

  assert.equal(upgraded.status, "paused");
  assert.equal(upgraded.phase, "awaiting_commit_policy_resolution");
  assert.equal(upgraded.commitPolicyBlocker.files[0].path, "backtest_viewer/README.md");
  assert.equal(calls.filter((call) => call.startsWith("commit:")).length, 0);

  await service.resolveCommitPolicy(plan.id, {
    blockerId: upgraded.commitPolicyBlocker.id,
    version: upgraded.commitPolicyBlocker.version,
    decisions: [{ path: "backtest_viewer/README.md", action: "ignore" }]
  });
  const completed = await waitForJob(service, plan.id, "completed");
  assert.ok(calls.includes("ignore:backtest_viewer/README.md"));
  assert.equal(completed.commitPolicyBlocker, undefined);
});

test("a legacy uncommitted Ignore residue requires explicit per-file recovery and resumes", async () => {
  const { service, store, calls, worktrees } = memoryFixture({ featureDirty: false });
  const plan = await service.preflight("repository:1");
  const stored = store.getWorktreeIntegrationJob(plan.id);
  const items = stored.details.plan.items.map((item) => item.worktreeId === "wt:feature" ? {
    ...item,
    commitStatus: "not_needed",
    commitHead: "feature:1",
    mergeStatus: "completed",
    mergeMainHead: "main:1"
  } : item);
  worktrees[0].dirty = true;
  worktrees[0].statusSummary = " M .gitignore";
  worktrees[0].changedFiles = [".gitignore"];
  store.updateWorktreeIntegrationJob(plan.id, {
    status: "paused",
    phase: "failed",
    error: "main gained uncommitted changes while integrating.",
    details: {
      ...stored.details,
      executionValidationCompleted: true,
      currentWorktreeId: "wt:feature",
      plan: { ...stored.details.plan, items },
      audit: [
        ...(stored.details.audit ?? []),
        {
          at: "2026-01-01T00:00:00.000Z",
          event: "commit_policy_decisions_applied",
          worktreeId: "wt:feature",
          resumeStage: "merge_source",
          decisions: [{ path: "docs/ignored.md", action: "ignore" }]
        },
        { at: "2026-01-01T00:00:01.000Z", event: "execution_paused", code: "MAIN_DIRTY" }
      ]
    }
  });

  const paused = (await service.get(plan.id));
  assert.deepEqual(paused.commitPolicyResidue.paths, ["docs/ignored.md"]);
  assert.deepEqual(paused.availableActions, ["resolve_commit_policy_residue", "cancel"]);
  await assert.rejects(
    service.resolveCommitPolicyResidue(plan.id, { decisions: [] }),
    { code: "COMMIT_POLICY_RESIDUE_DECISION_INCOMPLETE" }
  );

  const queued = await service.resolveCommitPolicyResidue(plan.id, {
    decisions: [{ path: "docs/ignored.md", action: "keep_ignore" }]
  });
  assert.equal(queued.status, "queued");
  assert.ok(calls.includes("residue:keep_ignore:docs/ignored.md"));
  assert.ok(calls.includes("commit:/repo"));
  const completed = await waitForJob(service, plan.id, "completed");
  assert.equal(completed.commitPolicyResidue, null);
  assert.equal(completed.audit.filter((entry) => entry.event === "commit_policy_residue_resolved").length, 1);
});

test("recoverable commit retry revalidates the protected-path digest", async () => {
  const commitFailure = Object.assign(new Error("transient commit hook failure"), {
    code: "WORKTREE_COMMIT_FAILED"
  });
  let protectionInspections = 0;
  const { service, calls } = memoryFixture({
    commitErrors: [commitFailure],
    inspectCommitProtection: async (path) => {
      protectionInspections += 1;
      const protectedEntries = protectionInspections >= 3
        ? [".corptie/private.json", ".agents/new-private"]
        : [".corptie/private.json"];
      return {
        repositoryRoot: path,
        protectedPaths: protectedEntries,
        localSymlinkPaths: [],
        suggestedIgnorePatterns: protectedEntries.map((entry) => `/${entry}`),
        warningEnabled: true,
        requiresDecision: true
      };
    }
  });
  const plan = await service.preflight("repository:1");
  await service.confirm(plan.id, {
    confirmed: true,
    planFingerprint: plan.planFingerprint,
    commitProtectionDecisions: [{
      worktreeId: "wt:feature", decision: "ignore", neverRemind: false
    }]
  });
  const paused = await waitForJob(service, plan.id, "paused");

  assert.ok(paused.audit.some((entry) =>
    entry.event === "execution_paused" && entry.code === "PLAN_STALE"));
  assert.equal(calls.filter((call) => call === "commit:/repo-feature").length, 0);
  assert.equal(protectionInspections, 4);
});

test("an unrelated Agent completion signal does not change a paused conflict task", async () => {
  const { service } = memoryFixture({ conflictOnce: true, conflictSessionStatus: "running" });
  const plan = await service.preflight("repository:1");
  await service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint });
  await waitForJob(service, plan.id, "paused");
  await service.resolveConflictWithAgent(plan.id);

  service.store.listConflictResolutionJobIds = () => assert.fail("ordinary turns must not scan merge jobs");
  const original = service.store.getWorktreeIntegrationJob;
  service.store.getWorktreeIntegrationJob = () => assert.fail("ordinary turns must not read merge jobs");
  assert.deepEqual(await service.reconcileConflictResolutionSession("session:unrelated"), []);
  service.store.getWorktreeIntegrationJob = original;
  assert.equal((await service.get(plan.id)).phase, "conflict_resolution_running");
});

test("retry is rejected while the conflict Agent is still running", async () => {
  const { service, calls } = memoryFixture({ conflictOnce: true, conflictSessionStatus: "running" });
  const plan = await service.preflight("repository:1");
  await service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint });
  await waitForJob(service, plan.id, "paused");
  await service.resolveConflictWithAgent(plan.id);

  (await assert.rejects(async () => (await service.retry(plan.id)), { code: "CONFLICT_AGENT_RUNNING" }));
  assert.ok((await service.get(plan.id)).availableActions.includes("cancel"));
  assert.equal(calls.filter((call) => call.startsWith("merge:")).length, 1);
});

test("a missing conflict Session exposes recovery instead of remaining running forever", async () => {
  const { service, store } = memoryFixture({ conflictOnce: true, conflictSessionStatus: "running" });
  const plan = await service.preflight("repository:1");
  await service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint });
  await waitForJob(service, plan.id, "paused");
  await service.resolveConflictWithAgent(plan.id);
  store.getSession = () => null;
  const recovered = (await service.get(plan.id));
  assert.equal(recovered.conflictResolution.status, "failed");
  assert.equal(recovered.conflictResolution.failureCode, "CONFLICT_SESSION_MISSING");
  assert.ok(recovered.availableActions.includes("resolve_conflict_with_agent"));
  assert.ok(recovered.availableActions.includes("cancel"));
});

async function pausedConflictFixture() {
  const fixture = memoryFixture({ featureDirty: false });
  const { service, store, worktrees: [target] } = fixture;
  const { id } = await service.preflight("repository:1");
  const { details } = store.getWorktreeIntegrationJob(id);
  store.updateWorktreeIntegrationJob(id, { status: "paused", phase: "conflict", details: {
    ...details, currentWorktreeId: "wt:feature", plan: { ...details.plan,
      items: details.plan.items.map(item => item.isMain ? item : {
        ...item, mergeStatus: "conflict", conflictTargetHead: target.headOid, conflictFiles: ["shared.txt"]
      }) }
  } });
  return { ...fixture, id, target };
}

test("dispatch inspection waits for the target merge abort to finish before recording a baseline", async () => {
  const { service, store, id, target } = await pausedConflictFixture();
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  const abort = withWorktreeOperationLock(target.path, async () => {
    target.statusSummary = "M  staged.txt\nUU shared.txt";
    started.resolve();
    await finish.promise;
    target.statusSummary = "";
  });
  await started.promise;
  const inspection = service.reconcileDispatchSafety(id);
  await new Promise(resolve => setImmediate(resolve));
  finish.resolve();
  await Promise.all([abort, inspection]);
  const { dispatchSafety } = store.getWorktreeIntegrationJob(id).details;
  assert.equal(dispatchSafety.safeWorktrees.find(tree => tree.worktreeId === target.worktreeId)?.statusSummary, "");
});

test("unmerged porcelain entries prevent release and external completion even if the merge marker is gone", async () => {
  const { service, store, id, target } = await pausedConflictFixture();
  let probes = 0;
  service.missingMergeHeads = async (_, heads) => { probes++; return heads; };
  for (const code of ["DD", "AU", "UD", "UA", "DU", "AA", "UU"]) {
    target.statusSummary = "M  staged.txt\n" + code + " shared.txt\n?? local.txt";
    await service.reconcileDispatchSafety(id);
    const { dispatchSafety } = store.getWorktreeIntegrationJob(id).details;
    assert.deepEqual(dispatchSafety.blockedWorktreeIds, [target.worktreeId]);
    assert.deepEqual(dispatchSafety.safeWorktrees.map(tree => tree.worktreeId), ["wt:feature"]);
  }
  assert.equal(probes, 0);
  target.statusSummary = "";
  await service.reconcileDispatchSafety(id);
  assert.equal(probes, 1);
  const { dispatchSafety } = store.getWorktreeIntegrationJob(id).details;
  assert.equal(dispatchSafety.safeWorktrees.find(tree => tree.worktreeId === target.worktreeId).statusSummary, "");
});

for (const change of ["none", "commit", "edit", "other branch", "unrelated operation"]) {
  test(`a saved pre-abort index allows target advances and preserves branch and operation guards (change: ${change})`, async () => {
    const { service, store, calls, id, target } = await pausedConflictFixture();
    const delegated = await service.resolveConflictWithAgent(id);
    await service.reconcileDispatchSafety(id);
    const { details } = store.getWorktreeIntegrationJob(id);
    details.dispatchSafety.safeWorktrees.find(tree => tree.worktreeId === target.worktreeId).statusSummary =
      "M  staged.txt\nUU shared.txt";
    store.updateWorktreeIntegrationJob(id, { details });
    if (change === "commit") target.headOid = "main:other";
    if (change === "edit") Object.assign(target, { dirty: true, statusSummary: " M local.txt" });
    if (change === "other branch") target.branchName = "other";
    if (change === "unrelated operation") target.operationState = "rebase";
    await service.reconcileConflictResolutionSession(delegated.conflictResolution.sessionId);
    const result = await waitForJobWhere(service, id, job => ["completed", "paused"].includes(job.status));
    if (["none", "commit", "edit"].includes(change)) {
      assert.equal(result.status, "completed", result.error);
      assert.deepEqual(calls.filter(call => call.startsWith("merge:")), ["merge:integration:feature:1"]);
    } else {
      assert.equal(result.failureDiagnostic.code, "INTEGRATION_BASELINE_CHANGED");
      assert.equal(result.failureDiagnostic.actualHead, target.headOid);
      assert.ok(!calls.some(call => call.startsWith("merge:")));
    }
  });
}

test("dispatch safety uses live Git conflicts after an external resolution", async () => {
  const { service, store, worktrees } = memoryFixture({ featureDirty: false });
  const plan = await service.preflight("repository:1");
  const raw = store.getWorktreeIntegrationJob(plan.id);
  store.updateWorktreeIntegrationJob(plan.id, { status: "paused", details: {
    ...raw.details, plan: { ...raw.details.plan, items: raw.details.plan.items.map(item =>
      item.isMain ? item : { ...item, mergeStatus: "conflict" }) }
  } });
  worktrees[0].operationState = "merge";
  worktrees[0].conflictFiles = ["shared.txt"];
  await service.reconcileDispatchSafety(plan.id);
  assert.ok((await service.get(plan.id)).dispatchSafety.blockedWorktreeIds.includes("wt:main"));
  worktrees[0].operationState = null;
  worktrees[0].conflictFiles = [];
  worktrees[0].headOid = "externally-resolved";
  await service.reconcileDispatchSafety(plan.id);
  assert.ok(!(await service.get(plan.id)).dispatchSafety.blockedWorktreeIds.includes("wt:main"));
  assert.ok((await service.get(plan.id)).dispatchSafety.safeWorktrees.some(tree => tree.worktreeId === "wt:main"));
});

test("a paused conflict settles on source containment independent of the recorded target", async () => {
  const { service, store, id, target, calls } = await pausedConflictFixture();
  let integrated = false;
  service.missingMergeHeads = async (target, heads) => {
    assert.equal(target.path,"/repo");
    assert.deepEqual(heads,["feature:1"]);
    return integrated ? [] : heads;
  };
  target.headOid = "resolved";
  await service.reconcileDispatchSafety(id);
  assert.equal(store.getWorktreeIntegrationJob(id).phase,"conflict");
  integrated = true;
  await service.get(id);
  const resolved = store.getWorktreeIntegrationJob(id);
  assert.equal(resolved.details.plan.items.find(item => !item.isMain).mergeMainHead,"resolved");
  assert.equal(resolved.details.plan.items.find(item => !item.isMain).mergeStatus,"already_integrated");
  await waitForJob(service,id,"completed");
  assert.ok(!calls.some(call => call.startsWith("merge:")));
});

test("an older recovered merge cannot override the current conflict's newer target baseline", async () => {
  const { service, store, id, calls } = await pausedConflictFixture();
  const { details } = store.getWorktreeIntegrationJob(id);
  details.plan.items.splice(1, 0,
    { worktreeId: "wt:earlier", commitStatus: "not_needed", mergeStatus: "recovered", mergeMainHead: "main:earlier" },
    { worktreeId: "wt:later", commitStatus: "not_needed", mergeStatus: "completed", mergeMainHead: "main:1" });
  store.updateWorktreeIntegrationJob(id, { details });
  const delegated = await service.resolveConflictWithAgent(id);
  await service.reconcileDispatchSafety(id);
  await service.reconcileConflictResolutionSession(delegated.conflictResolution.sessionId);
  const result = await waitForJobWhere(service, id, job => ["paused", "completed"].includes(job.status));
  assert.equal(result.status, "completed", result.error);
  assert.deepEqual(calls.filter(call => call.startsWith("merge:")), ["merge:integration:feature:1"]);
});

test("one Agent trigger resolves successive conflicting Worktrees across the complete plan", async () => {
  const { service, calls } = memoryFixture({ conflictAttempts: [1, 1], mainDirty: false, featureDirty: false });
  const cleanups = [];
  service.reclaimConflictWorkerSession = async job => {
    cleanups.push(job.id);
    assert.equal(job.status,"completed");
    assert.equal(job.details.plan.items.filter(item => item.resolutionHead && item.mergeMainHead).length,2);
    return {operationId:"deletion:conflict"};
  };
  const plan = await service.preflight("repository:1");
  await service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint });

  const firstConflict = await waitForJobWhere(service, plan.id, (job) =>
    job.status === "paused" && job.currentWorktreeId === "wt:feature");
  assert.equal(firstConflict.conflictResolution, undefined);
  const firstReady = await service.resolveConflictWithAgent(plan.id);
  assert.equal(firstReady.conflictResolution.worktreeId, "wt:feature");
  assert.deepEqual(firstReady.conflictAutomation.scopeWorktreeIds, ["wt:feature", "wt:feature-two"]);
  assert.equal((await service.get(plan.id)).phase, "conflict_resolution_resume_queued");
  const completed = await waitForJob(service, plan.id, "completed");
  assert.deepEqual(cleanups,[plan.id]);
  assert.equal(completed.conflictResolution, undefined);
  assert.equal(completed.conflictAutomation.status, "completed");
  assert.deepEqual(completed.conflictAutomation.completedWorktreeIds, ["wt:feature", "wt:feature-two"]);
  assert.equal(calls.filter((call) => call.startsWith("launch-agent:")).length, 2);
  assert.equal(calls.filter((call) => call === "create-plan-task").length, 1);
  assert.deepEqual(calls.filter((call) => call.startsWith("continue-session:")), ["continue-session:session:conflict"]);
  assert.equal(completed.conflictAutomation.workerSessionId, "session:worker-conflict:1");
  assert.equal(completed.conflictAutomation.sessionId, "session:conflict");
  assert.equal(completed.plan.items.find((item) => item.worktreeId === "wt:feature-two").mergeStatus, "recovered");
  assert.equal(completed.audit.filter((entry) => entry.event === "conflict_resolution_verified").length, 2);
  assert.equal(completed.audit.filter((entry) =>
    entry.event === "conflict_agent_completed" && entry.automaticResume === true).length, 2);
  assert.equal(completed.audit.filter((entry) => entry.event === "retry_requested").length, 0);
  assert.equal(calls.includes("merge:integration:feature:1"), true);
  assert.equal(calls.includes("merge:integration:feature:2"), true);
});

test("a later automatic conflict blocker is explicit and retry skips already merged Worktrees", async () => {
  const unavailable = new Error("No eligible Agent is bound to feature/two.");
  unavailable.code = "CONFLICT_AGENT_UNAVAILABLE";
  unavailable.recoverable = false;
  const { service, calls } = memoryFixture({
    conflictAttempts: [1, 1], mainDirty: false, featureDirty: false,
    launchConflictErrors: [null, unavailable]
  });
  const plan = await service.preflight("repository:1");
  await service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint });
  await waitForJobWhere(service, plan.id, (job) =>
    job.status === "paused" && job.currentWorktreeId === "wt:feature");

  await service.resolveConflictWithAgent(plan.id);
  const blocked = await waitForJobWhere(service, plan.id, (job) =>
    job.conflictAutomation?.status === "blocked");

  assert.equal(blocked.conflictAutomation.blockedWorktreeId, "wt:feature-two");
  assert.deepEqual(blocked.conflictAutomation.conflictFiles, ["shared.txt"]);
  assert.equal(blocked.conflictAutomation.failureCode, "CONFLICT_AGENT_UNAVAILABLE");
  assert.match(blocked.conflictAutomation.failureReason, /feature\/two/);
  assert.deepEqual(blocked.conflictAutomation.completedWorktreeIds, ["wt:feature"]);
  assert.equal(calls.filter((call) => call === "merge:integration:feature:1").length, 1);

  await service.resolveConflictWithAgent(plan.id);
  const completed = await waitForJob(service, plan.id, "completed");
  assert.equal(completed.conflictAutomation.status, "completed");
  assert.equal(calls.filter((call) => call === "merge:integration:feature:1").length, 1);
  assert.equal(calls.filter((call) => call === "launch-agent:wt:feature-two").length, 2);
  assert.equal(calls.filter((call) => call === "create-plan-task").length, 1);
  assert.equal(calls.filter((call) => call === "continue-session:session:conflict").length, 1);
});

test("an invalid Agent result stays paused and is never promoted into main", async () => {
  const invalid = new Error("Commit every resolved repository change, then retry.");
  invalid.code = "RESOLUTION_WORKTREE_DIRTY";
  const { service, calls } = memoryFixture({ conflictOnce: true, resolutionInspectionError: invalid });
  const plan = await service.preflight("repository:1");
  await service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint });
  await waitForJob(service, plan.id, "paused");
  await service.resolveConflictWithAgent(plan.id);
  assert.equal((await service.get(plan.id)).phase, "conflict_resolution_resume_queued");
  const rejected = await waitForJobWhere(service, plan.id, (job) =>
    job.status === "paused" && job.conflictResolution?.status === "failed");

  assert.equal(rejected.phase, "conflict");
  assert.equal(rejected.conflictResolution.failureCode, "RESOLUTION_WORKTREE_DIRTY");
  assert.equal(rejected.conflictAutomation.status, "blocked");
  assert.equal(rejected.availableActions.includes("resolve_conflict_with_agent"), true);
  assert.equal(rejected.audit.some((entry) => entry.code === "RESOLUTION_WORKTREE_DIRTY"), true);
  assert.match(rejected.error, /Commit every resolved repository change/);
  assert.equal(calls.some((call) => call.startsWith("merge:integration:")), false);
});

test("startup resumes the original rejected job after a clean conflict commit without launching another Session", async () => {
  const error = Object.assign(new Error("Uncommitted conflict result"), {code:"RESOLUTION_WORKTREE_DIRTY"});
  const {service, calls} = memoryFixture({conflictOnce:true, resolutionInspectionError:error});
  const plan = await service.preflight("repository:1");
  await service.confirm(plan.id,{confirmed:true,planFingerprint:plan.planFingerprint});
  await waitForJob(service,plan.id,"paused");
  await service.resolveConflictWithAgent(plan.id);
  await waitForJobWhere(service,plan.id,job => job.conflictResolution?.failureCode === error.code);
  service.inspectConflictResolution = async input => ({resolvedHead:`integration:${input.sourceHead}`});
  await service.recover();
  const final = await waitForJobWhere(service,plan.id,job => ["paused","completed","failed"].includes(job.status));
  assert.equal(final.status,"completed",final.error);
  assert.equal(calls.filter(call => call.startsWith("launch-agent:")).length,1);
  assert.equal(calls.filter(call => call.startsWith("merge:integration:")).length,1);
});

test("failed first instruction cannot be mistaken for completion of a newly created Session", async () => {
  const { service, store, calls } = memoryFixture({ conflictOnce: true, conflictSessionStatus: "running" });
  const plan = await service.preflight("repository:1");
  await service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint });
  await waitForJob(service, plan.id, "paused");
  await service.resolveConflictWithAgent(plan.id);
  store.getSession = id => ({ id, status: "complete" });
  store.listAgentTasksForSession = () => [{
    operationId: "initial", status: "failed", targetTurnId: null,
    source: { type: "session-initialization" }, lastError: "Provider Session unavailable"
  }];
  const rejected = (await service.get(plan.id));
  assert.equal(rejected.conflictResolution.status, "failed");
  assert.equal(rejected.conflictResolution.failureCode, "CONFLICT_INSTRUCTION_FAILED");
  assert.equal(rejected.conflictAutomation.status, "blocked");
  assert.match(rejected.error, /Provider Session unavailable/);
  assert.equal(calls.some(call => call.startsWith("merge:integration:")), false);
});

test("a submitted answer can finish its interrupted merge turn without accepting an unrelated follow-up", async () => {
  const { service, store } = memoryFixture({ conflictOnce: true, conflictSessionStatus: "running" });
  const plan = await service.preflight("repository:1");
  await service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint });
  await waitForJob(service, plan.id, "paused");
  await service.resolveConflictWithAgent(plan.id);
  const operations = [{operationId:"original",status:"cancelled",targetTurnId:"question-turn",source:{type:"worktree-integration"}}];
  store.listAgentTasksForSession = (_, options) => options?.statuses ? [] : operations;
  store.getSession = id => ({ id, status:"complete" });
  store.getMessageDelivery = () => ({bindingId:"binding"});
  store.getSessionTurn = (_session,_binding,turn) => ({execution_status:turn === "answer-turn" ? "completed" : "cancelled"});
  operations.push({operationId:"answer",status:"completed",targetTurnId:"answer-turn",
    source:{type:"desktop",userInputItemId:"question",userInputTurnId:"question-turn",deliveryId:"answer"}});
  operations.push({operationId:"other",status:"completed",targetTurnId:"other-turn",source:{type:"desktop",deliveryId:"other"}});
  const resumed = await service.get(plan.id);
  assert.equal(resumed.phase,"conflict_resolution_resume_queued",resumed.error);
  await waitForJob(service, plan.id, "completed");
});

test("idle Session without a successful instruction and Turn does not promote any result", async () => {
  const { service, store, calls } = memoryFixture({ conflictOnce: true, conflictSessionStatus: "running" });
  const plan = await service.preflight("repository:1");
  await service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint });
  await waitForJob(service, plan.id, "paused");
  await service.resolveConflictWithAgent(plan.id);
  store.getSession = id => ({ id, status: "complete" });
  store.getSessionTurn = () => null;
  assert.equal((await service.get(plan.id)).conflictResolution.failureCode, "CONFLICT_EXECUTION_UNCONFIRMED");
  assert.equal(calls.some(call => call.startsWith("merge:integration:")), false);
});

test("presentation normalizes legacy numeric audit and conflict codes without rewriting stored history", () => {
  const stored = {
    id: "worktree_integration:legacy-audit",
    status: "paused",
    phase: "failed",
    details: {
      audit: [{ at: "2026-10-14T08:02:57.000Z", event: "execution_paused", code: 128 }],
      plan: { items: [] },
      conflictAutomation: { status: "blocked", failureCode: 128, failureReason: "index lock" }
    }
  };
  const presented = presentJob(stored);
  assert.equal(presented.conflictAutomation.failureCode, "PROCESS_EXIT_128");
  assert.equal(stored.details.conflictAutomation.failureCode, 128);
  assert.equal(presented.audit[0].code, "PROCESS_EXIT_128");
  assert.doesNotThrow(() => JSON.stringify(presented));
});

test("an externally resolved conflict is detected and the paused job resumes idempotently", async () => {
  const { service, calls } = memoryFixture({ conflictOnce: true, externalConflictResolved: true });
  const plan = await service.preflight("repository:1");
  await service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint });
  const paused = await waitForJob(service, plan.id, "paused");

  const resumed = await service.resolveConflictWithAgent(paused.id);
  assert.equal(resumed.status, "queued");
  assert.equal(resumed.plan.items[1].mergeStatus, "recovered");
  assert.equal(calls.includes("launch-agent:wt:feature"), false);

  const completed = await waitForJob(service, plan.id, "completed");
  assert.equal(completed.plan.items[1].mergeStatus, "recovered");
  assert.ok(completed.audit.some((entry) => entry.event === "external_conflict_resolution_detected"));
});

test("a Worktree lock marker alone does not block authorized Git integration",async()=>{
 const {service}=memoryFixture({blockingRisk:true});const plan=await service.preflight("repository:1");
 assert.equal(plan.plan.blockingRisks.length,0);await service.confirm(plan.id,{});
 assert.equal((await waitForJob(service,plan.id,"completed")).status,"completed");
});

test("active Sessions block integration until their run stops", async () => {
  const { service } = memoryFixture({ activeFeatureSession: true });
  const plan = await service.preflight("repository:1");
  assert.equal(plan.plan.blockingRisks.some((risk) => risk.code === "ACTIVE_SESSION_IN_PROGRESS"), true);
  assert.equal(plan.plan.items[1].associations[0].active, true);
  await assert.rejects(
    () => service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint }),
    { code: "PREFLIGHT_RISKS_UNRESOLVED" }
  );
});

test("protected files require an explicit reviewed decision before any integration commit", async () => {
  const { service, calls } = memoryFixture({ protectedPaths: [".corptie/private.json"] });
  const plan = await service.preflight("repository:1");
  const feature = plan.plan.items.find((item) => item.worktreeId === "wt:feature");
  assert.deepEqual(feature.commitProtection.protectedPaths, [".corptie/private.json"]);
  assert.equal(feature.commitProtection.requiresDecision, true);
  await assert.rejects(
    () => service.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint }),
    { code: "GIT_COMMIT_PROTECTION_REQUIRED" }
  );

  await service.confirm(plan.id, {
    confirmed: true,
    planFingerprint: plan.planFingerprint,
    commitProtectionDecisions: [{
      worktreeId: "wt:feature", decision: "ignore", neverRemind: true
    }]
  });
  await waitForJob(service, plan.id, "completed");
  assert.equal(calls.includes("protect:/repo-feature:ignore:true"), true);
});

test("a dirty branch still has a merge step when its pre-commit HEAD is already in main", async () => {
  const { service } = memoryFixture({ featureAlreadyMerged: true });
  const plan = await service.preflight("repository:1");
  assert.deepEqual(plan.plan.mergeOrder, ["wt:feature"]);
  assert.equal(plan.plan.items[1].mergeStatus, "pending");
});

test("preflight completes when all task Worktrees are already integrated and main is clean", async () => {
  const { service } = memoryFixture({ featureAlreadyMerged: true, featureDirty: false });
  const plan = await service.preflight("repository:1");

  assert.deepEqual(plan.plan.items, []);
  assert.deepEqual(plan.plan.mergeOrder, []);
  assert.equal(plan.status, "completed");
});

test("changing only ordinary target files keeps a reviewed merge candidate valid", async () => {
  const { service, worktrees } = memoryFixture();
  const before = await service.createCandidate("repository:1");
  const main = worktrees.find(tree => tree.isMain);
  Object.assign(main, { dirty: true, changedFiles: ["local.txt"], statusSummary: "?? local.txt" });
  const after = await service.createCandidate("repository:1");
  assert.equal(before.fingerprint, after.fingerprint);
});

test("dirty main uses the Git preservation path without an automatic source commit on main",async()=>{
 const {service,calls}=memoryFixture({mainDirty:true});const plan=await service.preflight("repository:1");
 assert.equal(plan.plan.items[0].commitStatus,"not_needed");assert.equal(plan.plan.blockingRisks.length,0);
 await service.confirm(plan.id,{});await waitForJob(service,plan.id,"completed");
 assert.equal(calls.includes("commit:/repo"),false);
});

test("task conflicts and dirty main are reported together without mutating either workspace", async () => {
  const { service, calls, worktrees } = memoryFixture({ mainDirty: true, featureConflict: true });
  const before = structuredClone(worktrees);
  const plan = await service.preflight("repository:1");
  const codes = new Set(plan.plan.blockingRisks.map((risk) => risk.code));

  assert.equal(codes.has("MAIN_UNCOMMITTED_CHANGES"), false);
  assert.equal(codes.has("UNRESOLVED_CONFLICTS"), true);
  assert.equal(codes.has("GIT_OPERATION_IN_PROGRESS"), true);
  const canceled = await service.cancel(plan.id);
  assert.equal(canceled.status, "canceled");
  assert.deepEqual(calls, []);
  assert.deepEqual(worktrees, before);
});

test("preflight completes immediately when every Worktree is already integrated and clean", async () => {
  const { service } = memoryFixture({
    mainDirty: false,
    featureAlreadyMerged: true,
    featureDirty: false
  });
  const plan = await service.preflight("repository:1");

  assert.equal(plan.status, "completed");
  assert.equal(plan.phase, "completed");
  assert.deepEqual(plan.plan.items, []);
  assert.equal(plan.progress.fraction, 1);
  assert.ok(plan.completedAt);
  assert.equal(plan.audit[0].event, "preflight_no_changes");
});

test("cleanup removes only confirmed merged clean unassociated Worktrees and reports every skip", async () => {
  const { service, calls, worktrees } = memoryFixture({
    mainDirty: false,
    featureAlreadyMerged: true,
    featureDirty: false
  });
  worktrees.push(
    { ...structuredClone(worktrees[1]), worktreeId: "wt:unmerged", path: "/repo-unmerged", branchName: "feature/unmerged", mergedIntoMain: false },
    { ...structuredClone(worktrees[1]), worktreeId: "wt:dirty", path: "/repo-dirty", branchName: "feature/dirty", dirty: true },
    {
      ...structuredClone(worktrees[1]), worktreeId: "wt:owned", path: "/repo-owned", branchName: "feature/owned",
      sessions: [{ logicalSessionId: "logical:owned", sessionId: null, active: true, workerSessionId: "session:worker-owned" }]
    }
  );

  const result = await service.cleanupMergedWorktrees("repository:1", { worktreeIds: ["wt:feature"] });

  assert.deepEqual(result.counts, { removed: 1, skipped: 3, failed: 0 });
  assert.deepEqual(result.removed.map((entry) => entry.worktreeId), ["wt:feature"]);
  assert.deepEqual(new Set(result.skipped.map((entry) => entry.code)), new Set([
    "NOT_MERGED_INTO_MAIN", "UNCOMMITTED_CHANGES", "TASK_ASSOCIATED"
  ]));
  assert.deepEqual(calls, ["remove:wt:feature"]);
});

test("cleanup scan and execution share association rules for unbound, archived, and open Sessions", async () => {
  const { service, calls, worktrees, tasks, removalInputs } = memoryFixture({
    mainDirty: false,
    featureAlreadyMerged: true,
    featureDirty: false
  });
  const template = structuredClone(worktrees[1]);
  tasks.set("logical:completed", { id: "logical:completed",legacy_session_id:"session:archived", title: "Finished migration", status: "completed" });
  tasks.set("session:worker-active", { id: "session:worker-active", title: "Repair routing", status: "in_progress" });
  worktrees.push(
    {
      ...structuredClone(template), worktreeId: "wt:completed", path: "/repo-completed",
      branchName: "feature/completed", sessions: [{
        logicalSessionId: "logical:completed", sessionId: "session:archived", active: false, workerSessionId: "logical:completed"
      }]
    },
    {
      ...structuredClone(template), worktreeId: "wt:active", path: "/repo-active",
      branchName: "feature/active", sessions: [{
        logicalSessionId: "logical:active-task", sessionId: null, active: false,
        workerSessionId: "session:worker-active"
      }]
    }
  );

  const scan = await service.repository("repository:1");
  const scanCandidates = scan.inventory.worktrees.filter((worktree) => !worktree.deletionBlocker);
  assert.deepEqual(scanCandidates.map((worktree) => worktree.worktreeId), ["wt:feature", "wt:completed"]);
  assert.equal(scan.inventory.worktrees.find((worktree) => worktree.worktreeId === "wt:completed").associations.length, 0);
  assert.deepEqual(scan.inventory.worktrees.find((worktree) => worktree.worktreeId === "wt:active").deletionBlocker, {
    code: "TASK_ASSOCIATED",
    reason: "This Worktree is still associated with Session “Repair routing” (session:worker-active). Archive or move it before deleting the Worktree."
  });

  const result = await service.cleanupMergedWorktrees("repository:1", {
    worktreeIds: scanCandidates.map((worktree) => worktree.worktreeId)
  });

  assert.deepEqual(result.counts, { removed: scanCandidates.length, skipped: 1, failed: 0 });
  assert.deepEqual(result.removed.map((entry) => entry.worktreeId), ["wt:completed", "wt:feature"]);
  assert.deepEqual(result.skipped.map((entry) => ({ worktreeId: entry.worktreeId, code: entry.code })), [
    { worktreeId: "wt:active", code: "TASK_ASSOCIATED" }
  ]);
  assert.deepEqual(calls, ["remove:wt:completed", "remove:wt:feature"]);
  assert.deepEqual(removalInputs.find((input) => input.worktreeId === "wt:feature").ignoreLogicalSessionIds, []);
  assert.deepEqual(removalInputs.find((input) => input.worktreeId === "wt:completed").ignoreLogicalSessionIds, [
    "logical:completed"
  ]);
});

test("cleanup reports the latest Task blocker when association state changes after scan", async () => {
  const { service, calls, worktrees, tasks } = memoryFixture({
    mainDirty: false,
    featureAlreadyMerged: true,
    featureDirty: false
  });
  const scan = await service.repository("repository:1");
  assert.equal(scan.inventory.worktrees[1].deletionBlocker, null);

  tasks.set("session:worker-new", { id: "session:worker-new", title: "New follow-up", status: "todo" });
  worktrees[1].sessions = [{
    logicalSessionId: "logical:new", sessionId: null, active: false, workerSessionId: "session:worker-new"
  }];

  const result = await service.cleanupMergedWorktrees("repository:1", { worktreeIds: ["wt:feature"] });

  assert.deepEqual(result.counts, { removed: 0, skipped: 1, failed: 0 });
  assert.deepEqual(result.skipped, [{
    worktreeId: "wt:feature",
    branchName: "feature/one",
    path: "/repo-feature",
    status: "skipped",
    code: "TASK_ASSOCIATED",
    reason: "This Worktree is still associated with Session “New follow-up” (session:worker-new). Archive or move it before deleting the Worktree.",
    removal: null
  }]);
  assert.deepEqual(calls, []);
});

test("individual safe deletion returns a concrete blocker and never calls Git", async () => {
  const { service, calls } = memoryFixture({ featureAlreadyMerged: true, featureDirty: true });

  await assert.rejects(
    () => service.deleteWorktree("repository:1", "wt:feature"),
    (error) => error.code === "UNCOMMITTED_CHANGES" && /uncommitted changes/.test(error.message)
  );
  assert.deepEqual(calls, []);
});

test("integration job, per-item state, and audit survive Store restart", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "corptie-worktree-job-"));
  const dbPath = join(directory, "corptie.sqlite");
  let store = new CorptieStore({ dbPath });
  try {
    await store.initialize();
    store.upsertGitWorkspaceSnapshot({
      observedAt: "2026-08-19T00:00:00.000Z", inventoryVersion: "inventory:1",
      repository: {
        id: "repository:1", commonGitDirCanonicalPath: "/repo/.git",
        discoveredAt: "2026-08-19T00:00:00.000Z", lastValidatedAt: "2026-08-19T00:00:00.000Z"
      },
      worktrees: []
    });
    for (const suffix of ["stopping", "automatic"]) {
      store.upsertGitWorkspaceSnapshot({
        observedAt: "2026-08-19T00:00:00.000Z", inventoryVersion: `inventory:${suffix}`,
        repository: {
          id: `repository:${suffix}`, commonGitDirCanonicalPath: `/repo-${suffix}/.git`,
          discoveredAt: "2026-08-19T00:00:00.000Z", lastValidatedAt: "2026-08-19T00:00:00.000Z"
        },
        worktrees: []
      });
    }
    const created = store.createWorktreeIntegrationJob({
      repositoryId: "repository:1", planFingerprint: "fingerprint", idempotencyKey: "confirm:persisted",
      details: { plan: { items: [{ worktreeId: "wt:1", mergeStatus: "conflict" }] }, audit: [{ event: "paused" }] }
    });
    store.updateWorktreeIntegrationJob(created.id, { status: "queued", phase: "recovery_queued" });
    const records = { completionEvidence: { schemaVersion: 1, mainWorktreeId: "wt:main", mainHead: "verified-head",
      verifiedAt: "now", verifiedHeads: ["source-head"] },
      cleanupResult: { schemaVersion: 1, status: "completed", restoredHead: "restored-head" },
      failureDiagnostic: { schemaVersion: 1, message: "last diagnostic\n".repeat(1_000) + "FINAL_LINE" } };
    store.updateWorktreeIntegrationJob(created.id, { details: { ...created.details, ...records } });
    assert.throws(() => store.runInTransaction(() => {
      store.updateWorktreeIntegrationJob(created.id, { status: "completed", details: { ...created.details, completionEvidence: null } });
      throw new Error("rollback completion write");
    }), /rollback completion write/);
    assert.equal(store.getWorktreeIntegrationJob(created.id).status, "queued");
    assert.deepEqual(store.getWorktreeIntegrationJob(created.id).details.completionEvidence, records.completionEvidence);
    const stopping = store.createWorktreeIntegrationJob({
      repositoryId: "repository:stopping", planFingerprint: "stopping-fingerprint",
      details: { plan: { items: [] }, replanAfterCancel: true, audit: [{ event: "cancellation_requested" }] }
    });
    store.updateWorktreeIntegrationJob(stopping.id, {
      status: "cancellation_requested", phase: "stopping"
    });
    const automatic = store.createWorktreeIntegrationJob({
      repositoryId: "repository:automatic", planFingerprint: "automatic-fingerprint",
      details: {
        plan: { items: [{ worktreeId: "wt:2", mergeStatus: "conflict" }] },
        conflictAutomation: {
          status: "running", scopeWorktreeIds: ["wt:2"], completedWorktreeIds: [],
          workerSessionId: "session:worker-plan-conflicts", sessionId: "session:plan-conflicts",
          currentWorktreeId: "wt:2", blockedWorktreeId: null,
          conflictFiles: ["shared.swift"], failureCode: null, failureReason: null
        },
        audit: [{ event: "conflict_automation_started" }]
      }
    });
    store.updateWorktreeIntegrationJob(automatic.id, { status: "paused", phase: "conflict" });
    await store.close();

    store = new CorptieStore({ dbPath });
    await store.initialize();
    const recovered = store.listRecoverableWorktreeIntegrationJobs();
    assert.equal(recovered.length, 3);
    const recoveredQueued = recovered.find((job) => job.id === created.id);
    const recoveredStopping = recovered.find((job) => job.id === stopping.id);
    const recoveredAutomatic = recovered.find((job) => job.id === automatic.id);
    assert.equal(recoveredQueued.details.plan.items[0].mergeStatus, "conflict");
    assert.equal(recoveredQueued.idempotencyKey, "confirm:persisted");
    assert.deepEqual(recoveredQueued.details.completionEvidence, records.completionEvidence);
    assert.deepEqual(recoveredQueued.details.cleanupResult, records.cleanupResult);
    assert.equal(recoveredQueued.details.failureDiagnostic.message, records.failureDiagnostic.message);
    assert.deepEqual(recoveredQueued.details.audit, [{ event: "paused" }]);
    assert.equal(recoveredStopping.details.replanAfterCancel, true);
    assert.equal(recoveredAutomatic.details.conflictAutomation.status, "running");
    assert.equal(recoveredAutomatic.details.conflictAutomation.workerSessionId, "session:worker-plan-conflicts");
    assert.equal(recoveredAutomatic.details.conflictAutomation.sessionId, "session:plan-conflicts");
    assert.deepEqual(recoveredAutomatic.details.conflictAutomation.conflictFiles, ["shared.swift"]);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("stale cleanup requires its explicit action and stays outside merged cleanup", async () => {
  const { service, worktrees, calls } = memoryFixture({ featureAlreadyMerged: true, featureDirty: false });
  Object.assign(worktrees[1], { availability: "missing", isPrunable: true, dirty: null, mergedIntoMain: null,
    isDetached: true, branchName: null, cleanupAction: { kind: "remove_stale_registration", available: true } });
  service.removeStaleRegistration = async input => { calls.push(`registration:${input.worktreeId}`); return { registrationOnly: true, branchDeleted: false }; };
  const detail = await service.repository("repository:1");
  assert.equal(detail.inventory.worktrees[1].cleanupAction.available, true);
  await assert.rejects(service.deleteWorktree("repository:1", "wt:feature"), { code: "WORKTREE_SCOPE_CHANGED" });
  const batch = await service.cleanupMergedWorktrees("repository:1", { worktreeIds: ["wt:feature"] });
  assert.equal(batch.counts.removed, 0);
  const result = await service.deleteWorktree("repository:1", "wt:feature", { action: "remove_stale_registration" });
  assert.equal(result.removal.branchDeleted, false);
  assert.deepEqual(calls, ["registration:wt:feature"]);
  Object.assign(worktrees[1], { availability: "available", isPrunable: false, dirty: false, mergedIntoMain: true,
    isDetached: false, branchName: "feature", cleanupAction: null });
  await assert.rejects(service.deleteWorktree("repository:1", "wt:feature", { action: "remove_stale_registration" }), { code: "WORKTREE_SCOPE_CHANGED" });
});

test("selected integration scopes stay below the Store RPC limit with over 8 MiB of historical jobs",async t=>{
  const directory=await mkdtemp(join(os.tmpdir(),"corptie-scoped-merge-"));
  const seed=new CorptieStore({dbPath:join(directory,"db.sqlite"),dataRoot:directory,manageProcessEnvironment:false});
  await seed.initialize();
  t.after(async()=>{await seed.close();await rm(directory,{recursive:true,force:true});});
  const repositoryId="repository:scope";
  seed.upsertGitWorkspaceSnapshot({repository:{id:repositoryId,commonGitDirCanonicalPath:join(directory,"repo.git")},
    inventoryVersion:"scope",worktrees:[],observedAt:new Date().toISOString()});
  const create=(status,details,extra={})=>seed.createWorktreeIntegrationJob({repositoryId,planFingerprint:"scope",status,details,...extra});
  for(let i=0;i<9;i++)create("completed",{history:"x".repeat(1024*1024)});
  const requested=["tree:a","tree:main"];
  const plan={items:[{worktreeId:"tree:b",mergeStatus:"conflict"}],targetWorktreeId:"tree:main",reservedWorktreeIds:["tree:b","tree:main"]};
  const store=projectWorkspaceTestStore(seed);
  const queued=create("queued",{plan});
  await assert.rejects(store.listWorktreeIntegrationJobs(repositoryId),{code:"STORE_RESULT_TOO_LARGE"});
  assert.deepEqual(await store.listOverlappingQueuedJobIds(repositoryId,"job:new",requested,false),[queued.id]);
  seed.updateWorktreeIntegrationJob(queued.id, { status: "canceled" });
  seed.retireWorktreeIntegrationJob(queued.id);
  const owner=create("paused",{plan,currentWorktreeId:"tree:b"},{phase:"conflict"});
  assert.equal(await store.readIntegrationBlockerId(repositoryId,"job:new",requested,true),owner.id);
  assert.equal(await store.readIntegrationBlockerId(repositoryId,"job:new",["tree:c"],true),null);
  seed.updateWorktreeIntegrationJob(owner.id,{details:{plan:{items:[{worktreeId:"tree:b"}]},conflictResolution:{status:"running"}}});
  assert.equal(await store.readIntegrationBlockerId(repositoryId,"job:new",requested,false),null);
  assert.equal(await store.readIntegrationBlockerId(repositoryId,"job:new",["tree:b"],false),owner.id);
});

test("an uncertain worktree outcome can still be explicitly canceled without retrying Git", async () => {
  const fixture = concurrentSyncFixture(3);
  const plan = await fixture.start();
  await waitForJob(fixture.service, plan.id, "completed");
  // Route the service through the real central guard, then model the fenced
  // state exactly as holdWorktreeIntegrationOutcome persists it.
  fixture.store.transitionWorktreeIntegrationJob = (expected, patch) =>
    projectWorkspaceDataHandlers.transitionWorktreeIntegrationJob(fixture.store, expected, patch);
  const current = fixture.store.getWorktreeIntegrationJob(plan.id);
  fixture.store.updateWorktreeIntegrationJob(plan.id, {
    status: "paused", phase: "outcome_unknown", error: "Git 或 Provider 操作结果待确认，系统不会自动重放。",
    details: { ...current.details }
  });
  const fenced = fixture.store.getWorktreeIntegrationJob(plan.id);
  assert.deepEqual(presentJob(fenced).availableActions, ["cancel"]);

  const canceled = await fixture.service.cancel(plan.id);
  assert.equal(canceled.status, "canceled");
  assert.equal(canceled.phase, "canceled");
  assert.equal(canceled.operationOutcome, undefined);
  assert.equal(fixture.store.getWorktreeIntegrationJob(plan.id).details.operationOutcome, undefined);
  assert.equal(canceled.plan.items.filter(item => item.mergeStatus === "completed").length, 3);


});

test("cancel merges a concurrent progress update and audit without validating an obsolete graph", () => {
  const original = { id: "job", status: "running", phase: "merge", details: {
    plan: { orchestration: {} }, progress: 1, audit: ["started"]
  } };
  let current = { ...original, phase: "sync", details: { ...original.details, progress: 2, audit: ["started", "sync"] } };
  const store = {
    getWorktreeIntegrationJob: () => current,
    updateWorktreeIntegrationJob: (_, patch) => (current = { ...current, ...patch })
  };
  const result = projectWorkspaceDataHandlers.transitionWorktreeIntegrationJob(store, original, {
    status: "cancellation_requested", phase: "stopping",
    details: { ...original.details, audit: ["started", "cancel"] }
  });
  assert.deepEqual(result.details.audit, ["started", "sync", "cancel"]);
  assert.equal(result.details.progress, 2);
  assert.throws(() => projectWorkspaceDataHandlers.transitionWorktreeIntegrationJob(store, original, {
    status: "completed"
  }), { code: "INTEGRATION_JOB_STATE_CHANGED" });
});

test("startup reconciles only the unconfirmed items of a legacy paused sync", async () => {
  const fixture = concurrentSyncFixture(3);
  const plan = await fixture.start();
  await waitForJob(fixture.service, plan.id, "completed");
  const {details} = fixture.store.getWorktreeIntegrationJob(plan.id);
  const unfinished = details.plan.items.filter(item => !item.isMain).slice(-2);
  const ids = unfinished.map(item => item.worktreeId);
  const items = details.plan.items.map(item => ids.includes(item.worktreeId) ? {...item,mergeStatus:"running"} : item);
  fixture.store.updateWorktreeIntegrationJob(plan.id,{status:"paused",phase:"outcome_unknown",
    details:{...details,operationOutcome:"unknown",plan:{...details.plan,syncMode:"one_way",items}}});
  fixture.store.listIntegrationRecoveryIds = () => [plan.id];
  const inspected = [];
  fixture.service.verifySyncResult = async ({item}) => { inspected.push(item.worktreeId); return item.mergeMainHead; };
  await fixture.service.recover();
  assert.deepEqual(inspected,ids);
  assert.equal(fixture.store.getWorktreeIntegrationJob(plan.id).status,"completed");
});

test("collision pages retain partial decisions and reject concurrent stale edits", async () => {
  const {store,service}=memoryFixture();
  const paths=Array.from({length:4201},(_,n)=>`file-${n}`);
  const job=store.createWorktreeIntegrationJob({repositoryId:"repo",status:"paused",phase:"conflict",
    details:{plan:{items:[]},audit:[],failureDiagnostic:{collisionReview:{source:"head",targetPath:"/repo",fingerprint:"same",differentFiles:paths}}}});
  const decide=input=>service.decideCollision(job.id,{fingerprint:"same",...input});
  const first=await decide({mode:"page",offset:0});
  assert.equal(first.collisionReview.total,4201);
  assert.equal(first.collisionReview.differentFiles.length,100);
  const saved=await decide({mode:"save",offset:4200,draftRevision:0,files:[{path:"file-0",choice:"parent"}]});
  assert.equal(saved.status,"paused");
  assert.deepEqual(saved.collisionReview.differentFiles,["file-4200"]);
  const restored=await decide({mode:"page"});
  assert.deepEqual(restored.collisionReview.selections,{"file-0":"parent"});
  await assert.rejects(decide({mode:"save",draftRevision:0,files:[]}),{code:"COLLISION_DRAFT_CHANGED"});
  await assert.rejects(decide({mode:"apply",draftRevision:1,files:[]}),{code:"COLLISION_DECISIONS_REQUIRED"});
});

test("asynchronous checkout contention prevents integration admission", async () => {
  const {service} = memoryFixture();
  service.assertRepositoryWritable = async (repositoryId, trees) => {
    assert.equal(repositoryId, "repository:1");
    assert.ok(trees.has("wt:feature"));
    await Promise.resolve();
    throw Object.assign(new Error("direct commit"), {code:"REPOSITORY_BUSY"});
  };
  await assert.rejects(service.preflight("repository:1"), {code:"REPOSITORY_BUSY"});
});

test("cleanup retires only bound inactive deliveries whose source was preserved", async () => {
  const {service,store} = memoryFixture();
  const git = {repositoryId:"repository:1",worktreeId:"wt:feature",parentWorktreeId:"wt:main",headOid:"bbbb"};
  const operation = {operationId:"delivery:current",workerSessionId:"child",parentWorkerSessionId:"parent",snapshot:{git}};
  const plan = {items:[],targetWorktreeId:git.parentWorktreeId,sourceWorktreeIds:[git.worktreeId]};
  const paused = (head,details = {}) => store.createWorktreeIntegrationJob({repositoryId:git.repositoryId,
    status:"paused",phase:"awaiting_repository_commit",idempotencyKey:"child-delivery:delivery:old:merge:"+head,
    details:{plan,...details}});
  const old = paused("aaaa"), unrelated = paused("cccc"), live = paused("dddd",{conflictResolution:{sessionId:"live"}});
  store.listWorktreeIntegrationJobsForWorktree = () => store.listWorktreeIntegrationJobs();
  store.readApprovedChildDeliveryRow = () => ({operation_id:"delivery:old",child_worker_session_id:"child",parent_worker_session_id:"parent",state:"superseded"});
  await service.retireDeliveredJobs(operation, async head => head === "aaaa");
  assert.equal(store.getWorktreeIntegrationJob(old.id).phase, "superseded");
  assert.equal(store.getWorktreeIntegrationJob(unrelated.id).status, "paused");
  assert.equal(store.getWorktreeIntegrationJob(live.id).status, "paused");
  await service.retireDeliveredJobs(operation, async head => head === "aaaa");
  assert.deepEqual((await service.retry(old.id)).availableActions, []);
});

test("resume uses the current target after a released branch advances",async()=>{
  const {service,store,id,worktrees,calls}=await pausedAcceptanceFixture();
  await service.reconcileDispatchSafety(id);
  const target=worktrees.find(tree=>tree.worktreeId==="wt:main");
  target.headOid="changed-while-paused";
  await service.retry(id);
  const completed=await waitForJob(service,id,"completed");
  assert.equal(completed.status,"completed");
  assert.deepEqual(calls.filter(call=>call.startsWith("merge:")),["merge:feature:1"]);
  assert.equal(store.getWorktreeIntegrationJob(id).details.dispatchSafety, null);
});

for (const recovery of ["get", "recover", "cancel", "repository"]) {
  test(`delegated batch already in a dirty target completes on ${recovery} without writing Git`, async () => {
    const { service, store, id, target, calls } = await pausedConflictFixture();
    const { details } = store.getWorktreeIntegrationJob(id);
    details.plan.items.push({ ...details.plan.items[1], worktreeId: "wt:second", sourceHeadBefore: "fixed:2",
      mergeStatus: "pending", conflictFiles: [] });
    details.failureDiagnostic = { code: "INTEGRATION_BASELINE_CHANGED" };
    details.conflictResolution = { mergeRemaining: true, status: "failed", worktreeId: "wt:feature" };
    store.updateWorktreeIntegrationJob(id, { status: "paused", phase: "failed", details });
    Object.assign(target, { headOid: "advanced", dirty: true, statusSummary: " M keep.txt" });
    service.missingMergeHeads = async (tree, heads) => {
      assert.deepEqual(heads, ["feature:1", "fixed:2"]);
      assert.equal(tree.headOid, "advanced");
      return [];
    };
    if (recovery === "repository") {
      const readOnly = await service.repository("repository:1", { readOnly: true });
      assert.equal(readOnly.latestJob.status, "paused");
      const detail = await service.repository("repository:1");
      assert.equal(detail.latestJob.id, id);
      assert.notEqual(detail.latestJob.status, "paused");
    } else await service[recovery](id);
    const result = await waitForJob(service, id, "completed");
    assert.ok(result.plan.items.filter(i => !i.isMain).every(i => i.mergeStatus === "already_integrated"));
    assert.equal(result.conflictResolution, undefined);
    assert.equal(result.diagnosticText, null);
    assert.equal(target.statusSummary, " M keep.txt");
    assert.deepEqual(calls, []);
  });
}

test("partial external integration skips the first source and merges only the frozen remainder", async () => {
  const { service, store, id, target, calls, worktrees } = await pausedConflictFixture();
  worktrees.push({ ...worktrees[1], worktreeId: "wt:second", headOid: "fixed:2", path: "/second" });
  const { details } = store.getWorktreeIntegrationJob(id);
  details.plan.operationType = "merge";
  details.plan.items.push({ ...details.plan.items[1], path: "/second", worktreeId: "wt:second", sourceHeadBefore: "fixed:2",
    mergeStatus: "pending", conflictFiles: [] });
  store.updateWorktreeIntegrationJob(id, { details });
  target.headOid = "advanced";
  service.missingMergeHeads = async () => ["fixed:2"];
  await service.reconcileDispatchSafety(id);
  await waitForJob(service, id, "completed");
  assert.deepEqual(calls.filter(call => call.startsWith("merge:")), ["merge:fixed:2"]);
});

test("one-click graph recovers an advanced target from the Worktree page without relaunching the BOT", async () => {
  const { service, store, calls, worktrees } = memoryFixture({ featureDirty:false, conflictAttempts:[1,0], conflictSessionStatus:"running" });
  service.hierarchy.decorateInspection = async inspection => inspection;
  const options = { operationType:"integrate", sourceWorktreeIds:["wt:feature","wt:feature-two"], targetWorktreeId:"wt:main" };
  const candidate = await service.createCandidate("repository:1", options);
  const job = await service.startCandidate("repository:1", { ...options, candidateId:candidate.id,
    candidateFingerprint:candidate.planFingerprint, idempotencyKey:"graph:already-in-main" });
  const paused = await waitForJobWhere(service, job.id, value => value.phase === "conflict_resolution_running");
  const record = store.getWorktreeIntegrationJob(paused.id);
  assert.equal(record.details.graphExecution.phase, "steps");
  Object.assign(worktrees[0], { headOid: "main:external", operationState: null, conflictFiles: [] });
  service.missingMergeHeads = async (_, heads) => {
    assert.deepEqual(heads, ["feature:1", "feature:2"]);
    return [];
  };
  const before = calls.slice();
  store.updateWorktreeIntegrationJob(job.id, { status:"paused", phase:"failed", details:{
    ...record.details, failureDiagnostic:{code:"INTEGRATION_BASELINE_CHANGED"},
    conflictResolution:{status:"failed",mergeRemaining:true,worktreeId:"wt:feature"} } });
  await service.repository("repository:1");
  const done = await waitForJob(service, job.id, "completed");
  assert.equal(done.completionEvidence.mainHead, "main:external");
  assert.deepEqual(calls,before);
});
