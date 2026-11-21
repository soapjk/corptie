const apiError=(code,message,statusCode)=>Object.assign(new Error(message),{code,statusCode});
export function performCoordinationTaskAction(core, taskId, actorAgentId, action, input, actorSessionId = null) {
  requireCoordinationParticipant(core,taskId,actorAgentId,actorSessionId);
  switch (action) {
    case "accept": {
      const current = core.getTask(taskId);
      if (current?.status === "revision_requested") {
        return core.startWorking(taskId, actorAgentId, actorSessionId);
      }
      const accepted = core.accept(taskId, actorAgentId, actorSessionId);
      return core.startWorking(accepted.taskId, actorAgentId, actorSessionId);
    }
    case "reject":
      return core.reject(taskId, actorAgentId, input.reason, actorSessionId);
    case "ask":
      return core.askForInformation(taskId, actorAgentId, input.body, { ...messageOptions(input), actorSessionId });
    case "reply":
      return core.reply(taskId, actorAgentId, input.body, { ...messageOptions(input), actorSessionId });
    case "submit-result":
      return core.submitResult(taskId, actorAgentId, { ...input, actorSessionId });
    case "request-revision": {
      let task = core.getTask(taskId);
      if (task.status === "delivered") task = core.beginVerification(taskId, actorAgentId, actorSessionId);
      return core.requestRevision(task.taskId, actorAgentId, input.body, { ...messageOptions(input), actorSessionId });
    }
    case "complete": {
      let task = core.getTask(taskId);
      if (task.status === "delivered") task = core.beginVerification(taskId, actorAgentId, actorSessionId);
      return core.complete(task.taskId, actorAgentId, input.body, { ...messageOptions(input), actorSessionId });
    }
    case "cancel":
      return core.cancel(taskId, actorAgentId, input.reason, actorSessionId);
    default:
      throw apiError("UNKNOWN_ACTION", `Unknown collaboration action: ${action}`, 404);
  }
}

export function requireCoordinationParticipant(core, taskId, actorAgentId, actorSessionId = null) {
  const task = core.getTask(taskId);
  if (!task) throw apiError("TASK_NOT_FOUND", `Task ${taskId} was not found.`, 404);
  const logical = core.store.getLogicalSession(actorSessionId)
    ?? core.store.getLogicalSessionByLegacySessionId(actorSessionId);
  const stable = logical?.logicalSessionId ?? actorSessionId;
  const role = stable === task.initiatorSessionId ? "initiator"
    : stable === task.recipientSessionId ? "recipient" : null;
  const expectedAgentResourceId = role === "initiator" ? task.initiatorAgentId
    : role === "recipient" ? task.recipientAgentId : null;
  if (!role || actorAgentId !== expectedAgentResourceId) {
    throw apiError("SESSION_ACTOR_MISMATCH", "Only the exact source or target Session may view or modify this task.", 403);
  }
  return task;
}

function messageOptions(input) {
  return {
    evidence: input.evidence,
    resourceVersion: input.resourceVersion,
    idempotencyKey: input.idempotencyKey
  };
}
