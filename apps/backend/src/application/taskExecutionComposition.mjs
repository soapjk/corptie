import { isTaskDeletionUser } from "../domain/taskDeletionUser.mjs";
import { isSessionDelivery } from "../domain/childDeliveryActor.mjs";
import { ChildTaskDiscardConfirmationService } from "./childTaskDiscardConfirmationService.mjs";
import { createTaskDeletionBackgroundWork } from "./taskDeletionBackgroundWork.mjs";
import { TaskDeletionService } from "./taskDeletionService.mjs";
import { WorkerSessionExecutionOrchestrator } from "./taskExecutionOrchestrator.mjs";

export function createWorkerSessionExecutionComposition({
  store, inspectWorkerSessionWorktree, removeWorkerSessionDeletionWorktree,
  sessionApplicationService, artifactService, emitEvent,
  projectService, sessionRuntimeReleaseService, sessionWorktrees,
  ensureWorkerSessionWorkspace, cancelWorkerSessionStartup, cancelWorkerSessionIntegration, cleanupWorkerSessionExecutionSpaces
}) {
  const taskDeletionService = new TaskDeletionService({
    store,
    backgroundProject: createTaskDeletionBackgroundWork({ store,
      managedProcesses: async (workerSessionId, path, release) => {
        const sessions = await store.listSessionsByWorkerSession(workerSessionId);
        const pids = [];
        for (const session of sessions) {
          try { pids.push(...await sessionApplicationService.worktreeProcesses(session.id, { path, release })); }
          catch (error) {
            // Legacy or already-erased bindings cannot prove ownership.
            if (release && !["SESSION_NOT_FOUND", "AGENT_PROVIDER_NOT_FOUND"].includes(error.code)) throw error;
          }
        }
        return pids;
      }
    }),
    cancelStartup: cancelWorkerSessionStartup,
    cleanupExecutionSpaces: cleanupWorkerSessionExecutionSpaces,
    cancelIntegration: cancelWorkerSessionIntegration,
    stopSession: async (sessionId,workerSessionId) => {
      const scope=await store.prepareWorkerSessionDeletionSessionStop(sessionId,workerSessionId);
      if (!scope.active && !scope.deliveries.length && !scope.running.length) return {stopped:true};
      if (scope.active) {
        await sessionApplicationService.interrupt(sessionId,{source:'task-deletion',expectedExecution:scope.expectedExecution});
        await sessionApplicationService.disconnectSession(sessionId,{source:'task-deletion'});
      }
      return store.commitWorkerSessionDeletionSessionStop(scope);
    },
    canEraseSession: (id, providers) => sessionApplicationService.canEraseSession(id, providers),
    inspectWorktree: inspectWorkerSessionWorktree,
    removeWorktree: (input) => removeWorkerSessionDeletionWorktree(input),
    deleteSession: (id, context) => sessionApplicationService.deleteSessionForWorkerSessionDeletion(id, context),
    pendingSessionErasures: workerSessionId => store.listSessionErasures(workerSessionId),
    handleArtifacts: async ({ task, artifacts, disposition, actor, operationId }) => {
      if (actor?.type !== "child_delivery" && (disposition === "retain" || !artifacts.length)) return { disposition, preserved: true };
      if (actor?.type === "parent_session") return artifactService.disposeBoundArtifactsForWorkerSessionDeletion(
        { kind: "parent_task_deletion", operationId, actorId: actor.id, projectId: task.project_id }, task.id, disposition);
      const delivery=actor?.type==="child_delivery" ? await projectService.childTaskDeliveryService.assertAuthority(actor.id) : null;
      return artifactService.disposeBoundArtifactsForWorkerSessionDeletion({
        operationId, kind:isSessionDelivery(delivery?.actor) ? "child_delivery" : "local_user",actorId:delivery?.actor.id ?? actor?.id,projectId:task.project_id,
        ...(delivery ? {childDeliveryOperationId:delivery.operationId,
          revalidateUser:()=>projectService.childTaskDeliveryService.assertAuthority(delivery.operationId)} : {})
      },task.id,disposition);
    },
    authorize: ({ actor, task }) => actor?.type === "user"
      ? isTaskDeletionUser(actor) : store.readWorkerSessionDeletionAuthorization(actor, task.id),
    onChanged: (type, payload) => emitEvent(type, payload)
  });

  const childTaskDiscardService = new ChildTaskDiscardConfirmationService({ store, deletion: taskDeletionService, emitEvent });
  projectService.childTaskDiscardService = childTaskDiscardService;

  async function restartWorkerSessionForEntityRoutes(workerSessionId, context) {
    const task = await projectService.getWorkerSession(workerSessionId);
    if (!task.legacy_session_id) {
      const error = new Error(`Task ${workerSessionId} has no active Session to restart.`);
      error.code = "TASK_SESSION_NOT_FOUND";
      throw error;
    }
    return sessionApplicationService.restartSession(task.legacy_session_id, context);
  }

  async function setWorkerSessionArchivedForEntityRoutes(workerSessionId, archived, expected = null) {
    const task = await store.setWorkerSessionArchived(workerSessionId, archived, expected);
    if (task.legacy_session_id) {
      if (archived) void sessionRuntimeReleaseService.request(task.legacy_session_id, "session-archived");
      else await sessionRuntimeReleaseService.restore(task.legacy_session_id);
    }
    return task;
  }

  const taskExecutionOrchestrator = new WorkerSessionExecutionOrchestrator({
    getWorkerSession: async (workerSessionId) => (await store.getWorkerSession(workerSessionId)),
    getSession: async (sessionId) => (await store.getSession(sessionId)),
    getSessionRoute: async (sessionId) => (await store.getLogicalSessionByLegacySessionId(sessionId)),
    ensureWorkspace: ensureWorkerSessionWorkspace,
    switchWorkspace: (sessionId, worktreeId) => sessionWorktrees.switchWorkspace(
      sessionId, worktreeId, "Resume this Session in its restored Worktree."
    ),
    restoreSessionRoute: async (sessionId) => {
      const logical = (await store.getLogicalSessionByLegacySessionId(sessionId));
      if (!logical) {
        const error = new Error("The bound Session has no logical Workspace route.");
        error.code = "TASK_SESSION_ROUTE_REQUIRED";
        throw error;
      }
      return (await store.restoreLogicalSessionWorkspace(logical.logicalSessionId));
    },
    resumeSession: (sessionId) => sessionApplicationService.resumeSession(sessionId, {
      source: "task-restore"
    }),
    onChanged: (type, payload) => emitEvent(type, payload)
  });
  return {
    taskDeletionService, taskExecutionOrchestrator, childTaskDiscardService,
    restartWorkerSessionForEntityRoutes, setWorkerSessionArchivedForEntityRoutes
  };
}
