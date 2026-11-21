import { isMissingProviderSession } from "./automaticSessionRecovery.mjs";
import { randomUUID } from "node:crypto";
import { isUserConversation, normalizeConversationMessage } from "./conversationMessage.mjs";
import { AGENT_PROVIDER_CAPABILITIES, validateConversationSendReceipt } from "../agent-provider/contracts.mjs";
import { assertAgentWorkSessionReference, shouldReportAgentWorkQueued } from "../utils/agentWorkQueue.mjs";
import { normalizeSessionMessageLatencyTrace, logSessionMessageLatency } from "../utils/sessionMessageLatency.mjs";
import { isClearCommand, parseSlashCommand } from "../commands/unifiedCommands.mjs";
import { workspaceTransitionBlocksWork } from "../runtime/workspaceTransitionBarrier.mjs";
import { sessionHasActiveRun } from "../utils/sessionPresentation.mjs";
import { providerDeliveryFailureStatus } from "./providerDeliveryStatus.mjs";
import { parseParentChildStop } from "./parentChildStop.mjs";
import { isDirectUserOperation } from "./manualChildStop.mjs";

// Provider-neutral message admission and dispatch. Delivery/Turn authority and
// the queue remain existing services; this module defines their ordered use.
export function createSessionMessageOperation({
  store, requireSessionReference, agentProviderRegistry, sessionChannelService,
  resolveSessionChannelRequest, collaborationCore, resolveCollaborationConfirmation,
  sessionBindingReadinessProbe, sessionApplicationService, emitEvent, now,
  decorateSessionForClient, chatResourceService, providerTurnResponseWatchdog,
  onTurnAccepted = () => {},
  ensureCollaborationAgentForSession, registerRuntimeQueuedWork,
  runtimeQueuePosition, publishProviderEventOutbox, scheduleAgentWorkDrain,
  scheduleMemoryExtraction = null, memoryTopicService = null, stopChildren = null
}) {
async function sendUnifiedSessionMessage(sessionId, input, source = { type: "desktop" }, options = {}) {
  const message = normalizeConversationMessage(input);
  const value = message.text;
  let reference = requireSessionReference(sessionId);
  const directAdmission = !options.fromAgentWorkQueue && !options.agentTask && isUserConversation({ kind: "user", source });
  if (!directAdmission) assertSessionRecoveryMessageBoundary(reference);
  if (message.images.length > 0 && !agentProviderRegistry.supports(
    reference.providerId,
    AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND_IMAGE
  )) {
    const error = new Error("This Agent Provider does not support image messages.");
    error.code = "PROVIDER_CAPABILITY_UNSUPPORTED";
    error.statusCode = 409;
    throw error;
  }
  if (options.agentTask) assertAgentWorkSessionReference(options.agentTask, reference);
  const routedSessionId = reference.sessionId;
  const publicSessionId = reference.logicalSessionId ?? routedSessionId;
  let before = reference.metadata.session;
  const queuedStop = options.agentTask && parentStopCommand(before, message, options.agentTask);
  if (queuedStop) return finishParentStop(reference, options.agentTask, queuedStop);
  const latencyTrace = normalizeSessionMessageLatencyTrace(
    options.latencyTrace ?? source.latencyTrace ?? {},
    { sessionId: publicSessionId }
  );
  if (options.fromAgentWorkQueue !== true && !options.agentTask && parentStopCommand(before, message, { kind: "user", source })) {
    return enqueueUserAgentWork(before, message, source, latencyTrace, reference);
  }

  const confirmationReply = message.images.length === 0 ? collaborationConfirmationReply(value) : null;
  const pendingChannelRequest = confirmationReply
    ? sessionChannelService.pendingRequestForSession(publicSessionId)
    : null;
  if (pendingChannelRequest) {
    const request = await resolveSessionChannelRequest(
      pendingChannelRequest.requestId,
      confirmationReply === "confirm",
      source
    );
    return { accepted: true, mode: "session-channel-authorization", sessionId: publicSessionId, channelRequest: request };
  }
  const pendingConfirmation = confirmationReply
    ? collaborationCore.pendingTaskConfirmationForSession(routedSessionId)
    : null;
  if (pendingConfirmation) {
    const confirmation = await resolveCollaborationConfirmation(
      pendingConfirmation.confirmationId,
      confirmationReply === "confirm",
      source
    );
    return { accepted: true, mode: "collaboration-confirmation", sessionId: publicSessionId, collaborationConfirmation: confirmation };
  }
  const slashCommand = parseSlashCommand(value);
  if (directAdmission && !slashCommand && !isClearCommand(value)) {
    return admitReliableMessage(sessionId, message, source, latencyTrace);
  }
  if (directAdmission) assertSessionRecoveryMessageBoundary(reference);

  // A successful probe is scoped to the exact logical Session + Binding
  // generation. Reuse that proof until Provider restart, route replacement,
  // or a failed dispatch invalidates it; ordinary messages must not resume the
  // same Provider thread merely to rediscover that it is still present.
  if (options.fromAgentWorkQueue === true) {
    try { memoryTopicService?.requestUpdate(before, value, source.messageId ?? source.deliveryId ?? null); }
    catch { console.warn("[memory-topic] optional scheduling unavailable"); }
  }
  const bindingStartedAt = Date.now();
  logSessionMessageLatency(latencyTrace, "binding_verification_started");
  // Coordination executes through BackgroundAgent, not this Session's native
  // conversation thread. An empty historical thread has no resumable rollout.
  const hostExecution = sessionApplicationService.coordinationTurns?.enabled(reference) === true;
  if (hostExecution && !sessionApplicationService.coordinationTurns.supported(reference.providerId)) {
    throw Object.assign(new Error("Provider does not support background coordination execution."), {
      code: "PROVIDER_CAPABILITY_UNSUPPORTED", dispatchState: "not_sent"
    });
  }
  const discussion = sessionApplicationService.requiresWorkspaceDiscussion?.(reference, { source, options });
  const bindingVerification = hostExecution || discussion ? { ready: true }
    : await sessionBindingReadinessProbe.verify(routedSessionId, { reuseReady: true, triggerDeliveryId: source.deliveryId ?? options.agentTask?.source?.deliveryId ?? null });
  logSessionMessageLatency(latencyTrace, "binding_verification_completed", { durationMs: Date.now() - bindingStartedAt });
  if (bindingVerification.ready !== true) {
    const error = new Error(
      bindingVerification.readiness?.message ?? "The Provider Session is unavailable."
    );
    error.code = "SESSION_NOT_READY";
    error.reason = bindingVerification.readiness?.reasonCode ?? "PROVIDER_SESSION_UNAVAILABLE";
    error.safeToRetry = true;
    const deliveryId = source.deliveryId ?? options.agentTask?.source?.deliveryId;
    if (deliveryId && store.getMessageDelivery(deliveryId)) {
      store.updateMessageDelivery(deliveryId, { status: "failed", lastError: error.message });
      error.deliveryStatus = "failed";
    }
    throw error;
  }

  if (bindingVerification.recoveredBindingId) {
    reference = requireSessionReference(sessionId);
    before = reference.metadata.session;
    if (options.agentTask) assertAgentWorkSessionReference(options.agentTask, reference);
    const recoveredDeliveryId = source.deliveryId ?? options.agentTask?.source?.deliveryId;
    if (recoveredDeliveryId) store.rerouteUnsentMessageDelivery(recoveredDeliveryId, reference);
  }

  if (slashCommand && !(isClearCommand(value) && message.images.length === 0) && options.fromAgentWorkQueue !== true && !options.agentTask
      && ["desktop", "feishu", "remote-client"].includes(source.type)) {
    if (message.images.length > 0) {
      throw Object.assign(new Error("斜杠命令不支持附带图片，请单独发送命令。"), {
        code: "INVALID_COMMAND_ARGUMENTS", statusCode: 400
      });
    }
    if (workspaceTransitionBlocksWork(store.getLogicalSessionByLegacySessionId(routedSessionId))) {
      throw Object.assign(new Error("会话正在切换工作目录，请完成后再执行命令。"), {
        code: "SESSION_BUSY", statusCode: 409
      });
    }
    if (["compact", "review", "model", "reasoning", "rename"].includes(slashCommand.name)
        && (sessionHasActiveRun(before) || store.listUnsettledSessionTurns(routedSessionId).length > 0)) {
      throw Object.assign(new Error(`/${slashCommand.name} 请在当前执行结束后使用。`), {
        code: "SESSION_BUSY", statusCode: 409
      });
    }
    if (slashCommand.name === "compact") scheduleMemoryExtraction?.(routedSessionId, "pre_compaction");
    const result = await sessionApplicationService.executeCommand(sessionId, slashCommand, { before, source });
    const id = `command:${randomUUID()}`;
    const item = {
      id, turnId: id, turnStatus: "completed", type: "commandExecution",
      title: `/${slashCommand.name}`, text: result.text, status: "completed", createdAt: now(),
      sourceType: "session_command"
    };
    emitEvent("SessionCommandCompleted", { item }, { sessionId: routedSessionId, source });
    return { accepted: true, mode: "session-command", sessionId: publicSessionId, warning: result.text, commandMessageId: id };
  }

  if (options.fromAgentWorkQueue !== true) {
    const presented = decorateSessionForClient(before);
    if (presented.readiness !== "ready") {
      const error = new Error(
        presented.notReadyReason?.message ?? "This Session is not ready to accept messages."
      );
      error.code = "SESSION_NOT_READY";
      error.reason = presented.notReadyReason?.code ?? "SESSION_NOT_READY";
      throw error;
    }
  }

  if (message.images.length === 0 && isClearCommand(value)) {
    const result = await sessionApplicationService.clearConversation(sessionId, { before, source });
    if (result?.cleared === true) return result;
    store.clearItems(routedSessionId);
    const session = {
      ...result,
      id: routedSessionId
    };
    emitEvent("SessionCleared", {
      previousSessionId: routedSessionId,
      session,
      source
    }, { sessionId: routedSessionId, source });
    return {
      accepted: true,
      cleared: true,
      previousSessionId: routedSessionId,
      sessionId: publicSessionId,
      legacySessionId: routedSessionId,
      session
    };
  }

  if (options.fromAgentWorkQueue !== true) {
    return enqueueUserAgentWork(before, message, source, latencyTrace, reference);
  }
  if (options.agentTask && sessionApplicationService.coordinationRequests?.accepts(reference, source)) {
    const request = sessionApplicationService.coordinationRequests.admit(reference, message, source,
      store.getMessageDelivery(source.deliveryId ?? options.agentTask.source?.deliveryId), options.agentTask);
    return { accepted: true, queued: false, requestId: request.request_id, sessionId: routedSessionId };
  }
  if (sessionHasActiveRun(before) || store.listUnsettledSessionTurns(routedSessionId).length > 0) {
    const error = new Error("Target Session became busy before queued work started.");
    error.code = "SESSION_BUSY";
    throw error;
  }

  const deliveryId = source.deliveryId ?? options.agentTask?.source?.deliveryId ?? null;
  const delivery = deliveryId ? store.getMessageDelivery(deliveryId) : null;
  if (delivery) {
    // A saved message follows the same product Session across a workspace
    // switch only before its first attempt. Never retarget an ambiguous send.
    if (delivery.bindingId && reference.bindingId && delivery.bindingId !== reference.bindingId) {
      if (delivery.sessionId !== routedSessionId || delivery.status !== "queued" || delivery.attemptCount !== 0
          || delivery.lastAttemptAt || delivery.providerAcknowledgedAt || delivery.providerTurnId) {
        throw Object.assign(new Error("消息已有投递记录，无法在新的会话绑定中自动重发。"), {
          code: "MESSAGE_DELIVERY_REROUTE_UNSAFE", dispatchState: "unknown"
        });
      }
      store.rerouteUnsentMessageDelivery(deliveryId, reference);
    }
    store.updateMessageDelivery(deliveryId, {
      status: "dispatching",
      attemptCount: delivery.attemptCount + 1,
      lastAttemptAt: now(),
      lastError: null
    });
  }
  logSessionMessageLatency(latencyTrace, "provider_dispatch_started", {
    providerId: reference.providerId
  });
  let result;
  try {
    result = validateConversationSendReceipt(await sessionApplicationService.sendMessage(
      sessionId,
      await resolvedConversationMessage(reference, message, latencyTrace),
      {
      before,
      latencyTrace,
      options,
      source,
      submit: options.submit,
      idempotencyKey: deliveryId
      }
    ));
    const currentDelivery = delivery ? store.getMessageDelivery(deliveryId) ?? delivery : null;
    if (currentDelivery && (["sessionId", "bindingId", "routingVersion", "providerId", "providerSessionId"]
      .some(key => result[key] != null && result[key] !== currentDelivery[key])
      || (currentDelivery.providerTurnId && currentDelivery.providerTurnId !== result.turnId))) {
      throw Object.assign(new Error("The Provider send receipt conflicts with the Delivery correlation."), {
        code: "PROVIDER_SEND_RECEIPT_CORRELATION_CONFLICT", dispatchState: "unknown", stage: "provider_dispatch"
      });
    }
  } catch (error) {
    // A failed Provider dispatch makes the last-known-ready proof suspect. The
    // next dispatch performs one real probe before retrying this Binding.
    if (!["context_assembly", "context_delivery", "attachment_resolution"].includes(error.stage)) {
      sessionBindingReadinessProbe.invalidateBinding(reference);
    }
    if (!options.missingThreadRetry && error.dispatchState === "not_sent" && isMissingProviderSession(error)) {
      const current = deliveryId ? store.getMessageDelivery(deliveryId) : null;
      if (!current?.providerTurnId && !current?.providerAcknowledgedAt) {
        if (current) store.updateMessageDelivery(deliveryId, { status: "queued", lastError: null });
        return sendUnifiedSessionMessage(sessionId, input, source, { ...options, missingThreadRetry: true });
      }
    }
    if (delivery) {
      const status = providerDeliveryFailureStatus(error);
      const currentDelivery = store.getMessageDelivery(deliveryId) ?? delivery;
      const provenTurn = currentDelivery.providerTurnId && store.getSessionTurn?.(
        routedSessionId, currentDelivery.bindingId, currentDelivery.providerTurnId);
      // A malformed/late acknowledgement cannot invalidate a Turn already
      // proven by Provider events. Preserve that correlation and execution fact.
      if (["running", "blocked", "completed", "failed", "cancelled"].includes(provenTurn?.execution_status)) {
        error.deliveryStatus = store.settleMessageDeliveryFromTurn(deliveryId)?.status ?? currentDelivery.status;
      } else {
        store.updateMessageDelivery(deliveryId, { status, lastError: error.message });
        error.deliveryStatus = status;
      }
    }
    throw error;
  }
  const providerTurnId = result.turnId;
  const dispatchAccepted = result.delivery === "accepted";
  const routedDelivery = delivery ? store.getMessageDelivery(deliveryId) ?? delivery : null;
  const dispatchBindingId = routedDelivery?.bindingId ?? reference.bindingId;
  const dispatchBinding = dispatchBindingId ? store.getAgentSessionBinding(dispatchBindingId) : null;
  // Command acceptance is a durable Provider-neutral execution fact. Persist a
  // running Turn before returning so orphan reconciliation cannot cancel work
  // merely because a Provider's first realtime lifecycle event is delayed.
  // Native events may already have won the race; never overwrite a settled Turn.
  // Recovery may have atomically rebound the durable Delivery while sendMessage
  // was in flight, so prefer that post-CAS binding over the pre-dispatch reference.
  if (dispatchAccepted && dispatchBindingId
    && !store.getSessionTurn(routedSessionId, dispatchBindingId, providerTurnId)) {
    const timestamp = now();
    store.upsertSessionTurn({
      sessionId: routedSessionId,
      bindingId: dispatchBindingId,
      routingVersion: dispatchBinding?.routingVersion ?? reference.routingVersion,
      turnId: providerTurnId,
      executionStatus: "running",
      startedAt: timestamp,
      updatedAt: timestamp
    });
  }
  if (providerTurnId && dispatchBinding) {
    const execution = {
      sessionId: routedSessionId,
      logicalSessionId: dispatchBinding.logicalSessionId ?? reference.logicalSessionId,
      providerId: dispatchBinding.providerId ?? reference.providerId,
      providerSessionId: dispatchBinding.providerSessionId ?? reference.providerSessionId,
      bindingId: dispatchBinding.bindingId,
      routingVersion: dispatchBinding.routingVersion ?? reference.routingVersion,
      turnId: providerTurnId,
      startedAt: now()
    };
    if (["running", "blocked"].includes(store.getSessionTurn(routedSessionId, dispatchBindingId, providerTurnId)?.execution_status)) {
      providerTurnResponseWatchdog.watch(execution);
      onTurnAccepted(execution);
    }
  }
  if (delivery) {
    const alreadySettledTurn = providerTurnId
      ? store.getSessionTurn(routedSessionId, routedDelivery.bindingId, providerTurnId)
      : null;
    const acknowledgedStatus = ({ completed: "completed", failed: "failed", cancelled: "cancelled",
      running: "processing", blocked: "processing" }[alreadySettledTurn?.execution_status])
      ?? (dispatchAccepted ? "accepted" : "delivery_unknown");
    store.updateMessageDelivery(deliveryId, {
      status: acknowledgedStatus,
      providerTurnId,
      providerAcknowledgedAt: dispatchAccepted || alreadySettledTurn ? now() : null,
      lastError: null
    });
    store.settleMessageDeliveryFromTurn(deliveryId);
  }
  logSessionMessageLatency(latencyTrace, "provider_dispatch_completed", {
    providerId: reference.providerId,
    turnId: providerTurnId
  });
  if (!dispatchAccepted && !["running", "blocked", "completed", "failed", "cancelled"].includes(
    dispatchBindingId ? store.getSessionTurn(routedSessionId, dispatchBindingId, providerTurnId)?.execution_status : null
  )) {
    // The queue must not announce running work based solely on a Turn ID that
    // the Provider allocated before confirming admission.
    throw Object.assign(new Error("Provider message delivery is unknown; do not resend automatically."), {
      code: "DELIVERY_UNKNOWN", dispatchState: "unknown", deliveryStatus: "delivery_unknown"
    });
  }
  if (dispatchAccepted) logSessionMessageLatency(latencyTrace, "session_execution_started", {
    providerId: reference.providerId,
    turnId: providerTurnId
  });

  if (dispatchAccepted && !["completed", "failed", "cancelled"].includes(
    dispatchBindingId ? store.getSessionTurn(routedSessionId, dispatchBindingId, providerTurnId)?.execution_status : null
  )) emitEvent("SessionRunStarted", {
    sessionId: routedSessionId,
    logicalSessionId: reference.logicalSessionId,
    source
  }, { sessionId: routedSessionId, source });
  return {
    accepted: dispatchAccepted,
    cleared: false,
    sessionId: publicSessionId,
    legacySessionId: routedSessionId,
    result
  };
}

// Durable admission is independent of Provider startup. The existing queue
// verifies runtime readiness when it dispatches. This entry point never treats
// chat text as a command or an authorization response.
function admitReliableMessage(sessionId, input, source, latencyTrace = null) {
  const reference = requireSessionReference(sessionId);
  const message = normalizeConversationMessage(input);
  if (parseSlashCommand(message.text)) throw Object.assign(new Error("Use the explicit command endpoint"), {
    code: "INVALID_MESSAGE", statusCode: 400
  });
  const logical = store.getLogicalSessionByLegacySessionId(reference.sessionId);
  if (reference.metadata.session.archived || reference.metadata.session.deletedAt || logical?.archived || logical?.deletedAt
      || !logical?.activeBinding || logical.activeBinding.state !== "active") {
    throw Object.assign(new Error("Session is not available"), { code: "SESSION_NOT_AVAILABLE", statusCode: 409 });
  }
  if (!isUserConversation({ kind: "user", source }) && logical?.transitionState !== "sessionRecovery" && workspaceTransitionBlocksWork(logical)) throw Object.assign(new Error("Session is transitioning"), {
    code: "SESSION_BUSY", statusCode: 503
  });
  if (parentStopCommand(reference.metadata.session, message, { kind: "user", source })) {
    return enqueueUserAgentWork(reference.metadata.session, message, source, null, reference);
  }
  for (const capability of [AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND,
    ...(message.images.length ? [AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND_IMAGE] : [])]) {
    if (!agentProviderRegistry.supports(reference.providerId, capability)) {
      throw Object.assign(new Error("Provider capability unavailable"), { code: "CAPABILITY_UNSUPPORTED", statusCode: 409 });
    }
  }
  return enqueueUserAgentWork(reference.metadata.session, message, source, latencyTrace, reference);
}

function assertSessionRecoveryMessageBoundary(reference) {
  const logicalSessionId = reference?.logicalSessionId ?? null;
  const legacySessionId = reference?.sessionId ?? null;
  const logical = logicalSessionId
    ? store.getLogicalSession(logicalSessionId)
    : legacySessionId
      ? store.getLogicalSessionByLegacySessionId(legacySessionId)
      : null;
  if (logical?.transitionState !== "sessionRecovery") return;
  const error = new Error("The Session is recovering. Sending messages is temporarily unavailable.");
  error.code = "SESSION_BUSY";
  error.reason = "sessionRecovery";
  throw error;
}

function collaborationConfirmationReply(value) {
  const normalized = String(value ?? "").trim().toLowerCase();
  if (["确认", "确认发送", "发送", "同意", "yes", "y", "confirm", "approve"].includes(normalized)) return "confirm";
  if (["取消", "拒绝", "不发送", "否", "no", "n", "reject", "cancel"].includes(normalized)) return "reject";
  return null;
}


async function resolvedConversationMessage(reference, input, latencyTrace) {
  const message = normalizeConversationMessage(input);
  const startedAt = Date.now();
  logSessionMessageLatency(latencyTrace, "attachments_started", { count: message.images.length });
  const images = new Array(message.images.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(4, images.length) }, async () => {
    while (next < message.images.length) {
      const index = next++;
      const image = message.images[index];
      const stored = await chatResourceService.readImage(reference, image.managedPath);
      images[index] = { ...image, absolutePath: stored.path, mimeType: stored.mimeType,
        byteLength: stored.byteLength,
        ...(stored.pixelWidth && stored.pixelHeight ? { pixelWidth: stored.pixelWidth, pixelHeight: stored.pixelHeight } : {}) };
    }
  });
  // Settle every read before dispatch/error; a failed attachment never sends a partial message.
  const results = await Promise.allSettled(workers);
  const failed = results.find(result => result.status === "rejected");
  if (failed) {
    const error = failed.reason instanceof Error ? failed.reason : new Error("Required attachment could not be read.");
    throw Object.assign(error, { stage: "attachment_resolution", dispatchState: "not_sent" });
  }
  logSessionMessageLatency(latencyTrace, "attachments_completed", { count: images.length, durationMs: Date.now() - startedAt });
  return { text: message.text, images, ...(message.mentions ? { mentions: message.mentions } : {}) };
}

