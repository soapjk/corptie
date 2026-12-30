import { projectInteraction } from "../domain/messageInteraction.mjs";
import { messageVoiceReferences, voiceLabel } from "./voiceClip.mjs";
import { attachmentPin } from "./attachmentPin.mjs";
import { coordinationMessageMetadata, coordinationEventForMessage } from "../utils/coordinationMessageMetadata.mjs";
import { boundedUnicodeText } from "../utils/unicodeText.mjs";
import { normalizedImageGeometry } from "./messageImageGeometry.mjs";
import { publicSubagentActivity } from "../adapters/subagentActivityProjection.mjs";
import { publicToolExecution } from "../utils/toolExecutionProjection.mjs";
import { publicChangeSet } from "../utils/changeSetProjection.mjs";
import { isDecisionItemType } from "../domain/timelineItemContract.mjs";
import { publicUserInput } from "./interactionInput.mjs";
import { isAutomationReceipt, publicAutomationReceipt } from "../utils/sessionEventPresentation.mjs";

function publicExecutionPlan(value) {
  if (!value || value.schemaVersion !== 1 || typeof value.planId !== "string"
    || !Number.isSafeInteger(value.revision) || !Array.isArray(value.steps)
    || value.steps.length > 200) return null;
  const hasOwner = typeof value.logicalSessionId === "string" && value.logicalSessionId.length > 0;
  const isChecklist = hasOwner || typeof value.workerSessionId === "string";
  return {
    schemaVersion: 1,
    planId: value.planId,
    ...(typeof value.workerSessionId === "string" ? { workerSessionId: value.workerSessionId } : {}),
    ...(hasOwner ? { logicalSessionId: value.logicalSessionId } : {}),
    ...(isChecklist ? {
      closed: value.closed === true,
      executionAvailable: value.executionAvailable === true,
      stopReason: typeof value.stopReason === "string" ? value.stopReason : null,
      completedCount: Number.isInteger(value.completedCount) ? value.completedCount : 0
    } : {}),
    revision: value.revision,
    lifecycle: typeof value.lifecycle === "string" ? value.lifecycle : "unknown",
    explanation: typeof value.explanation === "string" ? boundedUnicodeText(value.explanation, 2_000) : null,
    updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : "",
    ...(value.continuation ? {continuation:{enabled:value.continuation.enabled===true,state:value.continuation.state,generation:value.continuation.generation,
      pauseReason:value.continuation.pauseReason??null,reason:value.continuation.reason??null,nextStepIds:value.continuation.nextStepIds??[],
      canPause:value.continuation.canPause===true,canResume:value.continuation.canResume===true}}:{}),
    steps: value.steps.map((step, ordinal) => ({
      stepId: boundedUnicodeText(step?.stepId ?? "", 200),
      ordinal,
      text: boundedUnicodeText(step?.text ?? "", 2_000),
      status: typeof step?.status === "string" ? step.status : "unknown",
      ...(Array.isArray(step.dependsOnStepIds)?{dependsOnStepIds:step.dependsOnStepIds}:{}),
      ...(isChecklist ? {
        condition: typeof step?.condition === "string" ? boundedUnicodeText(step.condition, 2000) : null,
        reason: typeof step?.reason === "string" ? boundedUnicodeText(step.reason, 2000) : null,
        ...(step?.assignment && typeof step.assignment === "object" ? { assignment: Object.fromEntries(
          ["workerSessionId", "dispatchId", "title", "status", "sessionId", "reason", ...(typeof step.assignment.logicalSessionId === "string" ? ["logicalSessionId"] : [])].map(key =>
            [key, typeof step.assignment[key] === "string" ? boundedUnicodeText(step.assignment[key], key === "reason" ? 2000 : 400) : null])) } : {})
      } : {})
    }))
  };
}

