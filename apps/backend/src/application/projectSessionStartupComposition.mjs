import { providerToolSchemaCapabilities } from "../agent-provider/toolSchemaCapabilities.mjs";
import { issueStartupGateway, associateStartupGateway, bindStartupGateway, revokeStartupGateway } from "./startupGatewayAttachment.mjs";
import {isWorkspaceOutcomeUnknown,workspaceOutcomeUnknown} from "./projectWorkspaceOutcome.mjs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { ProjectSessionStartupCoordinator } from "./projectSessionStartupCoordinator.mjs";
import { ManagedSandboxStartupCoordinator } from "./managedSandboxStartupCoordinator.mjs";
import { ProjectSessionStartApplicationService } from "./projectSessionStartApplicationService.mjs";
import { WorktreeStartupPreparer } from "./worktreeStartupPreparer.mjs";
import { ProviderWorkspaceBindingService } from "../agent-provider/providerWorkspaceBindingService.mjs";
import { AGENT_PROVIDER_CAPABILITIES } from "../agent-provider/contracts.mjs";
import { ProviderProjectSessionPort } from "../agent-provider/providerProjectSessionPort.mjs";
import { taskExecutionPrompt } from "./taskAcceptance.mjs";
import { measureStartup } from "../utils/startupTiming.mjs";

