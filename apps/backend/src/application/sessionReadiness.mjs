const READY = "ready";
const NOT_READY = "not_ready";

export function withSessionReadiness(session, context = {}) {
  if (!session || typeof session !== "object") return session;
  let readiness = resolveSessionReadiness(session, context);
  const send = session.actions?.send ?? null;
  const binding = context.logicalSession?.activeBinding;
  // Readiness describes durable admission. Retryable execution barriers remain
  // on the dispatch queue, while the existing live route can accept messages.
  const canQueue = readiness.reason?.retryable === true && binding
    && (!binding.state || binding.state === "active")
    && (send?.available !== false || send.retryable === true)
    && !session.deletedAt && !context.logicalSession.archived && !context.logicalSession.deletedAt;
  const wait = canQueue ? readiness.reason : null;
  if (canQueue) readiness = { state: READY, reason: null };
  const admissionAction = wait && send?.available === false
    ? { ...send, available: true, reason: null, retryable: false } : send;
  const actions = session.actions
    ? {
        ...session.actions,
        send: readiness.state === READY
          ? admissionAction
          : {
              available: false,
              reason: readiness.reason.code,
              retryable: readiness.reason.retryable
            }
      }
    : session.actions;
  return {
    ...session,
    ...(wait && !session.activityStatus ? { activityStatus: wait.code === "BINDING_RECOVERING"
      ? "正在根据历史上下文恢复会话；新消息将保存并等待恢复完成。" : wait.message } : {}),
    readiness: readiness.state,
    notReadyReason: readiness.reason,
    canSend: readiness.state === READY,
    sendUnavailableReason: readiness.reason?.message ?? null,
    capabilities: session.capabilities
      ? { ...session.capabilities, canSend: readiness.state === READY }
      : session.capabilities,
    ...(actions ? { actions } : {})
  };
}

export function resolveSessionReadiness(session, context = {}) {
  if (session.deletedAt || context.logicalSession?.deletedAt) return notReady("SESSION_DELETED", "This Session has been deleted.", false);
  if (session.archived === true || context.logicalSession?.archived === true) {
    return notReady("SESSION_ARCHIVED", "This Session is archived and cannot accept messages.", false);
  }
  if (context.readOnly === true) {
    return notReady("SESSION_READ_ONLY", "This Session is read-only.", false);
  }
  if (context.logicalSession?.activeBinding?.state && context.logicalSession.activeBinding.state !== "active") {
    return notReady("SESSION_BINDING_INACTIVE", "The Session has no active Provider binding.", true);
  }
  const transitionState = context.logicalSession?.transitionState
    ?? context.logicalSession?.transition_state
    ?? session.transitionState
    ?? null;
  if (transitionState === "sessionRecovery") {
    return notReady("BINDING_RECOVERING", "Session binding recovery is in progress.", true);
  }
  if (transitionState) {
    return notReady("WORKSPACE_TRANSITIONING", "The Session workspace route is changing.", true);
  }
  if (!context.logicalSession?.activeBinding && context.requireActiveBinding === true) {
    return notReady("SESSION_BINDING_NOT_FOUND", "The Session has no active Provider binding.", true);
  }
  const materialization = context.toolMaterialization ?? null;
  const requiresToolRecovery = materialization?.lastErrorCode === "PROVIDER_TOOL_RECOVERY_REQUIRED"
    || (materialization?.exposurePlan?.surface === "restricted_gateway"
      && materialization.lastErrorCode === "PROVIDER_TOOL_APPLICATION_UNCONFIRMED");
  if (requiresToolRecovery) {
    return notReady("PROVIDER_TOOL_RECOVERY_REQUIRED",
      "The Provider could not confirm this Session's Tool schema. Restart the Session to restore its tools.", false);
  }
  if (context.bindingRuntime?.state && context.bindingRuntime.state !== READY) {
    return notReady(
      context.bindingRuntime.reasonCode ?? "BINDING_RUNTIME_VERIFYING",
      context.bindingRuntime.message ?? "The Session binding is being verified after the Provider restarted.",
      context.bindingRuntime.retryable !== false
    );
  }
  if (context.providerRuntime?.state && context.providerRuntime.state !== READY) {
    return notReady(
      context.providerRuntime.reasonCode ?? "PROVIDER_INITIALIZING",
      context.providerRuntime.message ?? "The Provider is still preparing to accept Session messages.",
      context.providerRuntime.retryable !== false
    );
  }
  if (materialization && (
    materialization.status !== "applied"
    || materialization.appliedVersion !== materialization.desiredVersion
  ) && !canApplyGeneratedMcpAtFirstTurn(materialization)) {
    return notReady(
      materialization.lastErrorCode ?? "TOOL_SCHEMA_UNCONFIRMED",
      materialization.lastErrorSummary ?? "The Provider has not confirmed this Session's Tool schema.",
      true
    );
  }
  const send = session.actions?.send;
  if (send?.available === false) {
    return notReady(
      send.reason ?? "SESSION_NOT_READY",
      session.sendUnavailableReason ?? messageForActionReason(send.reason),
      send.retryable !== false
    );
  }
  if (!send && (session.canSend === false || session.capabilities?.canSend === false)) {
    return notReady(
      "SESSION_NOT_READY",
      session.sendUnavailableReason ?? "This Session cannot accept messages right now.",
      true
    );
  }
  return Object.freeze({ state: READY, reason: null });
}

function canApplyGeneratedMcpAtFirstTurn(materialization) {
  // A freshly switched binding keeps the creation-time exposure plan until
  // its first dispatch. Generated MCP is still the delivery surface in that
  // state; ensureDomainsApplied() will advance it to the refresh plan before
  // the Provider observes tools/list. Gating only on refreshMode therefore
  // deadlocks new bindings whose persisted mode is still "create".
  if (materialization?.exposurePlan?.surface !== "generated_authenticated_mcp"
    && materialization?.exposurePlan?.refreshMode !== "generated_mcp_refresh") return false;
  if (materialization.status === "stale") return true;
  if (materialization.status === "refreshing") {
    return materialization.providerReceipt?.status === "awaiting_provider_observation";
  }
  return materialization.status === "error"
    && materialization.lastErrorCode === "PROVIDER_TOOL_APPLICATION_UNCONFIRMED";
}

function notReady(code, message, retryable) {
  return Object.freeze({
    state: NOT_READY,
    reason: Object.freeze({ code, message, retryable })
  });
}

function messageForActionReason(reason) {
  switch (reason) {
    case "CAPABILITY_UNSUPPORTED": return "This Provider does not support Session messages.";
    case "PROVIDER_UNAVAILABLE": return "The Provider is unavailable for this Session.";
    case "SESSION_READ_ONLY": return "This Session is read-only.";
    default: return "This Session cannot accept messages right now.";
  }
}
