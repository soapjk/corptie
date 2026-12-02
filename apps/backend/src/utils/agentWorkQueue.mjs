export function runtimeQueueRunIdentity(session, logical) {
  return JSON.stringify([session?.status, session?.external?.activeTurnId, session?.rawStatus?.activeTurnId,
    session?.external?.workspace?.continuationState, logical?.activeBinding?.bindingId,
    logical?.routingVersion, logical?.transitionState]);
}

export function shouldReportAgentWorkQueued({
  sessionHasActiveRun = false,
  hasRunningTask = false,
  queuedTasksAhead = 0
} = {}) {
  return Boolean(
    sessionHasActiveRun
    || hasRunningTask
    || Number(queuedTasksAhead) > 0
  );
}

const RETRYABLE_PRE_DELIVERY_ERROR_CODES = new Set([
  "STORE_QUEUE_TIMEOUT",
  "STORE_QUEUE_FULL",
  "SESSION_BUSY",
  "WORKSPACE_INSPECTION_TRANSIENT"
]);

export function agentWorkPreDeliveryRetryDecision({
  errorCode,
  targetTurnId = null,
  previousRetryCount = 0,
  maxRetries = 3
} = {}) {
  const retryable = !targetTurnId && RETRYABLE_PRE_DELIVERY_ERROR_CODES.has(errorCode);
  const retryCount = retryable ? Number(previousRetryCount) + 1 : 0;
  return {
    retryCount,
    shouldRetry: retryable && retryCount <= maxRetries
  };
}

export function interruptedAgentWorkRecoveryPatch(task) {
  if (!task || task.status !== "running") return null;
  if (task.source?.type === "workspace-continuation") {
    return {
      status: "queued",
      startedAt: null,
      targetTurnId: null,
      lastError: "Provider stopped before the workspace continuation settled; it was requeued."
    };
  }
  if (task.targetTurnId || task.source?.batchId || task.source?.mailboxDispatchAttempted) {
    return {
      status: "cancelled",
      cancellation: { actor: "runtime_recovery", reason: "PROVIDER_STOPPED_AFTER_DISPATCH" },
      lastError: "Provider stopped after dispatch; message was not resent."
    };
  }
  return {
    status: "queued",
    startedAt: null,
    targetTurnId: null,
    lastError: "Provider stopped before dispatch; work was requeued."
  };
}

export function assertAgentWorkSessionReference(task, reference) {
  if (!task?.sessionId || !reference?.sessionId || task.sessionId !== reference.sessionId) {
    const error = new Error("Queued Agent work resolved to a different product Session.");
    error.code = "AGENT_WORK_ROUTE_MISMATCH";
    throw error;
  }
  if (task.source?.type !== "workspace-continuation") return reference;
  const source = task.source;
  if (source.productSessionId !== reference.sessionId
    || source.logicalSessionId !== reference.logicalSessionId
    || source.bindingId !== reference.bindingId
    || source.providerSessionId !== reference.providerSessionId
    || source.routingVersion !== reference.routingVersion) {
    const error = new Error("Queued workspace continuation resolved to a stale Provider binding.");
    error.code = "STALE_WORKSPACE_CONTINUATION";
    throw error;
  }
  return reference;
}

export function userMessageStatusForAgentWork(status, targetTurnId = undefined, block = null) {
  if(status==='queued' && (block?.kind==='paused' || block?.code==='VERIFICATION_BUDGET_EXHAUSTED'))return 'paused';
  switch (status) {
    case "queued": return "queued";
    case "running": return targetTurnId === null ? "preparing" : "processing";
    case "completed": return "consumed";
    case "failed": return "failed";
    case "cancelled": return "cancelled";
    default: return null;
  }
}

export function agentWorkFailureMessage(error) {
  if (error == null) return null;
  if (typeof error === "string") return error;
  if (typeof error?.message === "string" && error.message.trim()) return error.message.trim();
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

export function agentWorkExecutionBlock(task) {
  const value=task?.source?.dispatchBlock;if(!value?.code)return null;
  const terminal=['completed','failed','cancelled'].includes(task.status);
  return {code:String(value.code).slice(0,128),kind:terminal?'settled':value.kind,
    message:String(task.lastError ?? value.message ?? value.code).slice(0,1200),
    instructionId:typeof value.instructionId==='string'?value.instructionId:null,
    sessionId:typeof value.sessionId==='string'?value.sessionId:null};
}