async function enqueueUserAgentWork(session, input, source, latencyTrace = null, reference = null) {
  const message = normalizeConversationMessage(input);
  const agent = collaborationCore.getAgentForSession(session.id) ?? ensureCollaborationAgentForSession(session);
  if (!agent) {
    const error = new Error("Session does not have an Agent identity.");
    error.code = "AGENT_NOT_FOUND";
    throw error;
  }
  const activeRun = sessionHasActiveRun(session);
  const hasRunningTask = Boolean(store.getRunningAgentTaskForSession(session.id));
  const logical = reference?.logicalSessionId
    ? store.getLogicalSession(reference.logicalSessionId)
    : store.getLogicalSessionByLegacySessionId(session.id);
  const binding = logical?.activeBinding;
  if (!binding) {
    const error = new Error("Session does not have an active Provider Binding.");
    error.code = "SESSION_BINDING_NOT_FOUND";
    throw error;
  }
  const messageId = source.messageId || randomUUID();
  const deliveryId = source.deliveryId || `delivery:${messageId}`;
  const persistedSource = {
    ...source,
    messageId,
    deliveryId,
    messageContent: message,
    ...(latencyTrace ? { latencyTrace } : {})
  };
  const created = await (store.createUserMessageDeliveryAsync ?? store.createUserMessageDelivery).call(store, {
    deliveryId,
    messageId,
    sessionId: session.id,
    binding,
    agentId: agent.agentId,
    text: message.text,
    content: message,
    title: source.type === "feishu" ? "IMgateway" : "User",
    source: persistedSource,
    createdAt: now()
  });
  // In-memory only: a newly admitted message supersedes optional work even
  // before its turn reaches context assembly. Never compromise durable admission.
  try { memoryTopicService?.requestUpdate(session, message.text, messageId); }
  catch { console.warn("[memory-topic] optional scheduling unavailable"); }
  delete persistedSource.clientReceipt;
  const task = created.task;
  const stop = parentStopCommand(session, message, task);
  if (stop && reference) {
    if (created.outbox) publishProviderEventOutbox([created.outbox]);
    return finishParentStop(reference, task, stop);
  }
  if (reference && sessionApplicationService.coordinationRequests?.accepts(reference, source)) {
    const request = sessionApplicationService.coordinationRequests.admit(reference, message, persistedSource,
      store.getMessageDelivery(deliveryId), task);
    if (created.outbox) publishProviderEventOutbox([created.outbox]);
    return { accepted: true, queued: false, queuePosition: 0, sessionId: session.id,
      requestId: request.request_id, task: store.getAgentTask(task.taskId) };
  }
  registerRuntimeQueuedWork(session.id, task.taskId);
  const queuePosition = runtimeQueuePosition(session.id, task.taskId);
  const reportAsQueued = shouldReportAgentWorkQueued({
    sessionHasActiveRun: activeRun,
    hasRunningTask,
    queuedTasksAhead: Math.max(0, queuePosition - 1)
  });
  logSessionMessageLatency(latencyTrace, "task_enqueued", { queuePosition });
  if (created.outbox) publishProviderEventOutbox([created.outbox]);
  emitEvent("AgentWorkQueued", { sessionId: session.id, task, queuePosition, source: persistedSource }, { sessionId: session.id, source: persistedSource });
  scheduleAgentWorkDrain(session.id, latencyTrace, task.taskId);
  return {
    accepted: true,
    queued: reportAsQueued,
    queuePosition: reportAsQueued ? queuePosition : 0,
    sessionId: session.id,
    task
  };
}

