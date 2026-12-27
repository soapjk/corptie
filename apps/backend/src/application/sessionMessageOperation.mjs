import { unsupportedAudio } from "./voiceClip.mjs";
import { assertDispatchAuditScope } from "../store/dispatchMemoryAudit.mjs";
import { logError } from "../utils/errorDiagnostics.mjs";
import { isMissingProviderSession } from "./automaticSessionRecovery.mjs";
import { randomUUID } from "node:crypto";
import { assertAbilityMentionSource, hasAbilityMention, isUserConversation, normalizeConversationMessage, userMessageWaitDecision } from "./conversationMessage.mjs";
import { fileDisplayText } from "./conversationFile.mjs";
import { AGENT_PROVIDER_CAPABILITIES, validateConversationSendReceipt } from "../agent-provider/contracts.mjs";
import { assertAgentWorkSessionReference, shouldReportAgentWorkQueued } from "../utils/agentWorkQueue.mjs";
import { normalizeSessionMessageLatencyTrace, logSessionMessageLatency } from "../utils/sessionMessageLatency.mjs";
import { isClearCommand, parseSlashCommand } from "../commands/unifiedCommands.mjs";
import { workspaceTransitionBlocksWork } from "../runtime/workspaceTransitionBarrier.mjs";
import { sessionHasActiveRun } from "../utils/sessionPresentation.mjs";
import { waitForProviderAcknowledgement } from "./providerDispatchDeadline.mjs";
import { writeConversationFact } from "./conversationPersistence.mjs";
import { parseParentChildStop } from "./parentChildStop.mjs";
import { isDirectUserOperation } from "./manualChildStop.mjs";

