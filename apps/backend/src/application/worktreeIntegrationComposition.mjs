import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { createMarkdownArtifactDecision } from "./markdownCommitPolicyService.mjs";
import { ProjectWorktreeIntegrationService } from "./projectWorktreeIntegrationService.mjs";
import { WorktreeIntegrationJobService } from "./worktreeIntegrationJobService.mjs";
import { integrationTrackingTargets } from "./worktreeIntegrationGraph.mjs";
import { resolveConflictResolutionAgentContext } from "./conflictResolutionAgentContext.mjs";
import { generatedEntityTitle } from "../domain/entityTitlePolicy.mjs";
import { sessionHasActiveRun } from "../utils/sessionPresentation.mjs";

function commitPolicyArtifactBinding(store, item) {
  const taskIds = new Set();
  const workIds = new Set();
  for (const association of item.associations ?? []) {
    const session = association.sessionId ? store.getSession(association.sessionId) : null;
    const logical = association.logicalSessionId && store.getLogicalSession
      ? store.getLogicalSession(association.logicalSessionId)
      : null;
    const taskId = association.taskId ?? session?.taskId ?? session?.task_id
      ?? logical?.taskId ?? logical?.task_id ?? null;
    const task = taskId ? store.getTask(taskId) : null;
    const workId = task?.work_id ?? task?.workId ?? session?.workId ?? session?.work_id
      ?? logical?.workId ?? logical?.work_id ?? null;
    if (taskId && task) taskIds.add(taskId);
    if (workId) workIds.add(workId);
  }
  if (workIds.size !== 1) {
    const error = new Error(
      "The blocked Worktree must be associated with exactly one Work before its Markdown can become an Artifact."
    );
    error.code = "COMMIT_POLICY_ARTIFACT_OWNER_AMBIGUOUS";
    error.statusCode = 409;
    throw error;
  }
  const workId = [...workIds][0];
  const taskId = taskIds.size === 1
    ? [...taskIds].find((id) => {
      const task = store.getTask(id);
      return (task?.work_id ?? task?.workId) === workId;
    }) ?? null
    : null;
  return { workId, taskId };
}

function providerIdForSourceTask(store, registry, task) {
  const session = task?.current_session_id ? store.getSession(task.current_session_id) : null;
  const identity = session?.external?.provider ?? session?.providerId ?? session?.provider ?? null;
  return (identity && registry.resolveId?.(identity)) ?? registry.defaultProviderId;
}

function isDeletedTask(task) {
  return task?.deletion_status === "deleted" || task?.deletionStatus === "deleted";
}

function isDeletedSession(session) {
  return session?.status === "deleted" || session?.deletion_status === "deleted"
    || session?.deletionStatus === "deleted" || Boolean(session?.deleted_at ?? session?.deletedAt);
}

