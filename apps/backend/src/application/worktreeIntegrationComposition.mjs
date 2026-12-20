import { reconcileIntegrationMergeEffect } from "../runtime/integrationMergeRecovery.mjs";
import { creationSelection } from "../utils/newSessionDefaults.mjs";
import { RepositoryBranches } from "../runtime/repositoryBranches.mjs";
import { assertGitBindingCurrent, gitTargetError, maintenancePath } from "../runtime/projectGitTarget.mjs";
import { readMergeText } from "../runtime/untrackedMergeDecision.mjs";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { createMarkdownArtifactDecision } from "./markdownCommitPolicyService.mjs";
import { RepositoryWorktreeIntegrationService } from "./repositoryWorktreeIntegrationService.mjs";
import { WorktreeIntegrationJobService } from "./worktreeIntegrationJobService.mjs";
import { integrationTrackingTargets } from "./worktreeIntegrationGraph.mjs";
import {isWorkspaceOutcomeUnknown} from "./projectWorkspaceOutcome.mjs";
import { generatedEntityTitle } from "../domain/entityTitlePolicy.mjs";
import { sessionHasActiveRun } from "../utils/sessionPresentation.mjs";

async function providerIdForSourceTask(store, registry, task) {
  const session = task?.current_session_id ? await store.getSession(task.current_session_id) : null;
  const identity = session?.external?.provider ?? session?.providerId ?? session?.provider ?? null;
  return (identity && registry.resolveId?.(identity)) ?? registry.defaultProviderId;
}

async function conflictAgentContext(store, plan, item) {
  const context = await store.readConflictResolutionAgentContext([
    item, ...(plan.items ?? []).filter(candidate => candidate.worktreeId !== item.worktreeId)
  ]);
  if (context) return context;
  // An explicitly selected local branch need not have a Task or Session.
  // Use only the reviewed destination project's own available primary Agent.
  const binding = plan.projectGitBinding;
  if (!binding || !plan.orchestration?.requestedWorktreeIds?.includes(item.worktreeId)
    || await store.getWorktreeProjectId(item.worktreeId) !== null) return null;
  const project = await store.getProject(binding.projectId);
  if (!project?.primaryAgentId || !project.contributorAgentIds?.includes(project.primaryAgentId)) return null;
  const agent = await store.getAgent(project.primaryAgentId);
  return agent?.status === "available" ? { project, agent } : null;
}

function isDeletedTask(task) {
  return task?.deletion_status === "deleted" || task?.deletionStatus === "deleted";
}

function isDeletedSession(session) {
  return session?.status === "deleted" || session?.deletion_status === "deleted"
    || session?.deletionStatus === "deleted" || Boolean(session?.deleted_at ?? session?.deletedAt);
}

