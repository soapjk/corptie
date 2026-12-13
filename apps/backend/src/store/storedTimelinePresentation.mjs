import { subagentActivityForItem } from "../adapters/subagentActivityProjection.mjs";
import { parseJson } from "./storedJson.mjs";
import { boundedUnicodeText } from "../utils/unicodeText.mjs";
import { agentWorkExecutionBlock } from "../utils/agentWorkQueue.mjs";
import { CHILD_TASK_RESULT_NOTICE_PREFIX } from "../utils/sessionEventPresentation.mjs";
import { coordinationMessageMetadata, coordinationEventForMessage, coordinationSummaryBody } from "../utils/coordinationMessageMetadata.mjs";

// Message states that claim the user's message is still in flight. Only these
// may be settled from the authoritative queue row on read.
export const ACTIVE_USER_MESSAGE_STATUSES = Object.freeze([
  "queued", "preparing", "processing", "paused", "inProgress", "running"
]);

export function isAgentNoise(text = "") {
  return /^现$|^your config\.toml:?$|^Started codex resume |You have \d+ usage limit resets available|10;\?11;\?.*>_ OpenAI Codex|^(?:10;\?11;\?|\[[0-9;?]*[a-zA-Z])$|^>_ OpenAI Codex|^model:\s|^directory:\s|features?.*web[_\s-]?search[_\s-]?request.*deprecated|web[_\s-]?search[_\s-]?request.*deprecated|set [`'"]?web[_\s-]?search[`'"]?.*(live|true|enabled)|falling back from web ?sockets? to https|websocket.*fallback|under a profile\) in config\.toml|Tip: Try the Codex App|HooksLifecycle hooks|EventInstalledActiveReviewDescription|MCP startup incomplete|MCP client .* timed out|Starting MCP servers|startup_timeout_sec|\[mcp_servers\.|0;[⠼⠴⠦⠧⠇⠏⠋⠙⠹⠸]/i.test(text);
}

// Historical checklist notices have a plan ID but no direct reply association.
export function associateChecklistFailure(item, sessionId, selectOne) {
  if (!item.id?.startsWith("checklist-notice:")) return item;
  const metadata = coordinationMessageMetadata(item.rawMetadataJSON);
  const event = metadata?.coordinationEvent;
  if (event?.kind !== "failure" || !event.batchId) return item;
  const owner = selectOne(`SELECT r.status AS requestStatus, COALESCE(
      r.message_id,
      (SELECT s.id FROM agent_operations op JOIN session_items s ON s.session_id=op.session_id
         AND s.id=COALESCE(json_extract(op.source_json,'$.messageId'),op.task_id) AND s.type='userMessage'
         WHERE op.session_id=? AND op.task_id=json_extract(runtime.body_json,'$.sourceOperationId')),
      (SELECT s.id FROM session_items s WHERE s.session_id=? AND s.type='userMessage'
         AND s.turn_id=json_extract(p.body_json,'$.anchorTurnId')
         AND s.binding_id=json_extract(p.body_json,'$.anchorBindingId') ORDER BY s.created_at LIMIT 1)
    ) AS messageId FROM execution_checklist_plans p LEFT JOIN execution_checklist_runtime runtime USING(plan_id)
    LEFT JOIN coordination_requests r ON r.request_id=json_extract(p.body_json,'$.originRequestId') AND r.main_session_id=p.owner_session_id
    WHERE p.plan_id=? AND p.owner_session_id=(SELECT logical_session_id FROM logical_sessions WHERE logical_session_id=?)`,
    [sessionId, sessionId, event.batchId, sessionId]);
  if (owner?.requestStatus === "completed") return null;
  if (metadata.replyToMessageId) return item;
  return owner?.messageId ? { ...item, rawMetadataJSON: JSON.stringify({ ...metadata, replyToMessageId: owner.messageId }) } : item;
}

export function normalizeStoredItem(item, provider, readOperation = null) {
  // Product timeline projections may carry provider-neutral presentation
  // fields that are intentionally not first-class SQLite columns (automation,
  // collaboration, system-event metadata). Keep the indexed identity/content
  // columns authoritative while restoring those optional fields on reads.
  const metadata = parseJson(item.rawMetadataJSON, null);
  let restored = metadata && typeof metadata === "object" && !Array.isArray(metadata)
    ? { ...metadata, ...item }
    : item;
  const productSummary = restored.type === "agentMessage"
    && (restored.id?.startsWith("shadow-report:") || restored.id?.startsWith("coordination-summary:"));
  const event = productSummary ? coordinationEventForMessage(restored) : null;
  if (event) {
    restored = { ...restored, coordinationEvent:event,
      rawMetadataJSON:JSON.stringify({...metadata,coordinationEvent:event}),
      ...(["summary","decision"].includes(event.kind) ? {text:coordinationSummaryBody(restored.text)} : {}) };
  }
  if(restored.type==='userMessage') {
    // A materialized row can still advertise an in-flight message after the
    // authoritative queue row settled without ever submitting a Turn (a
    // dispatch blocked during Tool materialization). The queued work is the
    // source of truth there: without this the reply placeholder keeps saying
    // "Waiting to run" forever while nothing is running. Terminal rows keep
    // their existing precedence so no historical row is rewritten.
    const rowTerminal=['failed','cancelled'].includes(item.status);
    const declaresActive=ACTIVE_USER_MESSAGE_STATUSES.includes(restored.userMessageStatus ?? restored.turnStatus)
      ||ACTIVE_USER_MESSAGE_STATUSES.includes(item.status);
    const operation=(rowTerminal||declaresActive)&&readOperation?readOperation(restored.taskId ?? restored.id):null;
    // Historical delivery projections can lose the client ID when their
    // status changes. The original operation still owns both identities.
    if (!metadata?.clientMessageId && operation?.source?.messageId === item.id
        && typeof operation.source.syncCommandId === "string" && typeof operation.source.syncClientMessageId === "string") {
      restored = {...restored, rawMetadataJSON:JSON.stringify({
        ...(metadata && typeof metadata === "object" && !Array.isArray(metadata) ? metadata : {}),
        commandId:operation.source.syncCommandId, clientMessageId:operation.source.syncClientMessageId
      })};
    }
    const settled=rowTerminal?item.status
      :['failed','cancelled'].includes(operation?.status)?operation.status:null;
    if(settled)restored={...restored,userMessageStatus:settled,turnStatus:settled,status:settled,queuePosition:null,
      processingError:operation?.lastError ?? restored.processingError ?? null,
      executionBlock:operation?agentWorkExecutionBlock(operation):restored.executionBlock?{...restored.executionBlock,kind:'settled'}:null};
  }
  if (restored.type === "userMessage" && !restored.presentationRole
      && (restored.messageOrigin === "scheduled_task" || restored.sourceChannel === "scheduled_session_task")) {
    return { ...restored, presentationRole: "automation",
      automationEventType: "ScheduledSessionRunQueued", automationRunStatus: restored.status,
      automationEventOccurredAt: restored.createdAt };
  }
  const subagentActivity = subagentActivityForItem(restored);
  return presentChildTaskResult(subagentActivity ? { ...restored, subagentActivity } : restored);
}

export function normalizeStoredText(text = "", provider = "") {
  return text;
}

// Display-only normalization of the product-owned mailbox report format. This
// covers historical rows without queue lookups, migrations or new writes.
function presentChildTaskResult(item) {
  if (item.type !== "userMessage" || item.presentationRole
      || item.sourceChannel !== "mailbox_event"
      || !item.id?.startsWith("mailbox-event:")
      || !item.text?.startsWith(CHILD_TASK_RESULT_NOTICE_PREFIX)) return item;
  const fallback = { ...item, presentationRole: "system_event", systemEventKind: "child_task_result",
    systemEventSource: "task_coordination", presentationText: "子任务已返回执行结果，请查看后续汇报。" };
  if (item.text.length > 64 * 1024) return fallback;
  let results;
  try { results = JSON.parse(item.text.slice(item.text.indexOf("\n") + 1)); }
  catch { return fallback; }
  if (!Array.isArray(results) || results.length === 0 || !results.every(result =>
    result && typeof result === "object" && typeof result.dispatchId === "string"
    && result.dispatchId.startsWith("dispatch:") && typeof result.status === "string")) return fallback;
  const states = { completed: "已完成", failed: "执行失败", cancelled: "已取消", unknown: "结果待确认",
    blocked: "等待输入", running: "执行中" };
  const lines = [`收到 ${results.length} 个子任务的执行结果。`];
  for (const [index, result] of results.slice(0, 8).entries()) {
    lines.push(`子任务 ${index + 1} · ${Object.hasOwn(states, result.status) ? states[result.status] : "状态已更新"}`);
    const excerpt = typeof result.resultExcerpt === "string" ? result.resultExcerpt
      : typeof result.errorMessage === "string" ? result.errorMessage : "";
    if (excerpt.trim()) lines.push(boundedUnicodeText(excerpt.trim(), 240, "…"));
  }
  if (results.length > 8) lines.push(`另有 ${results.length - 8} 个子任务结果，请查看后续汇报。`);
  return { ...item, presentationRole: "system_event", systemEventKind: "child_task_result",
    systemEventSource: "task_coordination", presentationText: lines.join("\n\n") };
}