// One startup composition for managed Worktree and sandbox execution. The
// Provider port returns proofs; only the coordinator commits readiness.
export function createProjectSessionStartupComposition({
  store, readDataRoot, projectService, agentProviderRegistry, sessionApplicationService,
  forkContextForTask, prepareConversationForkWorkspace, ensureTaskWorkspace,
  createProviderProjectSession, requiredWorkspaceInstructionSources, knownGlobalInstructionSources,
  admitReliableSessionMessage, repositoryApplicationService, gitWorkspaces,
  projectCodeApplicationService, resolveSessionProviderId, emitEvent, taskDeletionService
}) {
  async function admitInitialTurn({ session, taskId, initialPrompt, startupOperationId }) {
    const initialMessageId = `startup-initial:${createHash("sha256")
      .update(String(startupOperationId ?? session.id))
      .digest("hex")
      .slice(0, 32)}`;
    try {
      await admitReliableSessionMessage(
        session.id,
        initialPrompt ?? taskExecutionPrompt(await projectService.getTask(taskId)),
        {
          type: "session-initialization",
          origin: initialPrompt ? "project-session-start" : "task-start",
          messageId: initialMessageId,
          deliveryId: `delivery:${initialMessageId}`
        }
      );
    } catch (error) {
      if (isWorkspaceOutcomeUnknown(error)) throw error;
      error.code = "START_INITIAL_TURN_FAILED";
      error.stage = "initial_turn";
      console.error(`[task-start] initial prompt enqueue failed session=${session.id}: ${error.message}`);
      throw error;
    }
  }
  const startupWorktreePreparer = new WorktreeStartupPreparer({
    store,
    ensureWorkspace: async (input) => {
      if (input.task.parent_task_id) return ensureTaskWorkspace(input);
      const source = input.sessionContext ? (await input.sessionContext).forkSource : await measureStartup(input.startupTiming, "workspace.resolve-fork-context", () => forkContextForTask(input.task.id));
      return source ? prepareConversationForkWorkspace(source, input.task.id) : ensureTaskWorkspace(input);
    }
  });
  const providerWorkspaceBindingService = new ProviderWorkspaceBindingService({
    registry: agentProviderRegistry
  });
  const providerProjectSessionPort = new ProviderProjectSessionPort({
    workspaceBinding: providerWorkspaceBindingService,
    runtimeWarmupFor(providerId) {
      const capability = AGENT_PROVIDER_CAPABILITIES.SESSION_RUNTIME_WARMUP;
      if (!agentProviderRegistry.supports(providerId, capability)) return null;
      return async input => {
        const defaults = await sessionApplicationService.resolveCreationDefaults(providerId, input);
        if (defaults.providerId !== providerId) return null;
        return agentProviderRegistry.invoke(providerId, capability, defaults.input);
      };
    },
    prepareSessionContext: async ({ taskId, assigneeAgentId, projectId, taskTitle, startupTiming }) => {
      const [task, agent, forkSource] = await Promise.all([
        projectId && taskTitle ? { project_id: projectId, title: taskTitle } : projectService.getTask(taskId),
        store.getAgent(assigneeAgentId),
        measureStartup(startupTiming, "session.resolve-fork-context", () => forkContextForTask(taskId))
      ]);
      return { task, agent, forkSource };
    },
    createSession: async input => {
      const { taskId, assigneeAgentId, providerId, title, model, reasoningLevel, workspace, startupTiming } = input;
      const { task, agent, forkSource } = await (input.sessionContext ?? providerProjectSessionPort.prepareSessionContext(input));
      const capability = input.startupOperationId && await providerToolSchemaCapabilities(agentProviderRegistry.get(providerId));
      const ticket = capability?.generatedMcpRefresh ? issueStartupGateway(input.startupOperationId) : null;
      try {
        const session = await createProviderProjectSession({
          startupGatewayTicket: ticket, reservedSessionId: input.reservedSessionId,
          assigneeAgentId,
          assigneeName: agent?.name,
          taskId,
          taskTitle: task.title,
          projectId: task.project_id,
          providerId,
          title,
          model,
          reasoningLevel,
          forkSource,
          runtimeWarmup: input.runtimeWarmup,
          ...(startupTiming ? { startupTiming } : {}),
          workingDirectory: workspace.canonicalExecutionPath ?? workspace.canonicalWorktreePath,
          autoUniqueTitle: true,
          deferInitialPromptUntilBound: true,
          deferToolHostFinalization: true
        });
        if (ticket) associateStartupGateway(ticket, session.id);
        return session;
      } catch (error) {
        if (ticket) revokeStartupGateway(input.startupOperationId, ticket);
        throw error;
      }
    },
    activateSession: async ({
      session, taskId, assigneeAgentId, workingDirectory, dispatchInitialTurn,
      initialPrompt, startupOperationId, activationProof, startupTiming
    }) => {
      if (dispatchInitialTurn && activationProof) {
        await admitInitialTurn({ session, taskId, initialPrompt, startupOperationId });
        return activationProof;
      }
      try {
        const current = (await store.getSession(session.id));
        const logical = (await store.getLogicalSessionByLegacySessionId(session.id));
        const activeBinding = logical?.activeBinding;
        const actualCwdValue = current?.external?.cwd ?? activeBinding?.boundCwd;
        const expectedWorkingDirectory = workingDirectory ?? activationProof?.canonicalWorkingDirectory;
        if (typeof actualCwdValue !== "string" || !actualCwdValue.trim()
          || typeof expectedWorkingDirectory !== "string" || !expectedWorkingDirectory.trim()) {
          const error = new Error("Provider Session activation omitted its working-directory proof.");
          error.code = "START_PROVIDER_BINDING_FAILED";
          throw error;
        }
        const actualCwd = resolve(actualCwdValue);
        const expectedCwd = resolve(expectedWorkingDirectory);
        if (!activeBinding?.providerSessionId || actualCwd !== expectedCwd) {
          const error = new Error("Provider Session activation did not prove its route in the bound ExecutionSpace.");
          error.code = "START_PROVIDER_BINDING_FAILED";
          throw error;
        }
        const instructionSources = [
          ...await requiredWorkspaceInstructionSources(expectedCwd),
          ...await knownGlobalInstructionSources()
        ].sort();
        const proof = {
          providerResourceId: activeBinding.providerSessionId,
          canonicalWorkingDirectory: actualCwd,
          toolContractHash: null,
          instructionSourcesHash: createHash("sha256").update(JSON.stringify(instructionSources)).digest("hex")
        };
        if (dispatchInitialTurn === true) {
          await admitInitialTurn({session, taskId, initialPrompt, startupOperationId});
        }
        return proof;
      } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
        if (error?.code !== "START_INITIAL_TURN_FAILED") {
          error.code = "START_PROVIDER_BINDING_FAILED";
          error.stage = "provider_activation";
          console.error(`[task-start] provider activation failed session=${session.id}: ${error.message}`);
        }
        throw error;
      }
    },
    sessionReady: async ({ startupOperationId, session, providerBindingId, taskId }) => {
      const logical = await store.getLogicalSessionByLegacySessionId(session.id);
      if (!providerBindingId || logical?.activeBinding?.bindingId !== providerBindingId) {
        throw Object.assign(new Error(`Tool attachment lost the active route for ${session.id} (${startupOperationId}).`),
          { code: "STARTUP_GATEWAY_ROUTE_CHANGED" });
      }
      if (bindStartupGateway(startupOperationId, session.id, providerBindingId)) return;
      void sessionApplicationService.resumeSession(session.id, {
        source: "task-start", purpose: "session-create-finalization", taskId, sessionKind: "worker"
      }).catch(error => console.warn("[task-start] Tool refresh failed", session.id, error.code, error.message));
    },
    compensateSession: async ({ sessionId, reservedSessionId, startupOperationId, errorCode }) => {
      revokeStartupGateway(startupOperationId);
      try {
        if (reservedSessionId && sessionId === reservedSessionId) {
          await sessionApplicationService.compensateStartupSession(sessionId, {reservedSessionId, reason:errorCode});
          return;
        }
        await sessionApplicationService.deleteSession(sessionId, {
          source: "project-session-start-compensation",
          reason: errorCode
        });
      } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
        await store.recordStartupSessionCompensationFailure(sessionId);
        throw error;
      }
    }
  });
  const projectSessionStartupCoordinator = new ProjectSessionStartupCoordinator({
    store,
    authorizeStart: (command) => projectSessionStartApplicationService.authorize(command),
    prepareWorktree: (input) => startupWorktreePreparer.prepare(input),
    inspectWorktree: (input) => startupWorktreePreparer.inspect(input),
    providerProjectSessionPort,
    requestFailedChildCleanup: taskDeletionService && (op => taskDeletionService.requestFailedStartupCleanup(op)),
    compensateWorktree: async ({ operation, allocation }) => {
      const inventory = (await store.getGitWorktree(allocation.worktreeId, allocation.repositoryId));
      if (!inventory || inventory.repositoryId !== allocation.repositoryId
        || resolve(inventory.canonicalPath || inventory.path) !== resolve(allocation.canonicalWorktreePath)) {
        return { manualRequired: true, removed: false };
      }
      const repository = await repositoryApplicationService.requireRepository(allocation.repositoryId);
      try {
        const task = operation.task_id && await store.getTask(operation.task_id);
        const initialBranch = task?.parent_task_id && operation.initial_turn_state !== "accepted" &&
          allocation.createdByStartupOperationId === operation.startup_operation_id && allocation.reused === false
          ? allocation : null;
        await gitWorkspaces.removeWorktreeForRepository({
          repositoryId: allocation.repositoryId,
          workingDirectory: repository.mainPath,
          sourceWorktreeId: allocation.worktreeId,
          ignoreLogicalSessionIds: operation.logical_session_id ? [operation.logical_session_id] : [],
          safeOnly: true,
          deleteBranch: true
        }, initialBranch);
        return { removed: true, manualRequired: false };
      } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
        if (["UNCOMMITTED_CHANGES", "UNMERGED_WORKTREE_CONFIRMATION_REQUIRED"].includes(error?.code)) {
          return { removed: false, dirty: error.code === "UNCOMMITTED_CHANGES", manualRequired: true };
        }
        throw error;
      }
    },
    onChanged: (type, payload) => emitEvent(type, payload),
    onReady: ({ receipt }) => projectCodeApplicationService.prewarm({ logicalSessionId: receipt.logicalSessionId })
      .then((result) => {
        emitEvent("ProjectCodeIndexPrewarmChanged", { status: result.status, worktreeId: result.worktreeId,
          logicalSessionId: result.logicalSessionId, durationMs: result.durationMs, indexHit: result.indexHit });
        console.info(`[repository-code-prewarm] ${JSON.stringify({ status: result.status, worktreeId: result.worktreeId,
          durationMs: result.durationMs, snapshotMs: result.snapshotMs, indexMs: result.indexMs, indexHit: result.indexHit })}`);
      })
      .catch((error) => {
        emitEvent("ProjectCodeIndexPrewarmChanged", { status: "failed", worktreeId: receipt.worktreeId,
          logicalSessionId: receipt.logicalSessionId, errorCode: error?.code ?? "PROJECT_CODE_PREWARM_FAILED" });
        console.warn(`[repository-code-prewarm] ${JSON.stringify({ status: "failed", worktreeId: receipt.worktreeId,
          errorCode: error?.code ?? "PROJECT_CODE_PREWARM_FAILED" })}`);
      })
  });
  const managedSandboxStartupCoordinator = new ManagedSandboxStartupCoordinator({
    store,
    providerProjectSessionPort,
    root: () => join(readDataRoot(), "execution-spaces"),
    onChanged: (type, payload) => emitEvent(type, payload)
  });
  const projectSessionStartApplicationService = new ProjectSessionStartApplicationService({
    store,
    coordinator: projectSessionStartupCoordinator,
    managedSandboxCoordinator: managedSandboxStartupCoordinator,
    providerRegistry: agentProviderRegistry,
    resolveProviderId: resolveSessionProviderId
  });
  return { projectSessionStartupCoordinator, projectSessionStartApplicationService };
}