// Provider-neutral message admission and dispatch. Delivery/Turn authority and
// the queue remain existing services; this module defines their ordered use.
export function createSessionMessageOperation({
  maintenance, sessionAbilityPreferences,
  store, requireSessionReference, agentProviderRegistry, sessionChannelService,
  resolveSessionChannelRequest, collaborationCore,
  sessionBindingReadinessProbe, sessionApplicationService, emitEvent, now,
  decorateSessionForClient, chatResourceService, providerTurnResponseWatchdog,
  onTurnAccepted = () => {}, readDeviceMessageGrant,
  ensureCollaborationAgentForSession, admitActiveUserMessage, publishSessionItem, registerRuntimeQueuedWork,
  runtimeQueuePosition, publishProviderEventOutbox, scheduleAgentWorkDrain,
  scheduleMemoryExtraction = null, stopChildren = null, providerDispatchTimeoutMs = undefined
}) {
const confirmationIntents = new Map();
const waitForDispatchReceipt = receipt => waitForProviderAcknowledgement(receipt, providerDispatchTimeoutMs);

async function recordDispatchError(error, sessionId, deliveryId, status, operationId) {
  const context = { sessionId, operationId, messageId: deliveryId, stage: error.stage ?? "provider_dispatch" };
  logError("message.dispatch", error, context);
  try {
    const failed = await writeConversationFact(store, "recordMessageDispatchFailure", [{sessionId, deliveryId, status, message: error.message}]);
    if (failed.delivery) error.deliveryStatus = failed.delivery.status;
  } catch (writeError) {
    logError("message.dispatch.failure-write", writeError, context);
  }
}

async function beforeMessageDispatch(action) {
  try {
    return await action();
  } catch (error) {
    if (error.outcome === "not_submitted" && !error.dispatchState) error.dispatchState = "not_sent";
    throw error;
  }
}

function captureDeviceGrant(source) {
  return source?.type === "remote-client" && readDeviceMessageGrant
    ? { ...source, messageGrantRevision: readDeviceMessageGrant(source.deviceId) } : source;
}

function assertDeviceGrantCurrent(source) {
  if (source.type === "remote-client" && readDeviceMessageGrant
      && readDeviceMessageGrant(source.deviceId) !== source.messageGrantRevision) {
    throw Object.assign(new Error("Device authorization changed before dispatch."), {
      code: "DEVICE_REVOKED", dispatchState: "not_sent"
    });
  }
}

function assertSendTarget(reference, logical = reference.metadata.logicalRoute) {
  if (reference.metadata.session.deleting || logical?.deleting)
    throw Object.assign(new Error("会话已进入删除流程，无法发送消息。"), {
      code: "SESSION_NOT_AVAILABLE", statusCode: 409, dispatchState: "not_sent"
    });
}

function captureActiveMessageBinding(sessionId, identity) {
  const reference = sessionBindingReadinessProbe.activeReference(sessionId);
  const assertBinding = reference && sessionBindingReadinessProbe.dispatchGuard(reference);
  const grant = captureDeviceGrant({ type: "remote-client", deviceId: identity.deviceId });
  return { sessionId: reference?.sessionId ?? sessionId, reference, assertCurrent() {
    assertDeviceGrantCurrent(grant);
    if (reference) {
      assertSendTarget(reference);
      store.assertOrdinarySendAllowed?.(reference);
    }
    assertBinding?.();
  } };
}

async function sendUnifiedSessionMessage(sessionId, input, source = { type: "desktop" }, options = {}) {
  const { activeAdmission, selectedMode, onChannelAccepted, ...sendOptions } = options;
  activeAdmission?.assertBindingCurrent();
  if (!options.fromAgentWorkQueue && !options.agentTask) source = captureDeviceGrant(source);
  const message = normalizeConversationMessage(input);
  const value = message.text;
  const mentioned = hasAbilityMention(message);
  if (mentioned) {
    assertAbilityMentionSource({ kind: "user", source });
    if (options.fromAgentWorkQueue || options.agentTask) {
      assertAbilityMentionSource(options.fromAgentWorkQueue && options.agentTask);
    }
  }
  let reference = activeAdmission?.reference ?? (!options.fromAgentWorkQueue ? sessionBindingReadinessProbe.activeReference?.(sessionId) : null)
    ?? await beforeMessageDispatch(() => requireSessionReference(sessionId, { includeLogicalRoute: true }));
  assertSendTarget(reference);
  const directAdmission = !options.fromAgentWorkQueue && !options.agentTask && isUserConversation({ kind: "user", source });
  const slashCommand = parseSlashCommand(value);
  if ((message.audio || message.files) && (slashCommand || isClearCommand(value))) {
    throw Object.assign(new Error("请单独发送斜杠命令。"), { code: "INVALID_COMMAND_ARGUMENTS", statusCode: 400 });
  }
  if (!directAdmission || slashCommand || isClearCommand(value)) store.assertOrdinarySendAllowed?.(reference);
  if (!directAdmission && !activeAdmission) await beforeMessageDispatch(() => assertSessionRecoveryMessageBoundary(reference));
  if (message.audio && !agentProviderRegistry.supports(reference.providerId, AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND_AUDIO)) {
    throw unsupportedAudio();
  }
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
  const queuedStop = options.agentTask && await beforeMessageDispatch(() => parentStopCommand(before, message, options.agentTask));
  if (queuedStop) return finishParentStop(reference, options.agentTask, queuedStop);
  const latencyTrace = normalizeSessionMessageLatencyTrace(
    options.latencyTrace ?? source.latencyTrace ?? {},
    { sessionId: publicSessionId }
  );
  if (options.fromAgentWorkQueue !== true && !options.agentTask && await parentStopCommand(before, message, { kind: "user", source })) {
    return enqueueUserAgentWork(before, message, source, latencyTrace, reference);
  }

  const confirmation = directAdmission && await resolveConfirmation(reference, message, source);
  if (confirmation) return confirmation;

  if (directAdmission && !slashCommand && !isClearCommand(value)) {
    const freshIntent = !source.messageId && !source.deliveryId && !source.clientReceipt;
    return admitResolvedMessage(reference, message, source, latencyTrace, undefined, freshIntent);
  }
  if (directAdmission) await beforeMessageDispatch(() => assertSessionRecoveryMessageBoundary(reference));

  // A successful probe is scoped to the exact logical Session + Binding
  // generation. Reuse that proof until Provider restart, route replacement,
  // or a failed dispatch invalidates it; ordinary messages must not resume the
  // same Provider thread merely to rediscover that it is still present.
  const bindingStartedAt = Date.now();
  logSessionMessageLatency(latencyTrace, "binding_verification_started");
  // Coordination executes through BackgroundAgent, not this Session's native
  // conversation thread. An empty historical thread has no resumable rollout.
  const hostExecution = activeAdmission?.superAgentEnabled ?? selectedMode ?? await beforeMessageDispatch(() =>
    sessionApplicationService.coordinationTurns?.enabled(reference, options.agentTask?.source ?? source)) === true;
  if (hostExecution && !sessionApplicationService.coordinationTurns.supported(reference.providerId)) {
    throw Object.assign(new Error("Provider does not support background coordination execution."), {
      code: "PROVIDER_CAPABILITY_UNSUPPORTED", dispatchState: "not_sent"
    });
  }
  const discussion = await beforeMessageDispatch(() => sessionApplicationService.requiresWorkspaceDiscussion?.(reference, { source, options }));
  const uncertainHistory = reference.metadata?.providerMetadata?.historyHandoff?.delivery;
  if (!hostExecution && !discussion && uncertainHistory) {
    const prior = await store.getMessageDelivery(uncertainHistory);
    if (prior?.providerAcknowledgedAt) {
      await store.updateProviderHistoryDelivery(reference.bindingId, uncertainHistory, "accepted");
    } else if (prior && (source.deliveryId ?? options.agentTask?.source?.deliveryId) === uncertainHistory) {
      throw Object.assign(new Error("The previous message may already have reached the Provider."), { code: "MESSAGE_DELIVERY_ALREADY_CLAIMED", dispatchState: "unknown" });
    } else if (prior?.status === "dispatching") {
      throw Object.assign(new Error("The previous history delivery is still dispatching."), { code: "SESSION_BUSY", dispatchState: "not_sent" });
    } else {
      const trigger = source.deliveryId ?? options.agentTask?.source?.deliveryId;
      const recovered = await sessionApplicationService.recoverUnavailableSession({
        sessionId, reference, error: { replacementReason: "uncertain-history-delivery" },
        context: { idempotencyKey: trigger ?? uncertainHistory, recoveryKind: trigger ? "message" : "restart" }
      });
      reference = recovered.reference;
      before = reference.metadata.session;
    }
  }
  const bindingVerification = activeAdmission || hostExecution || discussion ? { ready: true }
    : await beforeMessageDispatch(() => sessionBindingReadinessProbe.verify(routedSessionId, {
      reuseReady: true, logicalSessionId: reference.logicalSessionId, triggerDeliveryId: source.deliveryId ?? options.agentTask?.source?.deliveryId ?? null
    }));
  logSessionMessageLatency(latencyTrace, "binding_verification_completed", { durationMs: Date.now() - bindingStartedAt });
  if (bindingVerification.ready !== true) {
    const error = new Error(
      bindingVerification.readiness?.message ?? "The Provider Session is unavailable."
    );
    error.code = "SESSION_NOT_READY";
    error.reason = bindingVerification.readiness?.reasonCode ?? "PROVIDER_SESSION_UNAVAILABLE";
    error.safeToRetry = true;
    error.dispatchState = "not_sent";
    const deliveryId = source.deliveryId ?? options.agentTask?.source?.deliveryId;
    if (deliveryId && !userMessageWaitDecision(options.agentTask, error)) {
      await recordDispatchError(error, routedSessionId, deliveryId, "failed", options.agentTask?.operationId);
    }
    throw error;
  }

  if (bindingVerification.recoveredBindingId) {
    reference = await beforeMessageDispatch(() => requireSessionReference(sessionId));
    before = reference.metadata.session;
    if (options.agentTask) assertAgentWorkSessionReference(options.agentTask, reference);
  }

  const assertBindingCurrent = !activeAdmission && !hostExecution && !discussion ? sessionBindingReadinessProbe.dispatchGuard?.(reference) : undefined;
  const assertDispatchCurrent = () => {
    store.assertOrdinarySendAllowed?.(reference);
    assertBindingCurrent?.();
    activeAdmission?.assertBindingCurrent();
    assertDeviceGrantCurrent(source);
    const grant=source.checklistContinuation?.deviceGrant;
    const projectGrant=source.projectAdvance?.scope?.deviceGrant;
    if (source.type==="mailbox_event" && projectGrant) assertDeviceGrantCurrent({type:"remote-client",...projectGrant});
    if (source.type==="mailbox_event" && grant) assertDeviceGrantCurrent({type:"remote-client",...grant});
  };
  assertDispatchCurrent();

  // A queued user message is already admitted. Check its current grants
  // without reactivating anything the user disabled while it was waiting.
  if (mentioned && options.fromAgentWorkQueue) {
    let abilities;
    try {
      ({ abilities } = await sessionAbilityPreferences.inspect(publicSessionId));
    } catch (error) {
      throw Object.assign(error, { dispatchState: "not_sent" });
    }
    for (const { targetType, targetId } of message.mentions) {
      if (targetType !== "mcp" && targetType !== "skill") continue;
      const ability = abilities.find(item => item.kind === targetType && item.id === targetId);
      if (!ability?.available || ability.disabled) {
        throw Object.assign(new Error("Mentioned ability is no longer available in this Session."), {
          code: "CAPABILITY_NOT_AVAILABLE", dispatchState: "not_sent", statusCode: 403
        });
      }
    }
    assertDispatchCurrent();
  }

  if (slashCommand && !(isClearCommand(value) && message.images.length === 0) && options.fromAgentWorkQueue !== true && !options.agentTask
      && ["desktop", "feishu", "remote-client"].includes(source.type)) {
    if (message.images.length > 0) {
      throw Object.assign(new Error("斜杠命令不支持附带图片，请单独发送命令。"), {
        code: "INVALID_COMMAND_ARGUMENTS", statusCode: 400
      });
    }
    if (workspaceTransitionBlocksWork(await store.getLogicalSessionByLegacySessionId(routedSessionId))) {
      throw Object.assign(new Error("会话正在切换工作目录，请完成后再执行命令。"), {
        code: "SESSION_BUSY", statusCode: 409
      });
    }
    if (["compact", "review", "model", "reasoning", "rename"].includes(slashCommand.name)
        && (sessionHasActiveRun(before) || await store.hasUnsettledSessionTurn(routedSessionId))) {
      throw Object.assign(new Error(`/${slashCommand.name} 请在当前执行结束后使用。`), {
        code: "SESSION_BUSY", statusCode: 409
      });
    }
    if (slashCommand.name === "compact") scheduleMemoryExtraction?.(routedSessionId, "pre_compaction");
    const requestId = slashCommand.name === "goal" ? source.syncCommandId ?? source.requestId ?? source.clientReceipt?.requestId : null;
    const id = `command:${requestId ?? randomUUID()}`;
    const result = await sessionApplicationService.executeCommand(sessionId, slashCommand, { before, source, commandId:id });
    const item = {
      id, turnId: id, turnStatus: "completed", type: "commandExecution",
      title: `/${slashCommand.name}`, text: result.text, status: "completed", createdAt: now(),
      sourceType: "session_command"
    };
    emitEvent("SessionCommandCompleted", { item }, { sessionId: routedSessionId, source });
    return { accepted: true, mode: "session-command", sessionId: publicSessionId, warning: result.text, commandMessageId: id };
  }

  if (options.fromAgentWorkQueue !== true) {
    const presented = await decorateSessionForClient(before);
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
    await store.clearItems(routedSessionId);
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
  if (options.agentTask && (hostExecution || !sessionApplicationService.coordinationTurns) && await beforeMessageDispatch(() => sessionApplicationService.coordinationRequests?.accepts(reference, source, hostExecution))) {
    const request = await sessionApplicationService.coordinationRequests.admit(reference, message, source,
      await beforeMessageDispatch(() => store.getMessageDelivery(source.deliveryId ?? options.agentTask.source?.deliveryId)), options.agentTask);
    return { accepted: true, queued: false, requestId: request.request_id, sessionId: routedSessionId };
  }
  const deliveryId = source.deliveryId ?? options.agentTask?.source?.deliveryId ?? null;
  // An active admission owns either the live user lane or the authorized
  // channel batch. Other dispatches still need a transactional claim.
  let claim, auditProjection;
  const claimDispatch = async (auditRecords, authorizedReference = reference) => {
    assertDispatchCurrent();
    try {
      if (activeAdmission) {
        const { delivery } = activeAdmission;
        if (claim || delivery.deliveryId !== deliveryId || delivery.sessionId !== routedSessionId
            || delivery.bindingId !== reference.bindingId || delivery.routingVersion !== reference.routingVersion) {
          throw Object.assign(new Error("Active message dispatch no longer owns this route."), { code: "SESSION_BINDING_CHANGED", dispatchState: "not_sent" });
        }
        if (auditRecords?.length) {
          assertDispatchAuditScope(auditRecords, authorizedReference.metadata.session);
          auditProjection = Promise.resolve(activeAdmission.projection).then(() => store.stageActiveMessageAudits({
            sessionId: routedSessionId, deliveryId, startedAt: delivery.lastAttemptAt, auditRecords
          })).catch(error => logError("message.dispatch.audit", error, { sessionId: routedSessionId, deliveryId }));
        }
        claim = { allowed: true, delivery };
      } else {
        claim = await store.beginMessageDispatch({ sessionId: routedSessionId, deliveryId,
          reference: databaseReference(reference), startedAt: now(), auditRecords, rerouteUnsent: true });
      }
    } catch (error) {
      if (error.outcome === "not_submitted" || error.outcome === "unknown" || error.committed === true) {
        Object.assign(error, { stage: "message_dispatch_claim", dispatchState: "not_sent", deliveryId });
      }
      throw error;
    }
    if (claim.code === "MESSAGE_DELIVERY_REROUTE_UNSAFE") {
      throw Object.assign(new Error("消息已有投递记录，无法在新的会话绑定中自动重发。"), { code: claim.code, dispatchState: "unknown" });
    }
    if (!claim.allowed) throw Object.assign(new Error("Queued message cannot enter Provider dispatch."), {
      code: claim.code, statusCode: 409,
      ...(claim.code === "MESSAGE_DELIVERY_ALREADY_CLAIMED" ? { dispatchState: "unknown", deliveryStatus: claim.delivery?.status } : { dispatchState: "not_sent" })
    });
    logSessionMessageLatency(latencyTrace, "provider_dispatch_started", { providerId: reference.providerId });
  };
  const deferClaim = deliveryId && sessionApplicationService.sendMessageWithClaim;
  if (!deferClaim) await claimDispatch();
  let result;
  let receipt;
  try {
    const resolved = await resolvedConversationMessage(reference, message, latencyTrace);
    assertDispatchCurrent();
    const context = { before, latencyTrace, superAgentEnabled: hostExecution, ordinaryDispatch:activeAdmission?.ordinaryDispatch,
      ...(activeAdmission && { directUserIntentContext: activeAdmission.directUserIntentContext }),
      options: sendOptions, source, submit: options.submit, idempotencyKey: deliveryId,
      assertDispatchCurrent, waitForProviderAcknowledgement: waitForDispatchReceipt };
    const sendReceipt = deferClaim
      ? await sessionApplicationService.sendMessageWithClaim(sessionId, resolved, context, claimDispatch, activeAdmission?.reference)
      : await sessionApplicationService.sendMessage(sessionId, resolved, context, null, activeAdmission?.reference);
    result = validateConversationSendReceipt(sendReceipt);
    logSessionMessageLatency(latencyTrace, "provider_dispatch_completed", {
      providerId: reference.providerId, turnId: result.turnId, delivery: result.delivery
    });
    if (result.delivery === "accepted") activeAdmission?.submitted?.resolve(result);
    else activeAdmission?.submitted?.reject(Object.assign(new Error("Provider 未确认收到消息，投递结果待确认。"), {
      code: "COMMAND_OUTCOME_UNCERTAIN", dispatchState: "unknown", stage: "provider_dispatch"
    }));
    const dispatchReceipt = { sessionId: routedSessionId, deliveryId,
      reference: databaseReference(reference), result: databaseSendReceipt(result), timestamp: now(),
      operation: options.agentTask ? { operationId: options.agentTask.operationId, startedAt: options.agentTask.startedAt ?? null } : null };
    const admission = activeAdmission?.projection?.catch(cause => {
      throw Object.assign(new Error("投递记录尚未保存。", {cause}), {code:"COMMAND_OUTCOME_UNCERTAIN", dispatchState:"unknown"});
    });
    const saving = writeConversationFact(store, "recordMessageDispatchReceipt", [dispatchReceipt],
      { after: auditProjection ? Promise.all([admission, auditProjection]) : admission });
    if (result.delivery === "accepted") onChannelAccepted?.(result.turnId);
    receipt = await saving;
  } catch (error) {
    // The transport still owns this prompt. Let the queue persist one receipt
    // wait against the original claim. Do not publish a failed admission or
    // invent a terminal Turn while the first Provider event is in flight.
    if (claim?.allowed && !result && error.code === "PROVIDER_DISPATCH_TIMEOUT"
        && !["not_sent", "not_dispatched"].includes(error.dispatchState)) {
      throw Object.assign(error, { dispatchAttempted: true, dispatchState: "unknown",
        deliveryId, bindingId: reference.bindingId, routingVersion: reference.routingVersion });
    }
    // The queue owns the admission response when a temporary wait races a claim.
    const waiting = !claim?.allowed && userMessageWaitDecision(options.agentTask, error);
    if (!waiting) activeAdmission?.submitted?.reject(error);
    if (error.code === "COMMAND_OUTCOME_UNCERTAIN") throw error;
    if (activeAdmission?.projection) await activeAdmission.projection;
    if (!claim?.allowed) {
      if (!error.dispatchState) error.dispatchState = "not_sent";
      throw error;
    }
    // A database acknowledgement can be lost after commit. Neither a retry nor
    // a compensating failure write is justified without a new durable proof.
    if ((result && (error.code === "SESSION_BUSY" || error.outcome === "not_submitted" || error.storageBusy || error.code === "STORE_WRITE_NOT_COMMITTED"))
        || (error.dispatchState !== "not_sent" && (error.outcome === "unknown" || error.committed === true))) {
      Object.assign(error, { stage: "message_dispatch_receipt", dispatchState: "unknown", deliveryId,
        providerTurnId: result?.turnId ?? null });
      throw error;
    }
    if (error.code === "PROVIDER_SEND_RECEIPT_CORRELATION_CONFLICT") {
      error.dispatchState = "unknown";
      error.stage = "provider_dispatch";
    }
    if (isMissingProviderSession(error)) {
      sessionBindingReadinessProbe.invalidateBinding(reference);
    }
    // Once dispatch owns the delivery, only reconcile its outcome.
    error.dispatchAttempted = true;
    if (claim.delivery && options.agentTask && ["not_sent", "not_dispatched"].includes(error.dispatchState)) {
      // Release or fail the task and its exact delivery together.
      error.unsentDeliveryId = deliveryId;
    } else if (claim.delivery) {
      await recordDispatchError(error, routedSessionId, deliveryId, "failed", options.agentTask?.operationId);
    }
    throw error;
  }
  const providerTurnId = result.turnId;
  const dispatchAccepted = receipt.accepted;
  if (receipt.execution) {
    providerTurnResponseWatchdog.watch(receipt.execution);
    onTurnAccepted(receipt.execution);
  }
  if (!dispatchAccepted && !["running", "blocked", "completed", "failed", "cancelled"].includes(receipt.turnStatus)) {
    throw Object.assign(new Error("Provider did not acknowledge the message; it was not resent automatically."), {
      code: "PROVIDER_RECEIPT_MISSING", dispatchState: "unknown", deliveryStatus: "failed"
    });
  }
  if (dispatchAccepted) logSessionMessageLatency(latencyTrace, "session_execution_started", {
    providerId: reference.providerId, turnId: providerTurnId
  });
  if (dispatchAccepted && !["completed", "failed", "cancelled"].includes(receipt.turnStatus)) {
    emitEvent("SessionRunStarted", { sessionId: routedSessionId, logicalSessionId: reference.logicalSessionId, source },
      { sessionId: routedSessionId, source });
  }
  return {
    accepted: dispatchAccepted,
    cleared: false,
    sessionId: publicSessionId,
    legacySessionId: routedSessionId,
    result
  };
}

async function resolveConfirmation(reference, message, source) {
  if (message.audio || message.files || message.images.length) return null;
  const reply = collaborationConfirmationReply(message.text);
  if (!reply) return null;
  store.assertOrdinarySendAllowed?.(reference);
  const sessionId = reference.logicalSessionId ?? reference.sessionId;
  const receipt = source.clientReceipt;
  const key = receipt && JSON.stringify([receipt.deviceId, receipt.requestId]);
  let intent = key && confirmationIntents.get(key);
  if (intent && (intent.payloadHash !== receipt.payloadHash || intent.sessionId !== sessionId)) {
    throw Object.assign(new Error("Confirmation request identity changed."), { code: "IDEMPOTENCY_CONFLICT", statusCode: 409 });
  }
  if (!intent) {
    const route = sessionChannelService?.pendingRequestForSession?.(sessionId);
    if (!route) return null;
    intent = { requestId: route.requestId, sessionId, payloadHash: receipt?.payloadHash };
    if (key) {
      confirmationIntents.set(key, intent);
      setTimeout(() => confirmationIntents.delete(key), Math.max(1, Date.parse(receipt.expiresAt) - Date.now())).unref();
    }
  }
  assertDeviceGrantCurrent(source);
  let request;
  try {
    request = await resolveSessionChannelRequest(intent.requestId, reply === "confirm", source, sessionId);
  } catch (error) {
    throw Object.assign(new Error(error.message, { cause: error }), {
      code: error.code, statusCode: error.statusCode, outcome: error.outcome, confirmationReply: true
    });
  }
  return { accepted: true, mode: "session-channel-authorization", sessionId, channelRequest: request };
}

// Durable admission can queue ordinary messages before Provider startup.
async function admitReliableMessage(sessionId, input, source, latencyTrace = null, onScheduled, freshIntent = false, interactionSubmission = null) {
  source = captureDeviceGrant(source);
  const reference = sessionBindingReadinessProbe.activeReference?.(sessionId) ?? await requireSessionReference(sessionId, { includeLogicalRoute: true });
  assertSendTarget(reference);
  const message = normalizeConversationMessage(input);
  const confirmation = !interactionSubmission && !source.clientReceipt?.retryRejectedAt && await resolveConfirmation(reference, message, source);
  if (confirmation) return confirmation;
  return admitResolvedMessage(reference, message, source, latencyTrace, onScheduled, freshIntent, interactionSubmission);
}

async function admitResolvedMessage(reference, message, source, latencyTrace, onScheduled, freshIntent = false, interactionSubmission = null) {
  if (message.images.some(image => image.referenceId)) {
    // Pinned requests require durable transactional authorization before live dispatch.
    freshIntent = false;
  }
  if (parseSlashCommand(message.text)) throw Object.assign(new Error("Use the explicit command endpoint"), {
    code: "INVALID_MESSAGE", statusCode: 400
  });
  let waiting = false;
  try {
    store.assertOrdinarySendAllowed?.(reference);
    // The context publisher owns refresh. Admission need not wait for it.
    if (!sessionApplicationService.publishedContexts && sessionBindingReadinessProbe.prepareForDispatch
        && (freshIntent || (reference.ordinaryScopeEpoch != null
          && reference.ordinaryScopeEpoch !== store.ordinaryMessageEpoch?.(reference)))) {
      reference = await sessionBindingReadinessProbe.prepareForDispatch(reference);
    }
  } catch (error) {
    if (!userMessageWaitDecision({ kind: "user", source }, error)) throw error;
    waiting = true;
  }
  const logical = reference.metadata.logicalRoute ?? (reference.logicalSessionId
    ? await store.getLogicalSession(reference.logicalSessionId)
    : await store.getLogicalSessionByLegacySessionId(reference.sessionId));
  assertSendTarget(reference, logical);
  if (reference.metadata.session.archived || reference.metadata.session.deletedAt || logical?.archived || logical?.deletedAt || !logical?.activeBinding || logical.activeBinding.state !== "active") {
    throw Object.assign(new Error("Session is not available"), { code: "SESSION_NOT_AVAILABLE", statusCode: 409 });
  }
  if (!isUserConversation({ kind: "user", source }) && workspaceTransitionBlocksWork(logical)) throw Object.assign(new Error("Session is transitioning"), {
    code: "SESSION_BUSY", statusCode: 503
  });
  if (!interactionSubmission && await parentStopCommand(reference.metadata.session, message, { kind: "user", source })) {
    return enqueueUserAgentWork(reference.metadata.session, message, source, null, reference, logical, onScheduled);
  }
  for (const capability of [AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND,
    ...(message.audio ? [AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND_AUDIO] : []),
    ...(message.images.length ? [AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND_IMAGE] : [])]) {
    if (!agentProviderRegistry.supports(reference.providerId, capability)) {
      throw Object.assign(new Error("Provider capability unavailable"), { code: "CAPABILITY_UNSUPPORTED", statusCode: 409 });
    }
  }
  return enqueueUserAgentWork(reference.metadata.session, message, source, latencyTrace, reference, logical, onScheduled,
    freshIntent, waiting || Boolean(logical.transitionState), interactionSubmission);
}

async function assertSessionRecoveryMessageBoundary(reference) {
  const logicalSessionId = reference?.logicalSessionId ?? null;
  const legacySessionId = reference?.sessionId ?? null;
  const logical = logicalSessionId
    ? await store.getLogicalSession(logicalSessionId)
    : legacySessionId
      ? await store.getLogicalSessionByLegacySessionId(legacySessionId)
      : null;
  assertSendTarget(reference, logical);
  if (logical?.transitionState !== "sessionRecovery") return;
  const error = new Error("The Session is recovering. Sending messages is temporarily unavailable.");
  error.code = "SESSION_BUSY";
  error.reason = "sessionRecovery";
  error.dispatchState = "not_sent";
  throw error;
}

function collaborationConfirmationReply(value) {
  const normalized = String(value ?? "").trim().toLowerCase();
  if (["确认", "确认发送", "发送", "同意", "yes", "y", "confirm", "approve"].includes(normalized)) return "confirm";
  if (["取消", "拒绝", "不发送", "否", "no", "n", "reject", "cancel"].includes(normalized)) return "reject";
  return null;
}


async function resolvedConversationMessage(reference, input, latencyTrace) {
  let message = normalizeConversationMessage(input);
  const startedAt = Date.now();
  if (message.files) message = { ...message, resolvedFiles: await chatResourceService.resolveFiles(reference, message.files) };
  if (message.audio) message = { ...message, audio: await chatResourceService.resolveAudio(reference, message.audio) };
  if (!message.images.length) return message;
  logSessionMessageLatency(latencyTrace, "attachments_started", { count: message.images.length });
  const images = new Array(message.images.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(4, images.length) }, async () => {
    while (next < message.images.length) {
      const index = next++;
      const image = message.images[index];
      const stored = await chatResourceService.readImage(reference, image.managedPath,
        image.referenceId ? { expectedPin: image, forSubmission: true } : undefined);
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
  return { ...message, images };
}

async function enqueueUserAgentWork(session, input, source, latencyTrace = null, reference = null, knownRoute = null, onScheduled, freshIntent = false, waiting = false, interactionSubmission = null) {
  const normalized = normalizeConversationMessage(input);
  const pinned = normalized.images.some(image => image.referenceId);
  const mentioned = hasAbilityMention(normalized);
  if (mentioned) assertAbilityMentionSource({ kind: "user", source });
  // All durable admission paths converge here, including queued desktop work.
  const message = pinned
    ? await beforeMessageDispatch(() => chatResourceService.bindMessageImages(reference, normalized))
    : normalized;
  const activeRun = sessionHasActiveRun(session);
  // Explicit grants must commit before any live dispatch can use them.
  const active = !interactionSubmission && !mentioned && !pinned && !normalized.audio && !normalized.files && (!sessionApplicationService.publishedContexts || sessionApplicationService.publishedContexts.current(reference))
    && admitActiveUserMessage && (source.clientReceipt || ["desktop", "feishu"].includes(source.type)) && (!activeRun || freshIntent && reference?.ordinaryDispatch) && !parseParentChildStop(message)
    && reference && reference === sessionBindingReadinessProbe.activeReference?.(session.id);
  const agent = active && session.agentId ? { agentId: session.agentId }
    : await collaborationCore.getAgentForSession(session.id) ?? await ensureCollaborationAgentForSession(session);
  if (!agent) {
    const error = new Error("Session does not have an Agent identity.");
    error.code = "AGENT_NOT_FOUND";
    throw error;
  }
  const logical = knownRoute ?? (reference?.logicalSessionId
    ? await store.getLogicalSession(reference.logicalSessionId)
    : await store.getLogicalSessionByLegacySessionId(session.id));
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
  logSessionMessageLatency(latencyTrace, "admission_write_requested");
  const admission = {
    ...(interactionSubmission && {interactionSubmission}),
    deliveryId,
    messageId,
    sessionId: session.id,
    binding,
    agentId: agent.agentId,
    text: message.text,
    content: message,
    title: source.type === "feishu" ? "IMgateway" : "User",
    source: { ...persistedSource },
    createdAt: now()
  };
  const mode = reference && sessionApplicationService.coordinationTurns
    ? await sessionApplicationService.coordinationTurns.enabled(reference, source) : undefined;
  const liveItem = {
    id: messageId, type:"userMessage", title:admission.title, text:fileDisplayText(message.text, message.files), images:message.images,
    turnId:`delivery:${deliveryId}`, turnStatus:"inProgress", createdAt:admission.createdAt,
    rawMetadataJSON: source.syncCommandId ? JSON.stringify({commandId:source.syncCommandId,clientMessageId:source.syncClientMessageId}) : null
  };
  let announced = false;
  const onDispatch = (startedAt, error) => {
    if (!announced) return;
    const item = { ...liveItem, createdAt: startedAt ?? liveItem.createdAt,
      ...(error ? {status:"failed", userMessageStatus:"failed", turnStatus:"failed",
        processingError:error.code || "MESSAGE_ADMISSION_FAILED"} : {status:"dispatching", userMessageStatus:"preparing"}) };
    publishSessionItem?.(session.id, item);
    return item;
  };
  const prepared = active && !waiting && freshIntent && mode !== true && reference.ordinaryDispatch;
  const current = () => prepared && store.ordinaryMessageEpoch(reference) === prepared.epoch;
  const ordinary = prepared && current() ? (activeRun ? { ...prepared, busy: true } : prepared) : null;
  if (!interactionSubmission && (publishSessionItem || store.dataRoot) && !pinned) {
    const receipt = source.clientReceipt;
    const previous = !ordinary && receipt && await store.readReliableMessageIntent(receipt.deviceId, receipt.requestId);
    const replay = previous?.record || (!receipt && source.messageId && await store.getMessageDelivery(deliveryId));
    if (!replay && !previous?.commandConflict && !previous?.deleted) {
      assertDeviceGrantCurrent(source);
      announced = true;
    }
  }
  let created;
  try {
    if (active && !waiting) {
      const guard = sessionBindingReadinessProbe.dispatchGuard(reference);
      created = await admitActiveUserMessage(admission, reference, guard, mode, onScheduled, ordinary, onDispatch);
    } else {
      if (pinned || mentioned || interactionSubmission) assertDeviceGrantCurrent(source);
      const write = store.admitUserMessage(admission);
      onScheduled?.();
      created = await write;
    }
  } catch (error) {
    if (error.dispatchState !== "unknown" && error.outcome !== "unknown") onDispatch(null, error);
    throw error;
  }
  logSessionMessageLatency(latencyTrace, created.memoryAccepted ? "admission_accepted_in_memory" : "admission_committed");
  delete persistedSource.clientReceipt;
  if (created.abilityReceipt) {
    const logicalSessionId = created.abilityReceipt.preferences.logicalSessionId;
    emitEvent("SessionAbilitiesChanged", { sessionId: logicalSessionId, receipt: created.abilityReceipt }, { sessionId: logicalSessionId });
  }
  const task = created.task;
  if (created.memoryAccepted || active && created.inserted && task.status === "running") {
    return { accepted: true, inserted: true, memoryAccepted:created.memoryAccepted, projection:created.projection,
      ...(task.status === "queued" && { queued: true }), sessionId: session.id, task };
  }
  if (created.inserted === false && source.clientReceipt) {
    return { accepted: true, sessionId: session.id, task };
  }
  const stop = !interactionSubmission && await parentStopCommand(session, message, task);
  if (stop && reference) {
    if (created.outbox) publishProviderEventOutbox([created.outbox]);
    return finishParentStop(reference, task, stop);
  }
  if (!waiting && reference && mode !== false && await sessionApplicationService.coordinationRequests?.accepts(reference, source, mode)) {
    const request = await sessionApplicationService.coordinationRequests.admit(reference, message, persistedSource,
      await store.getMessageDelivery(deliveryId), task);
    if (created.outbox) publishProviderEventOutbox([created.outbox]);
    return { accepted: true, queued: false, queuePosition: 0, sessionId: session.id,
      requestId: request.request_id, task: await store.getAgentTask(task.operationId) };
  }
  registerRuntimeQueuedWork(session.id, task.operationId, mode);
  const queuePosition = created.queuePosition ?? (source.clientReceipt ? null : await runtimeQueuePosition(session.id, task.operationId, { newlyAdmitted: created.inserted === true }));
  logSessionMessageLatency(latencyTrace, "task_enqueued", { queuePosition });
  if (created.outbox) publishProviderEventOutbox([created.outbox]);
  emitEvent("AgentWorkQueued", { sessionId: session.id, task, queuePosition, source: persistedSource }, { sessionId: session.id, source: persistedSource });
  scheduleAgentWorkDrain(session.id, latencyTrace, task.operationId);
  // The client receipt carries no queue position. Only inspect running work
  // for callers that consume the queue presentation, after dispatch is scheduled.
  if (source.clientReceipt) return { accepted: true, inserted: created.inserted, sessionId: session.id, task };
  const running = !waiting && !activeRun && await store.getRunningAgentTaskForSession(session.id);
  const reportAsQueued = waiting || shouldReportAgentWorkQueued({
    sessionHasActiveRun: activeRun,
    hasRunningTask: Boolean(running && running.operationId !== task.operationId),
    queuedTasksAhead: Math.max(0, queuePosition - 1)
  });
  return {
    accepted: true,
    queued: reportAsQueued,
    queuePosition: reportAsQueued ? queuePosition : 0,
    sessionId: session.id,
    task
  };
}

async function parentStopCommand(session, message, operation) {
  if (!stopChildren || !isDirectUserOperation(operation) || !session.workerSessionId) return null;
  const command = parseParentChildStop(message);
  if (!command) return null;
  const worker = await store.getWorkerSession(session.workerSessionId);
  return !worker?.deletion_status && worker?.legacy_session_id === session.id ? command : null;
}

async function finishParentStop(reference, operation, command) {
  const receipt = await stopChildren(reference, await beforeMessageDispatch(() => store.getAgentTask(operation.operationId)), command);
  const id = `child-stop-receipt:${operation.operationId}`;
  const item = { id, turnId: id, type: "agentMessage", presentationRole: "final_answer", text: receipt.message,
    status: "completed", turnStatus: "completed", createdAt: now(),
    rawMetadataJSON: JSON.stringify({ coordinationEvent: { kind: "receipt" } }) };
  const { published, delivery } = await store.completeParentStopMessage({ sessionId: reference.sessionId,
    operationId: operation.operationId, deliveryId: operation.deliveryId ?? null, item });
  if (published) emitEvent("SessionCoordinationMilestone", { turnId: id, item, hasAgentMessage: false }, { sessionId: reference.sessionId });
  if (delivery) emitEvent("MessageDeliveryChanged", { delivery }, { sessionId: reference.sessionId });
  return { accepted: true, queued: false, mode: "session-command", sessionId: reference.sessionId, childStop: receipt };
}

  return {
    sendUnifiedSessionMessage: maintenance ? maintenance.guard(sendUnifiedSessionMessage) : sendUnifiedSessionMessage,
    admitReliableMessage: maintenance ? maintenance.guard(admitReliableMessage) : admitReliableMessage,
    captureActiveMessageBinding, assertSessionRecoveryMessageBoundary
  };
}

// SessionReference.metadata may hold runtime services. The database protocol is
// deliberately limited to immutable routing identity, never a closure or handle.
function databaseReference(reference) {
  return Object.fromEntries(["sessionId", "logicalSessionId", "providerId", "providerSessionId", "bindingId", "routingVersion"]
    .filter(key => reference[key] != null).map(key => [key, reference[key]]));
}

function databaseSendReceipt(receipt) {
  return Object.fromEntries(["turnId", "nativeTurnId", "delivery", "sessionId", "logicalSessionId", "providerId", "providerSessionId", "bindingId", "routingVersion"]
    .filter(key => receipt[key] != null).map(key => [key, receipt[key]]));
}
