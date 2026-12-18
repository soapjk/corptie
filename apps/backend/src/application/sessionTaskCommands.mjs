// Authenticated Session-scoped Task commands. Agent IDs here are binding
// resources from the existing tool contract, not independent authorization actors.
export function createSessionTaskCommands({
  store, collaborationCore, projectService, taskCompletionService, presentTaskForClient
}) {
  async function reportTaskAcceptanceForAgent(agentId, input = {}, metadata = {}) {
    const { sessionId, task, expectedExecution } = await resolveBoundTaskForAgent(agentId, metadata);
    return presentTaskForClient(await projectService.recordAcceptanceAssessment(task.id, {
      sourceSessionId: sessionId,
      expectedExecution,
      results: input.results,
      ...(input.integrationSnapshotId ? {integrationSnapshotId:input.integrationSnapshotId} : {})
    }));
  }

  async function getBoundTaskForAgent(agentId, _input = {}, metadata = {}) {
    return presentTaskForClient((await resolveBoundTaskForAgent(agentId, metadata)).task);
  }
  async function captureTaskIntegrationForAgent(agentId,input={},metadata={}) {
    const {task,sessionId,expectedExecution}=await resolveBoundTaskForAgent(agentId,metadata);
    return projectService.integrationAcceptance.captureSnapshot(task.id,input,{revalidate:async()=>{
      const current=await resolveBoundTaskForAgent(agentId,metadata);
      if(current.task.id!==task.id || current.sessionId!==sessionId || current.expectedExecution.bindingId!==expectedExecution.bindingId || current.expectedExecution.routingVersion!==expectedExecution.routingVersion) {
        throw Object.assign(new Error("Session binding changed during integration snapshot capture."),{code:"TASK_SESSION_MISMATCH",statusCode:403});
      }
    }});
  }

  function resolveBoundTaskForAgent(agentId, metadata = {}) {
    const scope = Object.fromEntries(["sessionId", "logicalSessionId", "providerBindingId", "bindingId", "routingVersion", "taskId"].map(key => [key, metadata[key] ?? null]));
    return store.readBoundTaskForActor(agentId, scope);
  }

  async function reviseTaskForSession(agentId, input = {}, metadata = {}) {
    const scope = Object.fromEntries(["sessionId", "logicalSessionId", "providerBindingId", "bindingId", "routingVersion", "taskId"].map(key => [key, metadata[key] ?? null]));
    const result = await store.reviseBoundTaskForActor(agentId, input, scope);
    return { task: await presentTaskForClient(result.task), snapshot: result.snapshot };
  }

  async function completeTaskForSession(agentId, input = {}, metadata = {}) {
    const requestedSessionId = String(metadata.sessionId ?? "").trim();
    const logicalSessionId = String(metadata.logicalSessionId ?? "").trim();
    if (!requestedSessionId || !logicalSessionId) {
      const error = new Error("Task completion requires an authenticated logical Session scope.");
      error.code = "SESSION_SCOPE_REQUIRED";
      throw error;
    }
    const { task, expectedExecution } = await resolveBoundTaskForAgent(agentId, {
      ...metadata, sessionId: requestedSessionId, logicalSessionId
    });
    const result = await taskCompletionService.completeFromSession(input, {
      ...expectedExecution,
      taskId: task.id,
      turnId: metadata.turnId ?? null
    });
    return {
      task: await presentTaskForClient(result.task),
      operation: result.operation,
      idempotentReplay: result.idempotentReplay
    };
  }

  return {
    reportTaskAcceptanceForAgent, getBoundTaskForAgent,
    captureTaskIntegrationForAgent,
    reviseTaskForSession, completeTaskForSession
  };
}
