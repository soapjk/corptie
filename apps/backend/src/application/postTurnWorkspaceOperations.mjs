import {isWorkspaceOutcomeUnknown} from "./projectWorkspaceOutcome.mjs";
import { logError } from "../utils/errorDiagnostics.mjs";
import { sessionHasActiveRun } from "../utils/sessionPresentation.mjs";

// Post-turn orchestration keeps workspace and Provider transitions distinct.
// Failures are published without escaping asynchronous lifecycle callbacks.
export function createPostTurnWorkspaceOperations({
  store, workspaceTransitionRuntimeForLogicalSession, sessionBindingRepository,
  sessionProviderSwitchCoordinator, workspaceContinuationCoordinator,
  emitEvent
}) {
  const reconcilingWorkspacePaths = new Set();
  async function continuePendingWorkspaceTransition(logical, lastCompletedTurnId) {
    const transition = logical
      ? (await store.getPendingWorkspaceTransition(logical.logicalSessionId))
      : null;
    if (!transition || transition.phase !== "waitingForTurn") return null;
    if (transition.transitionKind === "provider") return null;
    return workspaceTransitionRuntimeForLogicalSession(logical).then(({ manager, options }) => (
      manager.continueWorkspaceTransition(transition.transitionId, {
        lastCompletedTurnId,
        ...options
      })
    )).then(result=>result??{status:'completed',transitionId:transition.transitionId}).catch((error) => {
      logError("workspace-transition.complete", error, { transitionId: transition.transitionId, stage: "complete" });
      console.error(`[workspace-transition] failed transition=${transition.transitionId} error=${error.message}`);
      emitEvent("SessionWorkspaceSwitchFailed", {
        logicalSessionId: logical.logicalSessionId,
        sessionId: logical.legacySessionId,
        transitionId: transition.transitionId,
        error: error.message
      }, { sessionId: logical.legacySessionId });
      return {status:isWorkspaceOutcomeUnknown(error)?'outcome_unknown':'failed',transitionId:transition.transitionId,errorCode:error.code??null};
    });
  }

  async function continuePendingProviderSwitch(logical) {
    const transition = logical
      ? (await store.getPendingWorkspaceTransition(logical.logicalSessionId))
      : null;
    if (!transition || transition.phase !== "waitingForTurn") return null;
    if (transition.transitionKind !== "provider") return null;
    const reference = await sessionBindingRepository.resolve(logical.legacySessionId ?? logical.logicalSessionId);
    return sessionProviderSwitchCoordinator.completeProviderSwitch(
      transition.transitionId,
      undefined,
      reference,
      logical
    ).then(result=>result??{status:'completed',transitionId:transition.transitionId}).catch((error) => {
      logError("provider-switch.continue", error, { transitionId: transition.transitionId, stage: "continue" });
      console.error(`[provider-switch] failed transition=${transition.transitionId} error=${error.message}`);
      emitEvent("ProviderSwitchFailed", {
        logicalSessionId: logical.logicalSessionId,
        sessionId: logical.legacySessionId,
        transitionId: transition.transitionId,
        error: error.message
      }, { sessionId: logical.legacySessionId });
      return {status:isWorkspaceOutcomeUnknown(error)?'outcome_unknown':'failed',transitionId:transition.transitionId,errorCode:error.code??null};
    });
  }

  async function enqueueWorkspaceContinuationSafely(transitionId) {
    try {
      return await workspaceContinuationCoordinator.enqueueForTransition(transitionId);
    } catch (error) {
      logError("workspace-continuation.enqueue", error, { transitionId, stage: "enqueue" });
      console.error(`[workspace-continuation] deferred transition=${transitionId} error=${error.message}`);
      emitEvent("WorkspaceContinuationDeferred", {
        transitionId,
        error: error.message
      }, { source: { type: "workspace-continuation" } });
      return null;
    }
  }

  async function reconcileMovedWorkspaceRoutes(worktrees = [], options = {}) {
    for (const worktree of worktrees) {
      if (worktree.availability !== "available") continue;
      for (const logical of (await store.listLogicalSessionsByWorkspaceId(worktree.worktreeId))) {
        const targetCwd = worktree.canonicalPath || worktree.path;
        if (!targetCwd || logical.activeBinding?.boundCwd === targetCwd) continue;
        if (reconcilingWorkspacePaths.has(logical.logicalSessionId)) continue;
        const session = logical.legacySessionId ? (await store.getSession(logical.legacySessionId)) : null;
        if (sessionHasActiveRun(session)) {
          emitEvent("SessionWorkspacePathRebindDeferred", {
            sessionId: logical.legacySessionId,
            logicalSessionId: logical.logicalSessionId,
            providerThreadId: logical.activeThreadId,
            worktreeId: logical.activeWorkspaceId,
            previousCwd: logical.activeBinding?.boundCwd,
            cwd: targetCwd,
            reason: "activeTurn"
          }, { sessionId: logical.legacySessionId });
          continue;
        }
        if (options.verifyProviderIdle) {
          const unsettled = logical.legacySessionId
            ? (await store.listUnsettledSessionTurns(logical.legacySessionId))
            : [];
          if (unsettled.length > 0) continue;
        }
        reconcilingWorkspacePaths.add(logical.logicalSessionId);
        try {
          const runtime = await workspaceTransitionRuntimeForLogicalSession(logical);
          await runtime.manager.reconcileActiveWorkspacePath(
            logical.logicalSessionId,
            runtime.options
          );
        } catch (error) {
          logError("workspace-route.rebind", error, { logicalSessionId: logical.logicalSessionId, stage: "rebind" });
          console.warn(`[workspace-route] path rebind failed logicalSession=${logical.logicalSessionId} error=${error.message}`);
          emitEvent("SessionWorkspacePathRebindFailed", {
            sessionId: logical.legacySessionId,
            logicalSessionId: logical.logicalSessionId,
            providerThreadId: logical.activeThreadId,
            worktreeId: logical.activeWorkspaceId,
            previousCwd: logical.activeBinding?.boundCwd,
            cwd: targetCwd,
            error: error.message
          }, { sessionId: logical.legacySessionId });
        } finally {
          reconcilingWorkspacePaths.delete(logical.logicalSessionId);
        }
      }
    }
  }

  return {
    continuePendingWorkspaceTransition, continuePendingProviderSwitch,
    enqueueWorkspaceContinuationSafely, reconcileMovedWorkspaceRoutes
  };
}