function parentStopCommand(session, message, operation) {
  if (!stopChildren || !isDirectUserOperation(operation) || !session.taskId) return null;
  const command = parseParentChildStop(message);
  return command && store.getTask(session.taskId)?.current_session_id === session.id ? command : null;
}

async function finishParentStop(reference, operation, command) {
  const receipt = await stopChildren(reference, store.getAgentTask(operation.taskId), command);
  const id = `child-stop-receipt:${operation.taskId}`;
  const item = { id, turnId: id, type: "agentMessage", presentationRole: "final_answer", text: receipt.message,
    status: "completed", turnStatus: "completed", createdAt: now(),
    rawMetadataJSON: JSON.stringify({ coordinationEvent: { kind: "receipt" } }) };
  const published = !store.getSessionItem(reference.sessionId, id);
  store.runInTransaction(() => {
    if (published) store.upsertTimelineItemProjection(reference.sessionId, item);
    store.updateAgentTask(operation.taskId, { status: "completed", lastError: null });
    if (operation.deliveryId) store.updateMessageDelivery(operation.deliveryId, { status: "completed", lastError: null });
  });
  if (published) emitEvent("SessionCoordinationMilestone", { turnId: id, item, hasAgentMessage: false }, { sessionId: reference.sessionId });
  if (operation.deliveryId) emitEvent("MessageDeliveryChanged", { delivery: store.getMessageDelivery(operation.deliveryId) }, { sessionId: reference.sessionId });
  return { accepted: true, queued: false, mode: "session-command", sessionId: reference.sessionId, childStop: receipt };
}

  return { sendUnifiedSessionMessage, admitReliableMessage, assertSessionRecoveryMessageBoundary };
}