// Repository-level integration wiring, including explicit conflict Session launch.
// Both services share the host's Store and Git services; no runtime is started here.
export function createWorktreeIntegrationServices({
  store, settings = () => ({}), repositoryApplicationService, gitWorkspaces, gitHubPushes, gitCommitProtection,
  projectService, artifactService, agentProviderRegistry, startPreparedProjectSession,
  admitReliableSessionMessage, reclaimConflictTask, stopConflictTask, emitEvent, presentTaskForClient,
  authorizeAutomaticFollow
}) {
  const applyArtifactDecision = createMarkdownArtifactDecision({store,gitWorkspaces,artifactService,
    resolveOwner:async input=>(await store.readCommitPolicyArtifactBinding(input.item)),
    trackingTargets:async(input,path)=>integrationTrackingTargets(await store.getWorktreeIntegrationJob(input.jobId),path)});
  const repositoryWorktreeIntegrationService = new RepositoryWorktreeIntegrationService({
    store,
    inspectRepository: async (repositoryId, options = {}) => {
      const path = options.projectGitBinding ? await maintenancePath(store, options.projectGitBinding)
        : (await repositoryApplicationService.requireRepository(repositoryId)).mainPath;
      return gitWorkspaces.integrationInspectionForRepository(path, repositoryId, {
        reason: "integration_status",
        ...options
      });
    },
    mergeWorktree: ({ repositoryId, mainPath, worktreeId, projectGitBinding }) => gitWorkspaces.mergeWorktreeIntoMainForRepository({
      repositoryId,
      ...(projectGitBinding ? { projectId: projectGitBinding.projectId, projectGitBinding } : {}),
      workingDirectory: mainPath,
      sourceWorktreeId: worktreeId,
      synchronizeSource: false
    }),
    createConflictWorkspace: async ({ repositoryId, runId, projectGitBinding }) => {
      const path = projectGitBinding ? await maintenancePath(store, projectGitBinding)
        : (await repositoryApplicationService.requireRepository(repositoryId)).mainPath;
      await assertGitBindingCurrent(store, projectGitBinding);
      return gitWorkspaces.createIntegrationWorktreeForRepository({
        repositoryId,
        workingDirectory: path,
        ...(projectGitBinding ? { projectGitBinding, targetWorktreeId: projectGitBinding.worktreeId, targetPath: path } : {}),
        runId
      });
    },
    createAndLaunchConflictTask: async ({
      project, repositoryId, agent, workspace, title, prompt,
      integrationRunId, sourceSessionId
    }) => {
      const task = await projectService.createTask({
        projectId: project.id,
        title,
        priority: "high",
        mainAgentId: agent.agentId
      }, { creationPending: true, processingSource: "worktree_management", processingJobId: integrationRunId });
      let session;
      try {
        session = await startPreparedProjectSession({
          assigneeAgentId: agent.agentId,
          taskId: task.id,
          providerId: creationSelection(settings().newSessionDefaults, "temporaryProcessing").providerId ?? agentProviderRegistry.defaultProviderId,
          title,
          workspace,
          idempotencyKey: `integration-conflict:${integrationRunId}:start`,
          sourceSessionId
        });
      } catch (error) {
        if(isWorkspaceOutcomeUnknown(error))throw error;
        if (!(await store.getTask(task.id))?.current_session_id) (await store.setTaskCreationState(task.id, "failed", error.code ?? "START_FAILED"));
        throw error;
      }
      const finalized = (await store.finalizeConflictResolutionLaunch({
        sessionId: session.id,
        taskId: task.id,
        projectId: project.id,
        agentId: agent.agentId,
        integrationRunId
      }));
      emitEvent("TaskChanged", {
        action: "integration-conflict-resolution-started",
        entity: (await store.getTask(task.id))
      });
      return {
        task: await presentTaskForClient(finalized.task),
        session: finalized.session
      };
    },
    isSessionActive: sessionHasActiveRun,
    presentTask: presentTaskForClient,
    onEvent: emitEvent
  });
  const worktreeIntegrationJobService = new WorktreeIntegrationJobService({
    store,
    authorizeAutomaticFollow,
    repositoryBranches: new RepositoryBranches({ store, gitWorkspaces }),
    inspectGitHubPushStatus: (input) => gitHubPushes.branchStatus(input),
    recoverGitOperation: (input) => gitWorkspaces.recoverGitOperation(input),
    inspectRepositorySummary: async (repositoryId, options = {}) => {
      const path = options.projectGitBinding ? await maintenancePath(store, options.projectGitBinding)
        : await store.resolveWorkspacePath(repositoryId);
      if (!path) {
        const error = new Error("The repository main checkout is unavailable.");
        error.code = "REPOSITORY_MAIN_UNAVAILABLE";
        throw error;
      }
      return gitWorkspaces.managementInspectionForRepository(path, repositoryId, options);
    },
    inspectRepository: async (repositoryId, options = {}) => {
      const path = options.projectGitBinding ? await maintenancePath(store, options.projectGitBinding)
        : await store.resolveWorkspacePath(repositoryId);
      if (!path) {
        const error = new Error("The repository main checkout is unavailable.");
        error.code = "REPOSITORY_MAIN_UNAVAILABLE";
        throw error;
      }
      return gitWorkspaces.integrationInspectionForRepository(path, repositoryId, options);
    },
    inspectCommitProtection: (path) => gitCommitProtection.inspect(path),
    assertRepositoryWritable:(repositoryId, trees) => gitWorkspaces.assertDirectCommitAvailable(repositoryId, trees),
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
      prepare: () => gitCommitProtection.resolve(input.path, {
        decision: input.protectionDecision,
        neverRemind: input.neverRemindPrivateFiles === true
      })
    }),
    reconcileMergeEffect: input => reconcileIntegrationMergeEffect(gitWorkspaces, input),
    readMergeText:(review,name)=>readMergeText(gitWorkspaces,review,name),
    mergeSource: (input) => gitWorkspaces.mergeIntegrationSource(input),
    abortMerge: (input) => gitWorkspaces.abortIntegrationMerge(input),
    captureRollbackBaseline: input => gitWorkspaces.captureRollbackBaseline(input),
    inspectRollbackTarget: input => gitWorkspaces.inspectIntegrationRollbackTarget(input),
    rollbackTarget: input => gitWorkspaces.rollbackIntegrationTarget(input),
    verifySyncResult: async input => {
      try {
        const tree=await gitWorkspaces.inspectSyncWorktree({...input,allowResume:false});
        if(tree.branchName!==input.item.branchName || tree.operationState || tree.dirty) return null;
        for(const head of [input.targetHead,input.item.commitHead ?? input.item.sourceHeadBefore]){
          if(!head || !await gitWorkspaces.gitSucceeds(tree.path,["merge-base","--is-ancestor",head,tree.headOid]))return null;
        }
        return tree.headOid;
      } catch { return null; }
    },
    abortSyncSource: input => gitWorkspaces.abortSyncSource(input),
    rebaseSource: (input) => gitWorkspaces.rebaseIntegrationSource(input),
    inspectSyncWorktree: input => gitWorkspaces.inspectSyncWorktree(input),
    fastForwardSource: (input) => gitWorkspaces.fastForwardIntegrationSource(input),
    prepareConvergence: (input) => gitWorkspaces.createConvergenceWorktreeForRepository(input),
    cleanupConvergence: (input) => gitWorkspaces.removeConvergenceWorktreeForRepository(input),
    allocateConflictSessionWorkspace: job => {
      const recorded = job.audit?.find(entry => entry.event === "conflict_workspace_created");
      if (recorded) {
        // Session startup verifies the recorded inventory identity. Git checks for
        // a clean scratch branch belong to execution and may safely fail later.
        return { worktreeId: recorded.worktreeId, branchName: recorded.branchName, path: recorded.worktreePath };
      }
      return gitWorkspaces.createIntegrationWorktreeForRepository({
        repositoryId: job.repositoryId, workingDirectory: job.plan.mainPath, runId: job.id,
        targetPath: job.plan.mainPath, targetWorktreeId: job.plan.mainWorktreeId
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
    inspectLegacyConflict: input => gitWorkspaces.inspectLegacyConflict(input),
    prepareConflictResolution: (input) => gitWorkspaces.prepareIntegrationConflictResolutionForRepository({
      repositoryId: input.repositoryId,
      workingDirectory: input.mainPath,
      targetPath: input.mainPath,
      targetWorktreeId: input.targetWorktreeId,
      sourceHead: input.sourceHead,
      recoveredConflictBaseline:input.recoveredConflictBaseline, conflictFiles:input.conflictFiles,
      targetBranchName:input.targetBranchName, expectedMainHead: input.expectedMainHead,
      jobId: input.jobId
    }),
    reclaimConflictTask, stopConflictTask,
    inspectConflictResolution: (input) => gitWorkspaces.inspectIntegrationConflictResolutionForRepository(input),
    containsMergeHeads: async (target, heads) => {
      for (const head of heads) {
        if (!await gitWorkspaces.gitSucceeds(target.path, ["merge-base", "--is-ancestor", head, target.headOid])) return false;
      }
      return true;
    },
    inspectMainIntegrationCompletion: (input) => gitWorkspaces.inspectMainIntegrationCompletion(input),
    launchConflictResolution: async ({ job, item, workspace, sourceHead, expectedMainHead,
      remainingSources, continuation = false, createOnly = false }) => {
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
      const existingAutomation = job.conflictAutomation ?? null;
      const recordedTask = existingAutomation?.taskId
        ? (await store.getTask(existingAutomation.taskId))
        : null;
      const recordedSession = existingAutomation?.sessionId
        ? (await store.getSession(existingAutomation.sessionId))
        : null;
      const recordedPlanWasDeleted = isDeletedTask(recordedTask) || isDeletedSession(recordedSession);
      const planTasks = recordedTask && !recordedPlanWasDeleted ? [recordedTask]
        : (await store.listTasks()).filter(candidate => candidate.processing_job_id === job.id && planGeneration(candidate) !== null);
      const legacyPlanTask = existingAutomation?.taskId ? null : planTasks
        .filter((candidate) => !isDeletedTask(candidate))
        .sort((left, right) => String(left.created_at ?? "").localeCompare(String(right.created_at ?? "")))[0] ?? null;
      const existingTask = existingAutomation?.taskId && !recordedPlanWasDeleted
        ? recordedTask
        : legacyPlanTask;
      const existingSessionId = existingAutomation?.sessionId ?? existingTask?.current_session_id ?? null;
      const existingSessionCandidate = existingSessionId === existingAutomation?.sessionId
        ? recordedSession : existingSessionId ? (await store.getSession(existingSessionId)) : null;
      const existingSession = isDeletedSession(existingSessionCandidate) ? null : existingSessionCandidate;
      const existingAgent = existingAutomation?.agentId
        ? (await store.getAgent(existingAutomation.agentId))
        : (existingTask?.main_agent_id ? (await store.getAgent(existingTask.main_agent_id)) : null);
      const hasRecordedPlanSession = !recordedPlanWasDeleted && Boolean(existingAutomation?.taskId
        || existingAutomation?.sessionId || legacyPlanTask);
      const hasExistingPlanSession = Boolean(existingTask && existingSession && existingAgent);
      const startupKeyFor = task => {
        const generation = planGeneration(task);
        return `integration-plan:${job.id}:start${generation ? `:replacement-${generation}` : ""}`;
      };
      const recoverableStartup = existingTask && !existingSession && existingAgent
        ? await store.readRecoverableIntegrationStartup(existingTask.id, startupKeyFor(existingTask))
        : null;
      const resumeUnstarted = existingTask && existingAgent && !existingSessionId && !recoverableStartup
        && planGeneration(existingTask) !== null && await store.canResumeUnstartedIntegrationTask(existingTask.id);
      if (!hasExistingPlanSession && (continuation || (hasRecordedPlanSession && !recoverableStartup && !resumeUnstarted))) {
        const error = new Error(
          "The integration plan's conflict Task or Session is no longer available. Restore that plan Session or generate a fresh plan; Corptie will not create a duplicate Task."
        );
        error.code = "CONFLICT_PLAN_SESSION_UNAVAILABLE";
        throw error;
      }
      const context = hasExistingPlanSession
        ? null
        : await conflictAgentContext(store, job.plan, item);
      if (!hasExistingPlanSession && !recoverableStartup && !context) {
        const error = new Error(
          "No Agent is available for conflict resolution. Check the plan's assigned Tasks and the target project's primary Agent."
        );
        error.code = "CONFLICT_AGENT_UNAVAILABLE";
        throw error;
      }
      if (resumeUnstarted && (existingTask.project_id !== context.project.id || existingTask.main_agent_id !== context.agent.agentId)) {
        throw Object.assign(new Error("Conflict Task ownership has changed."), { code: "CONFLICT_PLAN_SESSION_UNAVAILABLE" });
      }
      const sourceTask = context?.sourceTask ?? existingTask;
      const project = hasExistingPlanSession || recoverableStartup
        ? (await store.getProject(existingTask.project_id))
        : context.project;
      if (job.plan.projectGitBinding && job.plan.projectGitBinding.projectId !== project.id) {
        throw gitTargetError("PROJECT_GIT_SCOPE_MISMATCH");
      }
      await assertGitBindingCurrent(store, job.plan.projectGitBinding);
      const agent = existingAgent ?? context.agent;
      const nextPlanGeneration = planTasks.reduce((latest, candidate) => Math.max(latest, planGeneration(candidate)), 0) + 1;
      const replacementSuffix = recordedPlanWasDeleted ? `:replacement-${nextPlanGeneration}` : "";
      const planTaskId = `${basePlanTaskId}${replacementSuffix}`;
      const startupIdempotencyKey = existingTask ? startupKeyFor(existingTask) : `integration-plan:${job.id}:start${replacementSuffix}`;
      const branchLabel = item.branchName ?? item.worktreeId;
      const title = generatedEntityTitle(`合并冲突处理-${planLabel}`);
      const conflictFiles = item.conflictFiles.length > 0 ? item.conflictFiles.join(", ") : "请通过 Git 状态确认";
      const target = job.plan.targetBranchName ?? job.plan.items.find(entry => entry.isMain)?.branchName ?? "集成目标";
      // Git already checked the conflicting source. Check any subsequent
      // sources before granting the same local update to the Session.
      if (remainingSources && !continuation) {
        for (const source of remainingSources) {
          if (source.worktreeId === item.worktreeId) continue;
          const head = source.commitHead ?? source.sourceHeadBefore;
          await gitWorkspaces.assertCommitHasNoMainLinkedAgentConfiguration(source.path, job.plan.mainPath, head);
          try {
            await gitWorkspaces.assertIntegrationTreePolicy(job.plan.mainPath, head, expectedMainHead);
          } catch (error) {
            if (error.code === "GIT_ARTIFACT_POLICY_REJECTED") error.policySourceId = source.worktreeId;
            throw error;
          }
        }
      }
      const prompt = [
        `合并作业 ${job.id}。目标项目「${project.name ?? project.id}」，目标分支 ${target}，基线 ${expectedMainHead}。`,
        `目标工作树：${job.plan.executionPath ?? job.plan.mainPath}`,
        `专用 Integration Worktree：${workspace.path}`,
        ...(remainingSources ? [
          continuation ? "上次交付仍有遗漏。保留已完成的合并，若有本批未完成的 Git 合并，先接着解决当前冲突，再完成所有剩余来源。" : "一次处理以下全部剩余来源，直到合入本地目标分支。已合入的来源无需处理。",
          ...remainingSources.map(source => `- ${source.branchName ?? source.worktreeId} @ ${source.commitHead ?? source.sourceHeadBefore}`),
          "仅合并上述固定提交，不使用分支后续新增的改动。在专用工作树中完成合并，自行解决所有冲突。",
          `本作业已授权你更新本地 ${target}。验证通过后确认目标路径、分支和基线仍匹配且工作树干净，用 git -C <目标工作树> merge --no-autostash --ff-only <解决提交> 一次合入。已包含该提交则无需重复。`,
          "若目标有本地修改或当前工具不能写入目标，保留干净的解决提交交由原作业合入。目标身份或基线不符时不要强行更新。"
        ] : [
          `仅在专用工作树中将 ${branchLabel} 的提交 ${sourceHead} 合入基线，提交解决结果。由原作业更新本步目标，勿改其他工作树。`
        ]),
        `首次冲突文件：${conflictFiles}。保留双方语义，不得直接全选 ours 或 theirs。仅当产品行为确实互斥且无法判断时结构化提问，或将清单步骤标为 blocked，原因以“需要用户决定：”开头。收到回答后继续原步骤。`,
        "所有冲突处理完后，按仓库约定和验证预算集中验证一次。仅验证解决冲突改动的逻辑及直接影响，优先增量、针对性测试。沿用未受影响的自测，不逐分支重测，不默认全量构建、跑全套测试或打包。",
        "查看原始诊断，修复本次引入的问题，只重跑失败或受影响的检查。历史问题须给出依据。阻断必要验证时将清单步骤标为 blocked 并说明原因，不能宣告完成。",
        "提交前遵守文档授权和配置保护规则。交付前核对所有指定提交均已包含、无未合并文件或遗留冲突标记、专用工作树干净。报告解决提交、目标状态和验证结果。保护已有修改，禁止强制覆盖、推送远端或删除来源分支及工作树。"
      ].join("\n");
      if (recoverableStartup) {
        const recoveredSession = await startPreparedProjectSession({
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
        const previousInstruction = ((await store.listAgentTasksForSession?.(existingSession.id)) ?? [])
          .filter(operation => ["session-initialization", "worktree-integration"].includes(operation.source?.type)).at(-1);
        const previousDelivery = previousInstruction?.source?.deliveryId
          ? (await store.getMessageDelivery?.(previousInstruction.source.deliveryId)) : null;
        if (previousDelivery?.status === "failed" && !previousDelivery.providerTurnId && !previousDelivery.providerAcknowledgedAt) {
          throw Object.assign(new Error("The previous conflict instruction was not acknowledged by the Provider. Verify its result before starting another attempt."), {
            code: "CONFLICT_DELIVERY_RECEIPT_MISSING"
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
        if (!continuation) await projectService.updateTask(existingTask.id, {
          title,
          lifecycleState: "in_progress",
          mainAgentId: agent.agentId
        });
        const continuationIdentity = createHash("sha256").update([
          job.id, item.worktreeId, sourceHead, expectedMainHead,
          ...(continuation ? ["remaining", ...remainingSources.map(source => source.worktreeId)] : []),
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
      const sourceSessionId = await store.readIntegrationProjectChatAuthority(project.id);
      const task = resumeUnstarted ? existingTask : await projectService.createTask({
        id: planTaskId,
        projectId: project.id,
        title,
        autoTitleEnabled: false,
        priority: "high",
        mainAgentId: agent.agentId
      }, { creationPending: true, processingSource: /^child-delivery:(.+):merge:([a-f0-9]+)$/.test(job.idempotencyKey ?? "")
        ? "child_reclamation" : "worktree_management", processingJobId: job.id });
      let session;
      try {
        const providerId = creationSelection(settings().newSessionDefaults, "temporaryProcessing").providerId
          ?? await providerIdForSourceTask(store, agentProviderRegistry, sourceTask);
        session = await startPreparedProjectSession({
          assigneeAgentId: agent.agentId,
          taskId: task.id,
          providerId,
          title,
          workspace,
          idempotencyKey: startupIdempotencyKey,
          sourceSessionId,
          dispatchInitialTurn: !createOnly,
          ...(!createOnly && { initialPrompt: prompt })
        });
      } catch (error) {
        if(isWorkspaceOutcomeUnknown(error))throw error;
        if (!(await store.getTask(task.id))?.current_session_id) (await store.setTaskCreationState(task.id, "failed", error.code ?? "START_FAILED"));
        throw error;
      }
      return {
        taskId: task.id,
        sessionId: session.id,
        sessionName: session.title,
        agentId: agent.agentId,
        agentName: agent.name,
        instructionId: (await store.listAgentTasksForSession?.(session.id))
          ?.find(operation => operation.source?.type === "session-initialization")?.taskId ?? null,
        reused: false
      };
    },
    removeStaleRegistration: ({ repositoryId, mainPath, worktreeId, projectGitBinding }) => gitWorkspaces.removeStaleWorktreeRegistration({
      repositoryId, workingDirectory: mainPath, sourceWorktreeId: worktreeId,
      ...(projectGitBinding ? { projectGitBinding } : {})
    }),
    removeWorktree: ({ repositoryId, mainPath, worktreeId, ignoreLogicalSessionIds, projectGitBinding }) => gitWorkspaces.removeWorktreeForRepository({
      repositoryId,
      ...(projectGitBinding ? { projectGitBinding } : {}),
      workingDirectory: mainPath,
      sourceWorktreeId: worktreeId,
      ignoreLogicalSessionIds,
      requireArchivedSessions: true,
      deleteBranch: true,
      safeOnly: true
    }),
    isSessionActive: sessionHasActiveRun,
    onDeletionFailure: (failure) => {
      console.error(`[worktree-delete] failed ${JSON.stringify(failure)}`);
    },
    onEvent: emitEvent
  });
  gitWorkspaces.integrationExecutionOwner = tree => worktreeIntegrationJobService.executionOwner(tree);
  return { repositoryWorktreeIntegrationService, worktreeIntegrationJobService };
}