const PUBLIC_PRESENTATION_STRING_FIELDS = [
  "turnStatus", "title", "presentationRole", "presentationText",
  "sourceType", "localVisibility", "processingError",
  "processStartedAt", "processEndedAt",
  "collaborationDirection", "collaborationSenderAgentId", "collaborationSenderName",
  "collaborationRecipientAgentId", "collaborationRecipientName",
  "collaborationInitiatorSessionId", "collaborationInitiatorSessionTitle",
  "collaborationInitiatorSessionKind", "collaborationRecipientSessionId",
  "collaborationRecipientSessionTitle", "collaborationRecipientSessionKind",
  "collaborationSourceProjectId", "collaborationSourceProjectName",
  "collaborationTargetProjectId", "collaborationTargetProjectName",
  "collaborationSourceWorkerSessionId", "collaborationTargetWorkerSessionId",
  "collaborationRelation", "collaborationRouteStatus", "collaborationRequestTitle",
  "collaborationMessageKind", "collaborationProcessingStatus",
  "collaborationConfirmationId", "collaborationConfirmationStatus",
  "collaborationAuthorizationKind", "collaborationChannelId",
  "automationId", "automationName", "automationTriggerType", "automationEventType",
  "automationEventSource", "automationRunId", "automationEventOccurredAt",
  "automationRunStatus", "automationRunError", "messageOrigin",
  "automationScheduleType", "automationRunAt", "automationNextRunAt", "automationExpiresAt",
  "systemEventKind", "systemEventReason", "systemEventSource"
];

function publicPresentationString(value, maximumLength = 4_000) {
  return typeof value === "string" ? boundedUnicodeText(value, maximumLength) : null;
}

