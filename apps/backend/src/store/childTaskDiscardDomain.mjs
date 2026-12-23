import { randomUUID } from "node:crypto";

const prefix = "child-discard:";
const fail = (code, message) => { throw Object.assign(new Error(message), { code, statusCode: 409 }); };
const metadata = item => JSON.parse(item?.rawMetadataJSON ?? "{}");

function notice(sessionId, item) { return { id: item.id, sessionId, title: item.title, body: item.text, occurredAt: item.createdAt }; }

export function prepareChildDiscard(store, workerSessionId, input, actor, {plan, requiresConfirmation}) {
    const events = [];
    const child = store.getWorkerSession(workerSessionId);
    const parent = child?.parent_logical_session_id && store.getWorkerSession(child.parent_logical_session_id);
    if (!child || !parent || child.project_id !== parent.project_id) fail("TASK_PARENT_UNAVAILABLE", "无法定位父任务，未执行删除。");
    // Inspection checks the requesting Session's actual deletion scope; it
    // neither freezes scheduling nor stops executions or changes resources.

    const requestKey = String(input.idempotencyKey ?? "").trim();
    if (!requestKey) fail("INVALID_INPUT", "直接删除请求需要稳定的请求标识。");
    const options = { mode: "force", deleteWorktree: input.deleteWorktree !== false,
      artifactDisposition: input.artifactDisposition === "work" ? "project" : input.artifactDisposition ?? "retain", stopRunning: input.stopRunning === true,
      cancelStartup: input.cancelStartup === true, deleteAssociatedWorkerSessions: input.deleteAssociatedWorkerSessions === true,
      cancelIntegration: input.cancelIntegration === true };
    if (!["delete", "project", "retain"].includes(options.artifactDisposition)) fail("TASK_ARTIFACT_DISPOSITION_INVALID", "无效的成果处理方式。");
    const recipient = parent.legacy_session_id && store.getSession(parent.legacy_session_id);
    if (!recipient && requiresConfirmation) fail("TASK_PARENT_UNAVAILABLE", "无法定位用户可确认的父会话，未执行删除。");
    const old = recipient && store.selectOne(`SELECT id FROM session_items WHERE session_id=? AND type IN ('choice','approval') AND id GLOB 'child-discard:*'
      AND json_extract(raw_metadata_json,'$.childDiscard.requestingSessionId')=?
      AND json_extract(raw_metadata_json,'$.childDiscard.requestKey')=? LIMIT 1`, [recipient.id, actor.id, requestKey]);
    if (old) {
      const item = store.getSessionItem(recipient.id, old.id), saved = metadata(item).childDiscard;
      if (saved.workerSessionId !== workerSessionId || JSON.stringify(saved.options) !== JSON.stringify(options)) fail("TASK_DELETE_IDEMPOTENCY_CONFLICT", "同一请求的删除目标或选项不能改变。");
      if (item.status !== "pending" || requiresConfirmation) return {receipt: receipt(store, item)};
      const expired = { ...item, status: "expired" };
      store.upsertTimelineItemProjection(recipient.id, expired);
      events.push(["ChildTaskDiscardConfirmationResolved", { item: expired }, { sessionId: recipient.id }]);
    }
    if (!requiresConfirmation) return {events, delivery: { ...options, idempotencyKey: requestKey }};
    const id = prefix + randomUUID(), createdAt = new Date().toISOString();
    const target = plan.worktree ? { worktreeId: plan.worktree.worktreeId, path: plan.worktree.path } : null;
    const body = `会话请求直接删除子任务「${child.title}」，不会先合入父工作区。未合入代码、聊天记录和子工作区可能被丢弃。\n`
      + (target?.path ? `工作区：${target.path}\n` : "")
      + `成果处理：${{ retain: "保留", project: "转移到项目", delete: "删除" }[options.artifactDisposition]}。`
      + (options.deleteAssociatedWorkerSessions ? "将同时清理其后代及共用工作区的关联任务。" : "")
      + "\n未确认前不会停止任务或删除资源。";
    const item = { id, turnId: "", type: "choice", title: "直接删除子任务需要确认", text: body,
      options: [{ id: "reject", label: "保留子任务", role: "reject" }, { id: "approve", label: "确认丢弃并删除", role: "approve" }],
      status: "pending", createdAt, rawMetadataJSON: JSON.stringify({ childDiscard: {
        workerSessionId, parentWorkerSessionId: parent.id, requestingSessionId: actor.id, requestKey, options, target
      } }) };
    store.upsertTimelineItemProjection(recipient.id, item);
    events.push(["ChildTaskDiscardConfirmationRequested", { item, notice: notice(recipient.id, item) }, { sessionId: recipient.id }]);
    return {events, receipt: receipt(store, item)};
  }

function receipt(store, item) {
    const submission = metadata(item).approvalSubmission;
    const operation = submission?.operationId ? store.getWorkerSessionDeletionOperation(submission.operationId) : null;
    return { accepted: Boolean(operation), requiresUserConfirmation: item.status === "pending",
      confirmationId: item.id, status: item.status, operation,
      message: operation ? "用户已确认，删除以原作业状态为准。" : submission?.optionId === "reject" ? "用户已拒绝，未执行删除。"
        : "直接删除尚未执行；必须由用户点击确认，模型不得代为确认。" };
  }