// Project-level integration wiring, including explicit conflict Session launch.
// Both services share the host's Store and Git services; no runtime is started here.
export function createWorktreeIntegrationServices({
  store, projectApplicationService, gitWorkspaces, gitHubPushes, gitCommitProtection,
  workService, artifactService, agentProviderRegistry, startPreparedWorkSession,
  admitReliableSessionMessage, prepareConflictSession, emitEvent, presentTaskForClient,
  authorizeAutomaticFollow, onDispatchReleased
}) {
  const dispatchProjectionByRepository = new Map();
  const publishIntegrationEvent = (type, payload) => {
    const job = payload?.job;
    if (type === "WorktreeIntegrationJobChanged" && job) {
      const signature = JSON.stringify([job.id, job.status, job.phase,
        job.dispatchSafety?.verifiedRevision, job.dispatchSafety?.safeWorktrees?.map(tree => tree.worktreeId), job.dispatchSafety?.blockedWorktreeIds]);
      if (dispatchProjectionByRepository.get(job.repositoryId) !== signature) {
        dispatchProjectionByRepository.set(job.repositoryId, signature);
        const sessions = new Set((job.plan.reservedWorktreeIds ?? job.plan.items.map(item => item.worktreeId))
          .flatMap(id => (store.listLogicalSessionsByWorkspaceId?.(id) ?? []).map(session => session.legacySessionId)));
        for (const id of sessions) store.touchSessionProjectionDependency?.(id);
      }
    }
    emitEvent(type, payload);
  };
  const applyArtifactDecision = createMarkdownArtifactDecision({store,gitWorkspaces,artifactService,
    resolveOwner:input=>commitPolicyArtifactBinding(store,input.item),
    trackingTargets:(input,path)=>integrationTrackingTargets(store.getWorktreeIntegrationJob?.(input.jobId),path)});
  const projectWorktreeIntegrationService = new ProjectWorktreeIntegrationService({
    store,
    inspectProject: async (projectId, options = {}) => {
      const project = await projectApplicationService.requireProject(projectId);
      return gitWorkspaces.projectStatusForPath(project.mainPath, project.id, {
        inspectionLevel: "integration",
        reason: "integration_status",
        ...options
      });
    },
    mergeWorktree: ({ projectId, mainPath, worktreeId }) => gitWorkspaces.mergeWorktreeIntoMainForProject({
      repositoryId: projectId,
      workingDirectory: mainPath,
      sourceWorktreeId: worktreeId,
      synchronizeSource: false
    }),
    createConflictWorkspace: async ({ projectId, runId }) => {
      const project = await projectApplicationService.requireProject(projectId);
      return gitWorkspaces.createIntegrationWorktreeForProject({
        repositoryId: project.id,
        workingDirectory: project.mainPath,
        runId
      });
    },
    createAndLaunchConflictTask: async ({
      work, projectId, agent, workspace, title, prompt,
      integrationRunId, sourceSessionId
    }) => {
      const task = workService.createTask({
        workId: work.id,
        title,
        priority: "high",
        mainAgentId: agent.agentId
      }, { creationPending: true });
      let session;
      try {
        session = await startPreparedWorkSession({
          assigneeAgentId: agent.agentId,
          taskId: task.id,
          providerId: store.settings?.().newSessionDefaults?.taskCreation?.providerId ?? agentProviderRegistry.defaultProviderId,
          title,
          workspace,
          idempotencyKey: `integration-conflict:${integrationRunId}:start`,
          sourceSessionId
        });
      } catch (error) {
        if (!store.getTask(task.id)?.current_session_id) store.setTaskCreationState(task.id, "failed", error.code ?? "START_FAILED");
        throw error;
      }
      const finalized = store.finalizeConflictResolutionLaunch({
        sessionId: session.id,
        taskId: task.id,
        workId: work.id,
        agentId: agent.agentId,
        integrationRunId
      });
      emitEvent("TaskChanged", {
        action: "integration-conflict-resolution-started",
        entity: store.getTask(task.id)
      });
      return {
        task: presentTaskForClient(finalized.task),
        session: finalized.session
      };
    },
    isSessionActive: sessionHasActiveRun,
    presentTask: presentTaskForClient,
    onEvent: publishIntegrationEvent
  });
  const worktreeIntegrationJobService = new WorktreeIntegrationJobService({
    onDispatchReleased,
    store,
    authorizeAutomaticFollow,
    inspectGitHubPushStatus: (input) => gitHubPushes.branchStatus(input),
    recoverGitOperation: (input) => gitWorkspaces.recoverGitOperation(input),
    inspectRepositorySummary: async (repositoryId, options = {}) => {
      const path = store.resolveWorkspacePath(repositoryId);
      if (!path) {
        const error = new Error("The repository main checkout is unavailable.");
        error.code = "REPOSITORY_MAIN_UNAVAILABLE";
        throw error;
      }
      return gitWorkspaces.managementInspectionForProject(path, repositoryId, options);
    },
    inspectRepository: async (repositoryId, options = {}) => {
      const path = store.resolveWorkspacePath(repositoryId);
      if (!path) {
        const error = new Error("The repository main checkout is unavailable.");
        error.code = "REPOSITORY_MAIN_UNAVAILABLE";
        throw error;
      }
      return gitWorkspaces.integrationInspectionForProject(path, repositoryId, options);
    },
    inspectCommitProtection: (path) => gitCommitProtection.inspect(path),
    assertRepositoryWritable:repositoryId=>{
      if(gitWorkspaces.directCommitRepositories?.has(repositoryId)) throw Object.assign(new Error("A standalone commit is running. Wait for it to finish before integrating."),{code:"REPOSITORY_BUSY",statusCode:409,waitingForDirectCommit:true});
    },
    inspectCommitPolicyFiles: (input) => gitWorkspaces.inspectIntegrationMarkdownFiles(input),
    ignoreCommitPolicyFile: (input) => gitWorkspaces.ignoreIntegrationMarkdownFile(input),
    deleteCommitPolicyFile: (input) => gitWorkspaces.deleteIntegrationMarkdownFile(input),
    convertCommitPolicyFileToArtifact: (input) => applyArtifactDecision(input, {
      removeSource: true,
      allowTracking: false
    }),
    allowCommitPolicyFileTracking: (input) => applyArtifactDecision(input, {
      removeSource: false,
      allowTracking: true
    }),
    resolveCommitPolicyResidueFile: (input) => gitWorkspaces.resolveIntegrationMarkdownResidue(input),
    commitChanges: (input) => gitWorkspaces.commitIntegrationChanges({
      ...input,
      // Integration must advance each reviewed source branch before merging.
      snapshotOnly: false,
      prepare: () => gitCommitProtection.resolve(input.path, {
        decision: input.protectionDecision,
        neverRemind: input.neverRemindPrivateFiles === true
      })
    }),
    mergeSource: (input) => gitWorkspaces.mergeIntegrationSource(input),
    abortMerge: (input) => gitWorkspaces.abortIntegrationMerge(input),
    inspectRollbackTarget: input => gitWorkspaces.inspectIntegrationRollbackTarget(input),
    rollbackTarget: input => gitWorkspaces.rollbackIntegrationTarget(input),
    rebaseSource: (input) => gitWorkspaces.rebaseIntegrationSource(input),
    inspectSyncWorktree: input => gitWorkspaces.inspectSyncWorktree(input),
    fastForwardSource: (input) => gitWorkspaces.fastForwardIntegrationSource(input),
    prepareConvergence: (input) => gitWorkspaces.createConvergenceWorktreeForProject(input),
    cleanupConvergence: (input) => gitWorkspaces.removeConvergenceWorktreeForProject(input),
    allocateConflictSessionWorkspace: job => {
      const recorded = job.audit?.find(entry => entry.event === "conflict_workspace_created");
      if (recorded) {
        // Session startup verifies the recorded inventory identity. Git checks for
        // a clean scratch branch belong to execution and may safely fail later.
        return { worktreeId: recorded.worktreeId, branchName: recorded.branchName, path: recorded.worktreePath };
      }
      return gitWorkspaces.createIntegrationWorktreeForProject({
        repositoryId: job.repositoryId, workingDirectory: job.plan.mainPath, runId: job.id
      });
    },
    notifyConflictPreparationFailure: (job, item, error) => {
      const messageId = createHash("sha256").update(JSON.stringify([job.id, item.worktreeId, error.message])).digest("hex");
      return admitReliableSessionMessage(job.conflictAutomation.sessionId, [
        `合并计划 ${job.id} 在准备 ${item.branchName ?? item.worktreeId} 的冲突工作区时暂停。`,
        error.message,
        "请只读检查并向用户解释阻塞原因和可行的恢复步骤。保留所有分支、工作区、stash 和未提交文件，等待恢复后再执行合并。"
      ].join("\n"), { type: "worktree-integration", localVisibility: "normal",
        messageId: `integration-diagnostic:${messageId}`, deliveryId: `delivery:integration-diagnostic:${messageId}` });
    },
    prepareConflictResolution: (input) => gitWorkspaces.prepareIntegrationConflictResolutionForProject({
      repositoryId: input.repositoryId,
      workingDirectory: input.mainPath,
      targetPath: input.mainPath,
      targetWorktreeId: input.targetWorktreeId,
      sourceHead: input.sourceHead,
      snapshotBase: input.snapshotBase,
      expectedMainHead: input.expectedMainHead,
      jobId: input.jobId
    }),
    inspectConflictResolution: (input) => gitWorkspaces.inspectIntegrationConflictResolutionForProject(input),
    inspectMainIntegrationCompletion: (input) => gitWorkspaces.inspectMainIntegrationCompletion(input),
    launchConflictResolution: async ({ job, item, workspace, sourceHead, expectedMainHead, createOnly = false }) => {
      const planIdentity = job.id.replace(/^worktree_integration:/, "");
      const planLabel = planIdentity.slice(0, 8);
      const basePlanTaskId = `task:integration_conflicts:${planIdentity}`;
      const planGeneration = (task) => {
        if (task.id === basePlanTaskId) return 0;
        const prefix = `${basePlanTaskId}:replacement-`;
        if (!task.id?.startsWith(prefix)) return null;
        const suffix = task.id.slice(prefix.length);
        const generation = Number(suffix);
        return /^[1-9]\d*$/.test(suffix) && Number.isSafeInteger(generation) ? generation : null;
      };
      const planTasks = store.listTasks().filter(candidate => planGeneration(candidate) !== null);
      const existingAutomation = job.conflictAutomation ?? null;
      const recordedTask = existingAutomation?.taskId
        ? store.getTask(existingAutomation.taskId)
        : null;
      const recordedSession = existingAutomation?.sessionId
        ? store.getSession(existingAutomation.sessionId)
        : null;
      const recordedPlanWasDeleted = isDeletedTask(recordedTask) || isDeletedSession(recordedSession);
      const legacyPlanTask = existingAutomation?.taskId ? null : planTasks
        .filter((candidate) => !isDeletedTask(candidate))
        .sort((left, right) => String(left.created_at ?? "").localeCompare(String(right.created_at ?? "")))[0] ?? null;
      const existingTask = existingAutomation?.taskId && !recordedPlanWasDeleted
        ? recordedTask
        : legacyPlanTask;
      const existingSessionId = existingAutomation?.sessionId ?? existingTask?.current_session_id ?? null;
      const existingSessionCandidate = existingSessionId ? store.getSession(existingSessionId) : null;
      const existingSession = isDeletedSession(existingSessionCandidate) ? null : existingSessionCandidate;
      const existingAgent = existingAutomation?.agentId
        ? store.getAgent(existingAutomation.agentId)
        : (existingTask?.main_agent_id ? store.getAgent(existingTask.main_agent_id) : null);
      const hasRecordedPlanSession = !recordedPlanWasDeleted && Boolean(existingAutomation?.taskId
        || existingAutomation?.sessionId || legacyPlanTask);
      const hasExistingPlanSession = Boolean(existingTask && existingSession && existingAgent);
      const recoverableStartup = existingTask && !existingSession && existingAgent
        ? store.selectOne?.(
          `SELECT source_session_id, provider_id FROM work_session_startup_operations
           WHERE task_id=? AND idempotency_key=? AND state='provider_bound' LIMIT 1`,
          [existingTask.id, `integration-plan:${job.id}:start`]
        ) ?? null
        : null;
      if (hasRecordedPlanSession && !hasExistingPlanSession && !recoverableStartup) {
        const error = new Error(
          "The integration plan's conflict Task or Session is no longer available. Restore that plan Session or generate a fresh plan; Corptie will not create a duplicate Task."
        );
        error.code = "CONFLICT_PLAN_SESSION_UNAVAILABLE";
        throw error;
      }
      const context = hasExistingPlanSession
        ? null
        : [item, ...(job.plan?.items ?? []).filter((candidate) => candidate.worktreeId !== item.worktreeId)]
          .map((candidate) => resolveConflictResolutionAgentContext(candidate, store))
          .find(Boolean);
      if (!hasExistingPlanSession && !recoverableStartup && !context) {
        const error = new Error(
          "No Independent Contributor Agent could be recovered from any Worktree in this integration plan. Bind one Agent-backed Task to the plan, then retry."
        );
        error.code = "CONFLICT_AGENT_UNAVAILABLE";
        throw error;
      }
      const sourceTask = existingTask ?? context.sourceTask;
      const work = hasExistingPlanSession || recoverableStartup
        ? store.getWork(existingTask.work_id)
        : context.work;
      const agent = existingAgent ?? context.agent;
      const nextPlanGeneration = planTasks.reduce((latest, candidate) => Math.max(latest, planGeneration(candidate)), 0) + 1;
      const replacementSuffix = recordedPlanWasDeleted ? `:replacement-${nextPlanGeneration}` : "";
      const planTaskId = `${basePlanTaskId}${replacementSuffix}`;
      const startupIdempotencyKey = `integration-plan:${job.id}:start${replacementSuffix}`;
      const branchLabel = item.branchName ?? item.worktreeId;
      const title = generatedEntityTitle(`合并冲突处理-${planLabel}`);
      const conflictFiles = item.conflictFiles.length > 0 ? item.conflictFiles.join(", ") : "请通过 Git 状态确认";
      const description = [
        `持续处理 Worktree Integration Job ${job.id} 计划内的全部合并冲突。`,
        `Agent 上下文来源 Task：${sourceTask.title}`,
        `计划级专用 Integration Worktree：${workspace.path}`
      ].join("\n");
      const acceptanceCriteria = [
        "- 本轮结果包含当前目标基线与当前来源提交；最终合入 main 由原集成任务继续执行并验证",
        "- 计划内所有冲突均按双方语义逐个解决，且不存在未合并文件或冲突标记",
        "- 相关测试通过，Development App 与后端重建及健康检查成功",
        "- 每轮解决结果均已提交，计划级 Integration Worktree 保持干净",
        "- 未直接修改 main，未推送远端，未删除任何来源分支或 Worktree"
      ].join("\n");
      const prompt = [
        `继续处理合并计划 ${job.id} 的下一个冲突。`,
        `当前来源 Worktree：${branchLabel}`,
        `当前来源提交：${sourceHead}`,
        `本轮目标分支：${job.plan.targetBranchName ?? job.plan.items.find(entry => entry.isMain)?.branchName ?? "集成目标"}`,
        `本轮目标 Worktree：${job.plan.executionPath ?? job.plan.mainPath}`,
        `当前目标基线：${expectedMainHead}`,
        `冲突文件：${conflictFiles}`,
        `计划级专用 Integration Worktree：${workspace.path}`,
        "",
        description,
        acceptanceCriteria,
        "固定执行流程：",
        `1. 确认仍在本计划的专用 Integration Worktree，基线 HEAD 应为 ${expectedMainHead}。`,
        `2. 在当前 Integration 分支合并来源提交 ${sourceHead}，逐文件分析并解决冲突；不得简单全选 ours 或 theirs。`,
        "3. 确认没有冲突标记或未合并文件后创建清晰的本地提交。",
        "4. 运行相关测试，并按 AGENTS.md 重建、启动 Development App 与后端并检查健康状态。",
        `5. 验证来源提交 ${sourceHead} 已成为当前 Integration HEAD 的祖先，并确认 Integration Worktree 干净。`,
        "6. 不得切换、提交、清理或合并 main；不得推送远端，不得删除来源分支或 Worktree。",
        "7. 完成本轮后正常结束当前执行，报告‘本轮冲突处理提交已生成，交回原集成任务继续验证并合入 main’。只有原任务验证目标代码进入 main 后，才能报告整个合并计划完成。"
      ].join("\n");
      if (recoverableStartup) {
        const recoveredSession = await startPreparedWorkSession({
          assigneeAgentId: existingAgent.agentId,
          taskId: existingTask.id,
          providerId: recoverableStartup.provider_id,
          title,
          workspace,
          idempotencyKey: startupIdempotencyKey,
          sourceSessionId: recoverableStartup.source_session_id,
          dispatchInitialTurn: !createOnly,
          ...(!createOnly && { initialPrompt: prompt })
        });
        return {
          taskId: existingTask.id,
          sessionId: recoveredSession.id,
          sessionName: recoveredSession.title,
          agentId: existingAgent.agentId,
          agentName: existingAgent.name,
          reused: true
        };
      }
      if (hasExistingPlanSession) {
        const previousInstruction = (store.listAgentTasksForSession?.(existingSession.id) ?? [])
          .filter(operation => ["session-initialization", "worktree-integration"].includes(operation.source?.type)).at(-1);
        const previousDelivery = previousInstruction?.source?.deliveryId
          ? store.getMessageDelivery?.(previousInstruction.source.deliveryId) : null;
        if (previousDelivery?.status === "delivery_unknown") {
          throw Object.assign(new Error("The previous conflict instruction has an unknown delivery outcome. Verify its result before starting another attempt."), {
            code: "CONFLICT_DELIVERY_OUTCOME_UNKNOWN"
          });
        }
        const sessionCwd = existingSession.external?.cwd ?? existingSession.cwd ?? null;
        if (sessionCwd && resolve(sessionCwd) !== resolve(workspace.path)) {
          const error = new Error(
            `The plan Session is bound to ${sessionCwd}, but the Integration Worktree is ${workspace.path}.`
          );
          error.code = "CONFLICT_PLAN_SESSION_WORKSPACE_CHANGED";
          throw error;
        }
        if (createOnly) return { taskId: existingTask.id, sessionId: existingSession.id,
          sessionName: existingSession.title, agentId: agent.agentId, agentName: agent.name, reused: true };
        await prepareConflictSession?.(existingSession.id);
        workService.updateTask(existingTask.id, {
          title,
          lifecycleState: "in_progress",
          mainAgentId: agent.agentId
        });
        const continuationIdentity = createHash("sha256").update([
          job.id, item.worktreeId, sourceHead, expectedMainHead,
          String((job.audit ?? []).filter(entry => entry.event === "failed_conflict_resolution_cleared").length)
        ].join("\0")).digest("hex").slice(0, 32);
        await admitReliableSessionMessage(
          existingSession.id,
          prompt,
          {
            type: "worktree-integration",
            localVisibility: "normal",
            messageId: `integration-conflict:${continuationIdentity}`,
            deliveryId: `delivery:integration-conflict:${continuationIdentity}`
          }
        );
        return {
          taskId: existingTask.id,
          sessionId: existingSession.id,
          sessionName: existingSession.title,
          agentId: agent.agentId,
          agentName: agent.name,
          instructionId: `integration-conflict:${continuationIdentity}`,
          reused: true
        };
      }
      const task = workService.createTask({
        id: planTaskId,
        workId: work.id,
        title,
        autoTitleEnabled: false,
        priority: "high",
        mainAgentId: agent.agentId
      }, { creationPending: true });
      let session;
      try {
      const providerId = store.settings?.().newSessionDefaults?.taskCreation?.providerId
        ?? providerIdForSourceTask(store, agentProviderRegistry, sourceTask);
        const sourceLogical = sourceTask.current_session_id
          ? store.getLogicalSessionByLegacySessionId(sourceTask.current_session_id)
          : null;
        session = await startPreparedWorkSession({
          assigneeAgentId: agent.agentId,
          taskId: task.id,
          providerId,
          title,
          workspace,
          idempotencyKey: startupIdempotencyKey,
          sourceSessionId: sourceLogical?.logicalSessionId,
          dispatchInitialTurn: !createOnly,
          ...(!createOnly && { initialPrompt: prompt })
        });
      } catch (error) {
        if (!store.getTask(task.id)?.current_session_id) store.setTaskCreationState(task.id, "failed", error.code ?? "START_FAILED");
        throw error;
      }
      return {
        taskId: task.id,
        sessionId: session.id,
        sessionName: session.title,
        agentId: agent.agentId,
        agentName: agent.name,
        instructionId: store.listAgentTasksForSession?.(session.id)
          ?.find(operation => operation.source?.type === "session-initialization")?.taskId ?? null,
        reused: false
      };
    },
    removeStaleRegistration: ({ repositoryId, mainPath, worktreeId }) => gitWorkspaces.removeStaleWorktreeRegistration({
      repositoryId, workingDirectory: mainPath, sourceWorktreeId: worktreeId
    }),
    removeWorktree: ({ repositoryId, mainPath, worktreeId, ignoreLogicalSessionIds }) => gitWorkspaces.removeWorktreeForProject({
      repositoryId,
      workingDirectory: mainPath,
      sourceWorktreeId: worktreeId,
      ignoreLogicalSessionIds,
      deleteBranch: true,
      safeOnly: true
    }),
    isSessionActive: sessionHasActiveRun,
    onDeletionFailure: (failure) => {
      console.error(`[worktree-delete] failed ${JSON.stringify(failure)}`);
    },
    onEvent: publishIntegrationEvent
  });
  return { projectWorktreeIntegrationService, worktreeIntegrationJobService };
}