export function publicClientMessage(item) {
  let replyAssociation, coordinationEvent, commandId, clientMessageId;
  try {
    const metadata = coordinationMessageMetadata(item.rawMetadataJSON);
    if (item.type === "userMessage" && item.rawMetadataJSON?.includes('"clientMessageId"')) {
      const intent = JSON.parse(item.rawMetadataJSON);
      if (typeof intent.commandId === "string" && typeof intent.clientMessageId === "string") {
        commandId = intent.commandId.slice(0, 512);
        clientMessageId = intent.clientMessageId.slice(0, 512);
      }
    }
    const event = coordinationEventForMessage(item, metadata);
    if (["summary","delivery","receipt","failure","decision","verification_budget","child_result"].includes(event?.kind))
      coordinationEvent = {kind:event.kind,batchId:typeof event.batchId === "string" ? event.batchId.slice(0,512) : null,
        ...(event.kind === "child_result" && event.reportId === item.id ? {reportId:item.id} : {}),
        ...(event.kind === "child_result" && typeof event.planId === "string" ? {planId:event.planId.slice(0,512)} : {}),
        ...Object.fromEntries(["requestId","sessionId","phase","errorCode","instructionId"].filter(key=>typeof event[key]==="string").map(key=>[key,event[key].slice(0,512)])),
        ...(event.retryable===true?{retryable:true}:{})};
    if (typeof metadata?.replyToMessageId === "string" && metadata.replyToMessageId.trim()) {
      replyAssociation = { replyToMessageId: metadata.replyToMessageId.slice(0, 1024),
        requestId: typeof metadata.requestId === "string" ? metadata.requestId.slice(0, 512) : null,
        sourceSessionId: typeof metadata.sourceSessionId === "string" ? metadata.sourceSessionId.slice(0, 512) : null };
    }
  } catch { /* Legacy/provider metadata is not a public message contract. */ }
  const audio = messageVoiceReferences(item);
  const message = {
    ...(audio && { audio: audio.map(({ sampleCount }) => ({ sampleCount })) }),
    id: item.id, turnId: item.turnId ?? null, type: item.type, replyAssociation, coordinationEvent, commandId, clientMessageId,
    text: typeof item.text === "string" && (!audio || item.text !== voiceLabel(audio)) ? item.text : "", status: item.status ?? null,
    createdAt: item.createdAt ?? null,
    ...(item.type === "contextCompaction" && Number.isSafeInteger(item.durationMs) && item.durationMs >= 0
      && { durationMs: item.durationMs }),
    executionTurn: item.executionTurn?.turnId === item.turnId && typeof item.executionTurn?.bindingId === "string"
      && typeof item.executionTurn.status === "string" ? {
        turnId: item.turnId, bindingId: item.executionTurn.bindingId, status: item.executionTurn.status,
        startedAt: publicPresentationString(item.executionTurn.startedAt), endedAt: publicPresentationString(item.executionTurn.endedAt)
      } : null,
    executionBlock:item.executionBlock && typeof item.executionBlock.code==='string'?Object.fromEntries(['code','kind','message','instructionId','sessionId'].map(key=>[key,typeof item.executionBlock[key]==='string'?item.executionBlock[key].slice(0,key==='message'?1200:512):null])):null,
    ...(item.type === "userMessage" && item.messageHandlers?.length ? {messageHandlers:item.messageHandlers} : {}),
    userMessageStatus: item.userMessageStatus ?? null, queuePosition: item.queuePosition ?? null,
    deletionAvailable: item.deletionAvailable === true,
    withdrawalAvailable: item.withdrawalAvailable === true,
    withdrawn: Boolean(item.withdrawnMessage),
    receiptWaitOperationId: item.type === "userMessage" && ["preparing", "unknown"].includes(item.userMessageStatus)
      && ["PROVIDER_RECEIPT_PENDING", "PROVIDER_RECEIPT_PENDING_AFTER_RESTART"].includes(item.executionBlock?.code)
      ? item.operationId ?? item.id : null,
    queuedMessageOperationId: item.type === "userMessage" && ["queued","paused"].includes(item.userMessageStatus)
      && typeof item.operationId === "string" ? item.operationId : null,
    ...(isAutomationReceipt(item) ? { automationReceipt: publicAutomationReceipt(item.automationReceipt) } : {}),
    ...Object.fromEntries(PUBLIC_PRESENTATION_STRING_FIELDS.map(key => [key,
      publicPresentationString(item[key], key === "presentationText" ? 200_000 : 4_000)])),
    collaborationRoutingVersion: Number.isSafeInteger(item.collaborationRoutingVersion)
      ? item.collaborationRoutingVersion : null,
    ...Object.fromEntries([
      "automationIntervalSeconds", "automationConditionCheckIntervalSeconds",
      "automationProcessPollIntervalSeconds"
    ].map(key => [key, typeof item[key] === "number" && Number.isFinite(item[key]) ? item[key] : null])),
    images: Array.isArray(item.images) ? item.images
      .filter(image => image && typeof image.managedPath === "string" && image.managedPath)
      .slice(0, 8)
      .map(image => ({ managedPath: image.managedPath, ...attachmentPin(image),
        fileName: typeof image.fileName === "string" ? image.fileName : null,
        mimeType: typeof image.mimeType === "string" ? image.mimeType : null,
        byteLength: Number.isSafeInteger(image.byteLength) ? image.byteLength : null,
        ...normalizedImageGeometry(image.pixelWidth, image.pixelHeight) })) : [],
    coordinationProgress: item.type === "coordinationProgress" ? item.coordinationProgress ?? null : null,
    executionPlan: ["executionPlan", "executionChecklist"].includes(item.type) ? publicExecutionPlan(item.executionPlan) : null,
    subagentActivity: publicSubagentActivity(item.subagentActivity),
    toolExecution: publicToolExecution(item.toolExecution),
    changeSet: publicChangeSet(item.changeSet),
    userInput: item.type === "userInput" ? publicUserInput(item.userInput) : null,
    options: isDecisionItemType(item.type) && Array.isArray(item.options)
      ? item.options.filter(option => option && typeof option.id === "string" && typeof option.label === "string")
        .map(option => ({ id: option.id, label: option.label,
          role: typeof option.role === "string" ? option.role.slice(0, 40) : null,
          selected: option.selected === true })) : null,
  };
  if (item.interactionFinal && !coordinationEvent && !replyAssociation) {
    try { Object.assign(message, projectInteraction(item)); }
    catch (error) {
      if (error.code !== "INVALID_DEFINITION") throw error;
      message.presentationText = "记录卡格式有误，已保留原文。\n\n" + (message.presentationText || message.text);
    }
  }
  // Optional fields decode identically when absent. Keep all populated data.
  return Object.fromEntries(Object.entries(message).filter(([, value]) => value != null));
}