export function recordChildDiscardDecision(store, reference, input, source) {
    if (source?.type !== "desktop" && !(source?.type === "remote-client" && source.deviceId))
      fail("TASK_DELETE_USER_CONFIRMATION_REQUIRED", "必须由已认证的用户界面确认。");
    if (!["approve", "reject"].includes(input.optionId)) fail("INVALID_APPROVAL_OPTION", "无效的确认操作。");
    const item = store.getSessionItem(reference.sessionId, input.itemId), saved = metadata(item).childDiscard;
    if (!item?.id?.startsWith(prefix) || !saved) fail("APPROVAL_NOT_PENDING", "删除确认不存在。");
    const previous = metadata(item).approvalSubmission;
    if (item.status === "submitted" && previous?.optionId === input.optionId) return { replay: true };
    if (["dispatching", "awaiting_confirmation"].includes(item.status) && previous?.optionId && previous.optionId !== input.optionId)
      fail("APPROVAL_IN_PROGRESS", "正在核对已提交的用户决定。");
    if (!["pending", "dispatching", "awaiting_confirmation"].includes(item.status)) fail("APPROVAL_NOT_PENDING", "删除确认已处理。");
    const write = patch => store.upsertTimelineItemProjection(reference.sessionId, { ...item, ...patch });
    if (input.optionId === "reject") {
      write({ status: "submitted", rawMetadataJSON: JSON.stringify({ ...metadata(item), approvalSubmission: { optionId: "reject" } }) });
    } else {
      const child = store.getWorkerSession(saved.workerSessionId), binding = store.getWorkerSessionDeliveryBinding(saved.workerSessionId);
      const parent = store.getWorkerSession(saved.parentWorkerSessionId);
      if (!child || !parent || parent.id !== reference.logicalSessionId || child.project_id !== parent.project_id
        || child.parent_logical_session_id !== parent.id || parent.legacy_session_id !== reference.sessionId
        || saved.target && binding?.worktree_id !== saved.target.worktreeId) fail("APPROVAL_NOT_PENDING", "删除目标已变化，请重新查看当前删除请求。");
      const actor = { type: "user", id: source.type === "remote-client" ? `user:paired-device:${source.deviceId}` : "user:local-macos" };
      // Save the explicit click before asynchronous admission. Retrying that
      // click uses the same operation key and never broadens its target.
      write({ status: "dispatching", rawMetadataJSON: JSON.stringify({ ...metadata(item), approvalSubmission: { optionId: "approve" } }) });
      // Only the authenticated, target-checked "确认丢弃并删除" selection acknowledges loss.
      return { workerSessionId: saved.workerSessionId,
        options: { ...saved.options, idempotencyKey: item.id, acknowledgeDataLoss: true }, actor };
    }
    return { item:store.getSessionItem(reference.sessionId, item.id) };
}

export function finishChildDiscardDecision(store, sessionId, itemId, operationId) {
  const item = store.getSessionItem(sessionId, itemId);
  const saved = metadata(item);
  if (!item?.id?.startsWith(prefix) || saved.approvalSubmission?.optionId !== "approve")
    fail("APPROVAL_NOT_PENDING", "删除确认已变化。");
  if (item.status === "submitted" && saved.approvalSubmission.operationId === operationId) return item;
  if (item.status !== "dispatching") fail("APPROVAL_NOT_PENDING", "删除确认已处理。");
  store.upsertTimelineItemProjection(sessionId, { ...item, status: "submitted",
    rawMetadataJSON: JSON.stringify({ ...saved, approvalSubmission: { optionId: "approve", operationId } }) });
  return store.getSessionItem(sessionId, itemId);
}

export function readChildDiscardNotices(store) {
    const attention=store.selectAll(`SELECT a.state,a.notice_id id,j.id jobId,a.session_id sessionId,a.title,a.reason body,a.occurred_at occurredAt,
      json_extract(j.details_json,'$.conflictResolution.decisionNotice.messageId') messageId
      FROM child_progress_attention a JOIN sessions s ON s.id=a.session_id LEFT JOIN worktree_integration_jobs j ON j.id=a.owner_id
      WHERE s.archived=0 AND s.deleted_at IS NULL ORDER BY a.occurred_at DESC LIMIT 100`);
    const resolved=store.selectAll("SELECT notice_id id,session_id sessionId,resolved_at occurredAt FROM child_progress_resolved_notices ORDER BY resolved_at DESC LIMIT 500")
      .map(row=>({...row,title:"",body:"",resolved:true}));
    // Old generic alerts may outlive the batch that created them. Retire
    // them on reconnect even when that historical batch never runs again.
    const current = attention.map(({state,...entry}) => !entry.jobId && state !== 'waiting_input'
      ? {id:entry.id,sessionId:entry.sessionId,occurredAt:entry.occurredAt,resolved:true,title:"",body:""} : entry);
    return resolved.concat(current,store.selectAll("SELECT i.session_id,i.id FROM sessions s CROSS JOIN session_items i ON i.session_id=s.id WHERE i.id GLOB 'child-discard:*' AND i.type IN ('choice','approval') AND i.status='pending' ORDER BY i.created_at DESC LIMIT 50")
      .map(row => notice(row.session_id, store.getSessionItem(row.session_id, row.id))));
}
