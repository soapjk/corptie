import { redactInlineSecrets } from "../utils/providerRawMetadata.mjs";
import { childManagementRelation } from "../application/childManagementRoute.mjs";
import { collaborationProjectPresentation } from "./collaborationProjectPresentation.mjs";
import { userMessageStatusForAgentWork, agentWorkExecutionBlock } from "../utils/agentWorkQueue.mjs";
import { messageDomainHandlers } from "../store/messageDomainCommands.mjs";
import { isMailboxOperation } from "../application/mailboxTimelinePolicy.mjs";

// Synchronous database projection used inside the product-event Worker transaction.
// Eligibility calls the pure handlers directly, never the asynchronous HTTP facade.
export function createCollaborationTimelinePresentation({ store, sessionChannelService }) {
  function agentWorkTimelineItem(task, sessionId, queuePosition = null) {
    if (isMailboxOperation(task)) return null;
    if (!task?.operationId || task.source?.deleted === true || task.source?.batchedInto || task.source?.mailboxDisposition) return null;
    const presentation = collaborationPresentationForTask(task, sessionId);
    const userMessageStatus = userMessageStatusForAgentWork(task.status, task.targetTurnId ?? null,task.source?.dispatchBlock);
    const canonicalId = task.kind === "user"
      ? (task.source?.messageId ?? task.operationId)
      : `work:${task.operationId}`;
    return {
      id: canonicalId,
      ...(task.kind === "user" && task.source?.syncCommandId && {
        commandId: task.source.syncCommandId, clientMessageId: task.source.syncClientMessageId
      }),
      turnId: task.targetTurnId ?? `work:${task.operationId}`,
      turnStatus: userMessageStatus,
      type: "userMessage",
      title: presentation.presentationRole === "collaboration"
        ? "Agent Collaboration"
        : presentation.presentationRole === "system_event"
          ? "System Event"
          : (task.source?.type === "feishu" ? "IMgateway" : "User"),
      text: task.source?.withdrawnMessage ? "已撤回" : task.text,
      withdrawnMessage: task.source?.withdrawnMessage ?? null,
      withdrawalAvailable: task.kind === "user" && !task.source?.withdrawnMessage
        && ["queued", "failed", "cancelled"].includes(task.status) && messageDomainHandlers.userMessageWithdrawalEligibility(store, sessionId, canonicalId).available,
      images: task.source?.withdrawnMessage ? [] : task.source?.messageContent?.images ?? [],
      status: task.status,
      userMessageStatus,
      executionBlock:agentWorkExecutionBlock(task),
      deletionAvailable: task.kind === "user" && !task.source?.withdrawnMessage && ["failed", "cancelled"].includes(task.status)
        && messageDomainHandlers.userMessageDeletionEligibility(store, sessionId, canonicalId).available,
      queuePosition: userMessageStatus==='queued' && Number(queuePosition) > 0 ? Number(queuePosition) : null,
      processingError: task.lastError ?? null,
      createdAt: task.createdAt,
      sourceType: presentation.presentationRole === "system_event" ? "system" : task.kind,
      sourceChannel: task.source?.type ?? null,
      localVisibility: task.localVisibility,
      feishuVisibility: task.source?.type === "feishu" ? "hidden" : null,
      operationId: task.operationId,
      ...(task.kind === "user" && task.source?.type === "scheduled_session_task" ? {
        messageOrigin: "scheduled_task",
        automationId: task.source.automationId ?? task.source.scheduledTaskId,
        automationRunId: task.source.scheduledRunId,
        automationName: task.source.automationName ?? null
      } : {}),
      collaborationRequestId: task.source?.workerSessionId ?? null,
      ...presentation
    };
  }

  function sessionChannelAuthorizationTimelineItem(channelRequest, sessionId) {
    if (!channelRequest?.requestId) return null;
    const request = channelRequest.request ?? {};
    const sourceLogical = store.getLogicalSession(channelRequest.requestingSessionId);
    const recipientLogical = channelRequest.requestedRecipientSessionId
      ? store.getLogicalSession(channelRequest.requestedRecipientSessionId)
      : null;
    const sourceSession = sourceLogical?.legacySessionId ? store.getSession(sourceLogical.legacySessionId) : null;
    const recipientSession = recipientLogical?.legacySessionId ? store.getSession(recipientLogical.legacySessionId) : null;
    const sourceProjectId = sourceSession?.projectId ?? request.sourceContext?.projectId ?? null;
    const targetProjectId = recipientSession?.projectId ?? request.targetProjectId ?? null;
    const projectPresentation = collaborationProjectPresentation(store, { sourceProjectId, targetProjectId });
    const status = channelRequest.status ?? "pending";
    const body = request.summary ?? request.body ?? "";
    const failure = channelRequest.failure;
    const failureText = status === "failed" && failure
      ? redactInlineSecrets([failure.message, failure.code].filter(Boolean).join(" · ")).slice(0, 512)
      : null;
    return {
      id: `session-channel-authorization:${channelRequest.requestId}`,
      turnId: `session-channel-authorization:${channelRequest.requestId}`,
      turnStatus: status === "pending" ? "waiting_approval" : status === "failed" ? "failed" : "completed",
      type: "collaborationConfirmation",
      title: "Create Session and Send",
      text: "",
      status,
      createdAt: channelRequest.createdAt,
      sourceType: "session_channel_authorization",
      presentationRole: "collaboration_confirmation",
      presentationText: failureText ? [failureText, body].filter(Boolean).join("\n\n") : body,
      collaborationTaskTitle: recipientSession ? null : request.title ?? null,
      collaborationConfirmationId: channelRequest.requestId,
      collaborationAuthorizationKind: "session_channel",
      collaborationInitiatorSessionId: channelRequest.requestingSessionId,
      collaborationInitiatorSessionTitle: sourceLogical?.sessionName ?? sourceSession?.title ?? null,
      collaborationInitiatorSessionKind: sourceSession?.sessionKind ?? null,
      collaborationRecipientSessionId: channelRequest.requestedRecipientSessionId,
      collaborationRecipientSessionTitle: recipientLogical?.sessionName ?? recipientSession?.title ?? request.title ?? null,
      collaborationRecipientSessionKind: recipientSession?.sessionKind ?? null,
      ...projectPresentation,
      collaborationSourceWorkerSessionId: sourceSession?.workerSessionId ?? request.sourceContext?.workerSessionId ?? null,
      collaborationTargetWorkerSessionId: recipientSession?.workerSessionId ?? request.workerSessionId ?? null,
      collaborationMessageKind: request.messageKind ?? "message",
      collaborationConfirmationStatus: status,
      collaborationChannelId: channelRequest.channelId ?? null,
      productSessionId: sessionId
    };
  }

  function sessionChannelMessageTimelineItem(payload, sessionId) {
    const message = payload?.message;
    const channel = payload?.channel;
    if (!message?.messageId || !channel?.channelId || !message.senderSessionId || !message.recipientSessionId) {
      return null;
    }
    if (childManagementRelation(store, message.senderSessionId, message.recipientSessionId)) return null;
    const senderLogical = store.getLogicalSession(message.senderSessionId);
    const recipientLogical = store.getLogicalSession(message.recipientSessionId);
    const senderSession = senderLogical?.legacySessionId ? store.getSession(senderLogical.legacySessionId) : null;
    const recipientSession = recipientLogical?.legacySessionId ? store.getSession(recipientLogical.legacySessionId) : null;
    const senderAgent = senderSession?.agentId ? store.getAgent(senderSession.agentId) : null;
    const recipientAgent = recipientSession?.agentId ? store.getAgent(recipientSession.agentId) : null;
    const resources = message.resourceContext ?? {};
    const sourceProjectId = resources.sender?.projectId ?? senderSession?.projectId ?? null;
    const targetProjectId = resources.recipient?.projectId ?? recipientSession?.projectId ?? null;
    const projectPresentation = collaborationProjectPresentation(store, { sourceProjectId, targetProjectId });
    return {
      id: `session-channel-message:${message.messageId}:outbound`,
      turnId: payload.requestId ?? `session-channel-message:${message.messageId}`,
      turnStatus: "completed",
      type: "userMessage",
      title: "Session Channel Message",
      text: message.body,
      status: "sent",
      userMessageStatus: "consumed",
      createdAt: message.createdAt,
      sourceType: "session_channel",
      sourceChannel: "session_channel",
      presentationRole: "collaboration",
      presentationText: message.body,
      collaborationDirection: "outbound",
      collaborationSenderAgentId: senderSession?.agentId ?? resources.sender?.agentId ?? null,
      collaborationSenderName: senderAgent?.name ?? null,
      collaborationRecipientAgentId: recipientSession?.agentId ?? resources.recipient?.agentId ?? null,
      collaborationRecipientName: recipientAgent?.name ?? null,
      collaborationInitiatorSessionId: message.senderSessionId,
      collaborationInitiatorSessionTitle: senderLogical?.sessionName ?? senderSession?.title ?? null,
      collaborationInitiatorSessionKind: senderSession?.sessionKind ?? null,
      collaborationRecipientSessionId: message.recipientSessionId,
      collaborationRecipientSessionTitle: recipientLogical?.sessionName ?? recipientSession?.title ?? null,
      collaborationRecipientSessionKind: recipientSession?.sessionKind ?? null,
      ...projectPresentation,
      collaborationSourceWorkerSessionId: resources.sender?.workerSessionId ?? senderSession?.workerSessionId ?? null,
      collaborationTargetWorkerSessionId: resources.recipient?.workerSessionId ?? recipientSession?.workerSessionId ?? null,
      collaborationMessageKind: message.messageKind ?? "message",
      collaborationProcessingStatus: "sent",
      collaborationChannelId: channel.channelId,
      productSessionId: sessionId
    };
  }

  function collaborationPresentationForTask(task, sessionId = task.sessionId) {
    if (task.kind !== "collaboration") return {};
    if (task.source?.type === "session_channel") {
      const envelope = task.deliveryId
        ? sessionChannelService.getDeliveryEnvelope(task.deliveryId)
        : null;
      if (!envelope) {
        return {
          presentationRole: "system_event",
          presentationText: "A Session Channel message could not be verified.",
          systemEventKind: "invalid_session_channel_envelope",
          systemEventReason: "CHANNEL_DELIVERY_ENVELOPE_MISSING",
          systemEventSource: "session_channel"
        };
      }
      const senderSession = collaborationSessionPresentation(envelope.message.senderSessionId);
      const recipientSession = collaborationSessionPresentation(envelope.message.recipientSessionId);
      const resources = envelope.message.resourceContext ?? {};
      const projectPresentation = collaborationProjectPresentation(store, {
        sourceProjectId: resources.sender?.projectId ?? null,
        targetProjectId: resources.recipient?.projectId ?? null
      });
      return {
        presentationRole: "collaboration",
        presentationText: task.source?.batchId ? task.source.presentationText : envelope.message.body,
        collaborationDirection: "inbound",
        collaborationSenderAgentId: envelope.message.senderAgentId,
        collaborationSenderName: envelope.message.senderAgentName,
        collaborationRecipientAgentId: envelope.message.recipientAgentId,
        collaborationRecipientName: envelope.message.recipientAgentName,
        collaborationInitiatorSessionId: envelope.message.senderSessionId,
        collaborationInitiatorSessionTitle: senderSession?.title ?? null,
        collaborationInitiatorSessionKind: senderSession?.sessionKind ?? null,
        collaborationRecipientSessionId: envelope.message.recipientSessionId,
        collaborationRecipientSessionTitle: recipientSession?.title ?? null,
        collaborationRecipientSessionKind: recipientSession?.sessionKind ?? null,
        ...projectPresentation,
        collaborationSourceWorkerSessionId: resources.sender?.workerSessionId ?? null,
        collaborationTargetWorkerSessionId: resources.recipient?.workerSessionId ?? null,
        collaborationMessageKind: envelope.message.messageKind,
        collaborationProcessingStatus: task.status,
        collaborationChannelId: envelope.channel.channelId
      };
    }
    return { presentationRole: "system_event", presentationText: task.source?.presentationText ?? task.text };
  }

  function collaborationSessionPresentation(sessionId) {
    if (!sessionId) return null;
    const logical = store.getLogicalSession(sessionId) ?? store.getLogicalSessionByLegacySessionId(sessionId);
    const providerSessionId = logical?.legacySessionId ?? sessionId;
    const session = store.getSession(providerSessionId);
    if (!logical && !session) return null;
    return {
      title: logical?.sessionName ?? session?.title ?? null,
      sessionKind: session?.sessionKind ?? null
    };
  }

  return { agentWorkTimelineItem, sessionChannelAuthorizationTimelineItem, sessionChannelMessageTimelineItem };
}
