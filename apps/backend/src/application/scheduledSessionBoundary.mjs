import { hasSessionRequestHeaders } from "../utils/sessionRequestHeaders.mjs";
// Scheduler authorization and queue handoff; all binding checks are performed
// against current persisted state on each call, including paired-device grants.
export function createScheduledSessionBoundary({
  store, environmentName, collaborationCore, canDeliverScheduledMessage,
  registerRuntimeQueuedWork, runtimeQueuePosition, emitEvent, scheduleAgentWorkDrain, sessionMailbox
}) {
  async function authorizeScheduledSessionTask({ actor, logicalSessionId, environment }) {
    if (environment !== environmentName) {
      const error = new Error("计划任务 belongs to another Corptie environment.");
      error.code = "ENVIRONMENT_MISMATCH";
      throw error;
    }
    const reference = await store.getSessionReferenceData(logicalSessionId);
    if (!reference?.logical || reference.logical.logicalSessionId !== logicalSessionId) {
      const error = new Error(`Logical Session ${logicalSessionId} does not exist.`);
      error.code = "SESSION_NOT_FOUND";
      throw error;
    }
    const session = reference.session;
    if (!session) {
      const error = new Error(`Logical Session ${logicalSessionId} has no current Session projection.`);
      error.code = "SESSION_NOT_FOUND";
      throw error;
    }
    if (actor.type === "user" && actor.id === "user:local-macos") {
      return { projectId: session.projectId ?? null, session };
    }
    // A paired client acts for its user, never impersonates a Session or local admin.
    // Recheck durable device authority on each scheduler operation/delivery.
    if (actor.type === "user" && actor.id?.startsWith("user:paired-device:")
        && await canDeliverScheduledMessage(actor.id.slice("user:paired-device:".length))) {
      return { projectId: session.projectId ?? null, session };
    }
    const source = actor.type === "session" && actor.id
      ? (actor.id === logicalSessionId ? reference : await store.getSessionReferenceData(actor.id)) : null;
    if (!source?.session || source.logical?.logicalSessionId !== actor.id ||
        (actor.id !== logicalSessionId && (!session.projectId || source.session.projectId !== session.projectId
          || reference.logical.archived || session.archived || session.deletedAt))) {
      throw Object.assign(new Error("Automation source or target is unavailable."), {code:"AUTHORIZATION_REVOKED"});
    }
    await store.readSessionToolInvocation({ evidence: { kind: "session-binding", sessionId: source.session.id,
      providerBindingId: actor.providerBindingId ?? source.logical.activeBinding?.bindingId } });
    return { projectId: session.projectId ?? null, session };
  }

  async function enqueueScheduledSessionWork(input) {
    const { task, inserted } = sessionMailbox
      ? await sessionMailbox.enqueueExternalOperation(input, { sourceType: "automation", authorization: { sourceId: input.source?.automationId } })
      : await store.enqueueAgentTaskWithResult(input);
    const deliveryId = input.source?.deliveryId;
    if (!task || task.operationId !== input.operationId || task.sessionId !== input.sessionId
        || task.source?.automationId !== input.source?.automationId
        || task.source?.scheduledRunId !== input.source?.scheduledRunId || task.source?.deliveryId !== deliveryId) {
      throw Object.assign(new Error("Automation queue receipt does not match this delivery."),
        { code: "AUTOMATION_DELIVERY_RECEIPT_INVALID" });
    }
    console.info(
      `[automation-delivery] result=${inserted ? "inserted" : "deduplicated"}`
      + ` automationId=${input.source?.automationId}`
      + ` scheduledFor=${input.source?.scheduledFor ?? "-"}`
      + ` deliveryId=${deliveryId}`
    );
    if (!inserted) return { task, inserted };
    await registerRuntimeQueuedWork(input.sessionId, task.operationId);
    const queuePosition = await runtimeQueuePosition(input.sessionId, task.operationId);
    emitEvent("AgentWorkQueued", {
      sessionId: input.sessionId,
      task,
      queuePosition,
      source: task.source
    }, { sessionId: input.sessionId, source: task.source });
    scheduleAgentWorkDrain(input.sessionId, null, task.operationId);
    return { task, inserted };
  }

  function scheduledSessionHttpActor(request) {
    if (hasSessionRequestHeaders(request)) {
      const sessionId = request.headers["x-corptie-session-id"];
      const providerBindingId = request.headers["x-corptie-provider-binding-id"];
      return store.readSessionToolInvocation({ evidence: { kind: "session-binding", sessionId, providerBindingId } })
        .then(({metadata}) => ({type: "session", id: metadata.logicalSessionId, providerBindingId}));
    }
    const address = request.socket?.remoteAddress ?? "";
    if (["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(address)) {
      return { type: "user", id: "user:local-macos" };
    }
    const error = new Error("计划任务 API requires an authenticated local client or authenticated Session.");
    error.code = "ACTOR_REQUIRED";
    throw error;
  }

  async function scheduledSessionHttpLogicalSessionId(request) {
    const sessionId = typeof request.headers["x-corptie-session-id"] === "string"
      ? request.headers["x-corptie-session-id"].trim()
      : "";
    if (!sessionId) return null;
    const logical = await store.getLogicalSession(sessionId)
      ?? await store.getLogicalSessionByLegacySessionId(sessionId);
    if (!logical) {
      const error = new Error(`Logical Session not found for authenticated Session ${sessionId}.`);
      error.code = "SESSION_NOT_FOUND";
      throw error;
    }
    return logical.logicalSessionId;
  }

  return {
    authorizeScheduledSessionTask, enqueueScheduledSessionWork,
    scheduledSessionHttpActor, scheduledSessionHttpLogicalSessionId
  };
}
