import { isTaskDeletionUser } from "../domain/taskDeletionUser.mjs";
import { isSessionDelivery } from "../domain/childDeliveryActor.mjs";
import { ChildTaskDiscardConfirmationService } from "./childTaskDiscardConfirmationService.mjs";
import { createTaskDeletionBackgroundWork } from "./taskDeletionBackgroundWork.mjs";
import { TaskDeletionService } from "./taskDeletionService.mjs";
import { TaskExecutionOrchestrator } from "./taskExecutionOrchestrator.mjs";

export function createTaskExecutionComposition({
  store, inspectTaskWorktree, removeTaskDeletionWorktree,
  sessionApplicationService, artifactService, emitEvent,
  projectService, sessionRuntimeReleaseService, sessionWorktrees,
  ensureTaskWorkspace, cancelTaskStartup, cancelTaskIntegration, cleanupTaskExecutionSpaces
}) {
  const taskDeletionService = new TaskDeletionService({
    store,
    backgroundProject: createTaskDeletionBackgroundWork({ store,
      managedProcesses: async (taskId, path, release) => {
        const sessions = await store.listSessionsByTask(taskId);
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
    cancelStartup: cancelTaskStartup,
    cleanupExecutionSpaces: cleanupTaskExecutionSpaces,
    cancelIntegration: cancelTaskIntegration,
    stopSession: async sessionId => {
      const scope=await store.prepareTaskDeletionSessionStop(sessionId);
      if(scope.active){
        await sessionApplicationService.interrupt(sessionId,{source:'task-deletion',expectedExecution:scope.expectedExecution});
        await sessionApplicationService.disconnectSession(sessionId,{source:'task-deletion'});
      }
      await store.commitTaskDeletionSessionStop(scope);
    },
    inspectWorktree: inspectTaskWorktree,
    removeWorktree: (input) => removeTaskDeletionWorktree(input),
    deleteSession: (id, context) => sessionApplicationService.deleteSessionForTaskDeletion(id, context),
    pendingSessionErasures: taskId => store.listSessionErasures(taskId),
    handleArtifacts: async ({ task, artifacts, disposition, actor, operationId }) => {
      if (actor?.type === "parent_session" && (disposition === "retain" || !artifacts.length)) return { disposition, preserved: true };
      if (actor?.type === "parent_session") return artifactService.disposeBoundArtifactsForTaskDeletion(
        { kind: "parent_task_deletion", operationId, actorId: actor.id, projectId: task.project_id }, task.id, disposition);
      const delivery=actor?.type==="child_delivery" ? await projectService.childTaskDeliveryService.assertAuthority(actor.id) : null;
      return artifactService.disposeBoundArtifactsForTaskDeletion({
        kind:isSessionDelivery(delivery?.actor) ? "child_delivery" : "local_user",actorId:delivery?.actor.id ?? actor?.id,projectId:task.project_id,
        ...(delivery ? {childDeliveryOperationId:delivery.operationId,
          revalidateUser:()=>projectService.childTaskDeliveryService.assertAuthority(delivery.operationId)} : {})
      },task.id,disposition);
    },
    authorize: ({ actor, task }) => actor?.type === "user"
      ? isTaskDeletionUser(actor) : store.readTaskDeletionAuthorization(actor, task.id),
    onChanged: (type, payload) => emitEvent(type, payload)
  });

  const childTaskDiscardService = new ChildTaskDiscardConfirmationService({ store, deletion: taskDeletionService, emitEvent });
  projectService.childTaskDiscardService = childTaskDiscardService;

  async function restartTaskForEntityRoutes(taskId, context) {
    const task = await projectService.getTask(taskId);
    if (!task.current_session_id) {
      const error = new Error(`Task ${taskId} has no active Session to restart.`);
      error.code = "TASK_SESSION_NOT_FOUND";
      throw error;
    }
    return sessionApplicationService.restartSession(task.current_session_id, context);
  }

  async function setTaskArchivedForEntityRoutes(taskId, archived) {
    const task = (await store.setTaskArchived(taskId, archived));
    for (const session of (await store.listSessionsByTask(taskId))) {
      if (archived) {
        void sessionRuntimeReleaseService.request(session.id, "task-archived");
      } else {
        await sessionRuntimeReleaseService.restore(session.id);
      }
    }
    return task;
  }

  const taskExecutionOrchestrator = new TaskExecutionOrchestrator({
    getTask: async (taskId) => (await store.getTask(taskId)),
    getSession: async (sessionId) => (await store.getSession(sessionId)),
    getSessionRoute: async (sessionId) => (await store.getLogicalSessionByLegacySessionId(sessionId)),
    ensureWorkspace: ensureTaskWorkspace,
    switchWorkspace: (sessionId, worktreeId) => sessionWorktrees.switchWorkspace(
      sessionId, worktreeId, "Resume the bound Task in its restored Worktree."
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
    updateTask: async (taskId,_patch,evidence) => (await store.restoreCompletedTaskExecution(taskId,evidence)),
    onChanged: (type, payload) => emitEvent(type, payload)
  });
  return {
    taskDeletionService, taskExecutionOrchestrator, childTaskDiscardService,
    restartTaskForEntityRoutes, setTaskArchivedForEntityRoutes
  };
}
