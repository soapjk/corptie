import { ordinaryWorker, workerIncludingDeleted } from "./coordinationWorkerSession.mjs";
import { queuedChildInstruction } from "./mailboxDeliveryEvidence.mjs";
import { integrationBlocksWorkspaceCapture } from "../domain/worktreeCreationScope.mjs";
import { dispatchPaused, routeUnavailable, recoverRejectedInstruction } from "./coordinationReassignment.mjs";
import { requireAccess } from "../domain/sessionAuthorization.mjs";
import { childReclamationActive } from "./childReclamationActive.mjs";
import { readDispatchRequest, closeoutPolicy, latestWorkDispatch } from "./storedDispatchRequest.mjs";
import { isUnstartedChild, retireEmptyReclamations, skippedReclamation, resumeUnstartedChild, settleUnstartedChildren, unstartedChildFailure } from "./unstartedChildCreation.mjs";
import { isMainThread } from "node:worker_threads";
import { coordinationProgressFor } from '../application/coordinationProgressService.mjs';
import { randomUUID } from "node:crypto";
import { CHILD_TASK_RESULT_NOTICE_PREFIX } from "../utils/sessionEventPresentation.mjs";
import { createStartupTiming } from "../utils/startupTiming.mjs";
import { parseJson } from "../store/storedJson.mjs";
import { manualChildHold, MANUAL_CHILD_STOP, MANUAL_CHILD_STOP_MESSAGE } from "../application/manualChildStop.mjs";

const unavailableTarget = new Map([
  ["CHILD_TASK_RECLAIMED", "子任务已回收"],
  ["CHILD_RECLAMATION_IN_PROGRESS", "子任务正在回收"],
  ["CHILD_TASK_INACTIVE", "子任务已归档或结束"],
  ["DISPATCH_TARGET_UNAVAILABLE", "当前父会话无法向这个目标派发指令"]
]);
const alternativeTarget = "本次指令未投递，请另选可用的直属子任务或创建新子任务。";
function dispatchBatchReceipt(batchId, dispatches, instruction) {
  const rejected = dispatches.filter(item => item.delivered === false);
  return { accepted: rejected.length < dispatches.length, batchId, dispatches,
    instruction: rejected.length ? `本批有 ${rejected.length} 项未投递，请按各项回执处理。` : instruction };
}

const terminal = new Set(["completed", "failed", "cancelled"]);
const inspectable = new Set([...terminal, "blocked", "waiting_input"]);
// Resource waits stay with the delivery job. Conflicts requiring a decision
// and delivery failures must still reach the summary shadow.
function deliveryInProgress({state, errorCode}) {
  return state === "queued" || state === "running" || (state === "waiting" &&
    ["CHILD_DELIVERY_GIT_RUNNING", "CHILD_DELIVERY_RESOLVING_CONFLICT", "REPOSITORY_COMMIT_IN_PROGRESS",
      "REPOSITORY_BUSY", "TASK_HIERARCHY_BUSY", MANUAL_CHILD_STOP].includes(errorCode));
}
function withReceiptStatus(row) {
  return row?.status === "unknown" ? { ...row, status:"blocked", error_code:"DISPATCH_RECEIPT_NOT_FOUND",
    error_message:"缺少原投递记录，未重发指令。" } : row;
}
const fail = (code, message = code, statusCode = 409) => { throw Object.assign(new Error(message), { code, statusCode }); };

// Durable admission/outbox metadata. Message ownership, delivery and execution
// remain in SessionMailboxService and the existing runtime queue.
export class TaskCoordinationDatabaseService {
  constructor({ store, collaboration, mailbox, deletion, shadow = null, changed = () => {}, emitEvent = () => {} }) {
    if (isMainThread) throw new Error("Task coordination decisions require the database Worker.");
    Object.assign(this, { store, collaboration, mailbox, shadow, changed });
    this.progress = coordinationProgressFor(store);
    this.progress.onChanged = workerSessionId => this.changed(workerSessionId);
    this.progress.publishAttention = (sessionId,notice) => emitEvent("ChildTaskAttentionRequired",{notice},{sessionId});
    this.progress.publishMilestone = (sessionId,item,eventId) => emitEvent("SessionCoordinationMilestone",
      {turnId:item.turnId,item,hasAgentMessage:true},{sessionId,...(eventId ? {eventId} : {})});
    this.running = new Map();
    this.creationChains = new Map();
    this.reportScheduled = false;
  }
  get(id) { return withReceiptStatus(this.store.selectOne("SELECT * FROM session_coordination_dispatches WHERE dispatch_id=?", [id])); }
  listForParent(parentWorkerSessionId, limit = 20) {
    return this.store.selectAll("SELECT * FROM session_coordination_dispatches WHERE parent_worker_session_id=? ORDER BY created_at DESC,dispatch_id LIMIT ?", [parentWorkerSessionId, Math.min(20, Math.max(1, limit))]).map(row => this.receipt(row));
  }
  planningDispatches(parentWorkerSessionId, ids) {
    if (ids?.length===0) return [];
    const rows=this.store.selectAll(`SELECT * FROM session_coordination_dispatches WHERE parent_worker_session_id=?
      AND (? IS NULL OR dispatch_id IN (SELECT value FROM json_each(?)))
      ORDER BY created_at DESC,dispatch_id LIMIT 20`,[parentWorkerSessionId,ids?.length??null,JSON.stringify(ids??[])]);
    return rows.map(row=>{
      const request=readDispatchRequest(row),policy=closeoutPolicy(this.store,row);
      const receipt=this.receipt(row);
      return {...receipt,action:request.action,title:request.creation?.title??null,
        closeoutMode:policy.closeoutMode??null,reviewCriteria:policy.reviewCriteria??null,
        errorMessage:String(receipt.errorMessage??"").slice(0,300)};
    });
  }
  update(id, fields) {
    fields = withReceiptStatus(fields);
    const previous = this.get(id);
    if (previous?.report_message_id && ["status","error_code","error_message"].some(key=>Object.hasOwn(fields,key) && previous[key]!==fields[key])) {
      this.store.db.run("UPDATE session_coordination_dispatches SET report_generation=report_generation+1 WHERE dispatch_id=?", [id]);
      fields = { ...fields, report_message_id: null };
    }
    const allowed = ["target_worker_session_id", "mailbox_message_id", "operation_id", "status", "error_code", "error_message", "report_message_id", "request_json", "executor_session_id", "runtime_json"];
    const keys = Object.keys(fields).filter(key => allowed.includes(key));
    this.store.db.run(`UPDATE session_coordination_dispatches SET ${keys.map(key => `${key}=?`).join(",")},updated_at=? WHERE dispatch_id=?`,
      [...keys.map(key => fields[key]), new Date().toISOString(), id]);
    if (previous && fields.status!==previous.status && inspectable.has(fields.status))
      this.childDelivery?.repairChanged(previous.parent_worker_session_id,previous.target_worker_session_id,id,[fields.status,previous.report_generation]);
    if (fields.status === "failed" && previous && !previous.target_worker_session_id) {
      settleUnstartedChildren(this.store, { dispatchId: id });
    }
    this.store.scheduleSave();
    this.progress.scheduleDispatch(id);
    const request = previous?.executor_session_id && this.requests?.forShadow(previous.executor_session_id);
    if (request) this.requests.wakeDependents(request.request_id);
    this.changed(this.get(id)?.parent_worker_session_id);
    if (previous?.target_worker_session_id && !terminal.has(previous.status) && ["failed","cancelled"].includes(fields.status)
        && ["send","create"].includes(readDispatchRequest(previous).action)) {
      this.resumeAfterDelivery(previous.parent_worker_session_id,previous.target_worker_session_id);
    }
  }
  blockReviewedResult(id,mailId,code,message) {
    // The child's result is still current. Preserve its report generation so
    // the original review can recover; a newer dispatch invalidates it normally.
    this.store.db.run(`UPDATE session_coordination_dispatches SET status='blocked',error_code=?,error_message=?,updated_at=?
      WHERE dispatch_id=? AND report_message_id=?`,[code,message,new Date().toISOString(),id,mailId]);
    if(this.store.db.getRowsModified()){
      this.progress.scheduleDispatch(id);
      const dispatch=this.get(id);
      this.childDelivery?.repairChanged(dispatch.parent_worker_session_id,dispatch.target_worker_session_id,id,code);
      this.changed(dispatch.parent_worker_session_id);
    }
  }
  creationAttempt(row, request) {
    const key = `coordination:${row.dispatch_id}` + (request.reassignment ? ":replacement" : "");
    const retry = request.retryStartupOperationId && this.store.selectOne(
      `SELECT t.deletion_status,t.idempotency_key FROM project_session_startup_operations o JOIN logical_sessions t ON t.logical_session_id=o.worker_session_id
        WHERE o.startup_operation_id=? AND t.created_by_session_id=? AND t.parent_logical_session_id=? AND ${ordinaryWorker()}`,
      [request.retryStartupOperationId,row.source_session_id,row.parent_worker_session_id]);
    return retry?.deletion_status === "deleted"
      ? {key: key + ":" + request.retryStartupOperationId, retryId: null}
      : {key: retry?.idempotency_key ?? key, retryId: request.retryStartupOperationId};
  }
  failedCreation(row) {
    const request = readDispatchRequest(row);
    if (row.status !== "failed" || (request.action !== "create" && !request.reassignment) || row.target_worker_session_id) return null;
    return this.store.selectOne(`SELECT o.startup_operation_id,o.state,o.compensation_state,t.deletion_status,d.state AS cleanup_status,d.error_message AS cleanup_error
      FROM logical_sessions t JOIN project_session_startup_operations o ON o.worker_session_id=t.logical_session_id
      LEFT JOIN session_deletion_operations d ON d.worker_session_id=t.logical_session_id AND d.idempotency_key=o.startup_operation_id
      WHERE t.created_by_session_id=? AND t.idempotency_key=? AND ${ordinaryWorker()} ORDER BY o.rowid DESC LIMIT 1`,
      [row.source_session_id,this.creationAttempt(row,request).key]);
  }
  receipt(row) {
    row = withReceiptStatus(row);
    if (row.status==="cancelled" && row.error_code===skippedReclamation.error_code) {
      return {dispatchId:row.dispatch_id,targetWorkerSessionId:row.target_worker_session_id,status:row.status,
        errorCode:row.error_code,errorMessage:row.error_message,
        reclamation:{state:"skipped",errorCode:row.error_code,errorMessage:row.error_message}};
    }
    const task = row.target_worker_session_id && this.store.getWorkerSession(row.target_worker_session_id);
    const session = task?.legacy_session_id && this.store.getSession(task.legacy_session_id);
    const startup = this.failedCreation(row);
    const cleanupEvidence = startup?.state === "failed_manual_cleanup" && !startup.cleanup_status && this.store.selectOne(
      `SELECT json_extract(details_json,'$.evidence.code') AS code FROM project_session_startup_audit
       WHERE startup_operation_id=? AND event='startup.effect_resolved' AND json_extract(details_json,'$.phase') IN ('compensate_worktree','compensate_session')
         AND json_extract(details_json,'$.evidence.rejected')=1 ORDER BY rowid DESC LIMIT 1`, [startup.startup_operation_id]);
    const reclaim = (JSON.parse(row.request_json).action === 'request_reclamation' || row.error_code === 'CHILD_RECLAMATION_IN_PROGRESS') && this.store.selectOne(
      'SELECT * FROM child_reclamation_receipts WHERE worker_session_id=? AND parent_worker_session_id=?',[row.target_worker_session_id,row.parent_worker_session_id]);
    const op = reclaim?.operation_id && this.childDelivery.getOperation(reclaim.operation_id);
    const reroute = readDispatchRequest(row).reassignment;
    return { ...(reroute ? {reassignedFromWorkerSessionId:reroute.from} : {}), ...(JSON.parse(row.request_json).action === "create" ? {autoReclaimOnCompletion: row.target_worker_session_id
      ? Boolean(this.store.selectOne(`SELECT auto_reclaim_on_completion AS enabled FROM logical_sessions t WHERE t.logical_session_id=? AND ${ordinaryWorker()}`,[row.target_worker_session_id])?.enabled)
      : JSON.parse(row.request_json).closeoutMode==="host_on_result"} : {}), ...(reclaim ? {reclamation:{operationId:reclaim.operation_id,phase:reclaim.phase==='delivery'?op?.phase:reclaim.phase,
      state:reclaim.completed_at?'completed':reclaim.error_message?'blocked':reclaim.phase==='purge'?'running':op?.state,
      revision:op?.revision,errorCode:op?.errorCode,errorMessage:reclaim.error_message??op?.errorMessage}} : {}), dispatchId: row.dispatch_id, targetWorkerSessionId: row.target_worker_session_id, mailboxMessageId: row.mailbox_message_id,
      deliveryId: row.operation_id, status: row.status === "running" && session?.status === "blocked" ? "blocked" : row.status,
      errorCode: row.error_code, errorMessage: startup?.cleanup_error ?? row.error_message,
      ...(startup ? {startupCleanup:{startupOperationId:startup.startup_operation_id,
        state:startup.cleanup_status ?? startup.compensation_state,
        errorMessage:startup.cleanup_error ?? cleanupEvidence?.code ?? null}} : {}),
      ...(row.status==="failed" && unavailableTarget.has(row.error_code) && !row.mailbox_message_id ? {
        delivered:false, retryable:false, nextActions:["select_child","create_child"]
      } : {}),
      executionEvidence: row.operation_id ? this.store.getAgentTask(row.operation_id)?.executionEvidence ?? null : null };
  }
  pendingCreation(parentWorkerSessionId, roleId, request, runtime) {
    if (request.action !== "create" || request.reassignment) return null;
    // Pending creation identity is scoped to the parent, contributor Role,
    // requested title, and Provider. A changed definition is explicitly reported,
    // never overwritten or silently treated as a delivered amendment.
    return this.store.selectAll(`SELECT * FROM session_coordination_dispatches
      WHERE parent_worker_session_id=? AND source_role_id=? AND json_extract(request_json,'$.action')='create'
      AND json_extract(request_json,'$.creation.title')=? AND COALESCE(json_extract(request_json,'$.creation.roleId'),json_extract(request_json,'$.creation.agentId'))=?
      AND json_extract(runtime_json,'$.providerId')=?
      AND (status IN ('accepted','preparing','waiting_workspace','queued','running','waiting_dispatch','blocked','unknown')
        OR (target_worker_session_id IS NOT NULL AND status IN ('completed','cancelled')))
      ORDER BY created_at,dispatch_id`, [parentWorkerSessionId, roleId, request.creation.title, request.creation.roleId, runtime.providerId])
      .find(row => !row.target_worker_session_id || (() => {
        const task = this.store.getWorkerSession(row.target_worker_session_id);
        return task && !task.archived && !task.deletion_status && task.lifecycle_state !== "done";
      })()) ?? null;
  }
  reuseNotice(row, request) {
    const original = readDispatchRequest(row);
    const originalText = original.text ?? (row.mailbox_message_id
      ? this.store.selectOne("SELECT body FROM session_mailbox_messages WHERE message_id=?", [row.mailbox_message_id])?.body : null);
    const definitionChanged = JSON.stringify(original.creation) !== JSON.stringify(request.creation) || originalText !== request.text
      || original.afterDeliveryOf !== request.afterDeliveryOf || original.closeoutMode!==request.closeoutMode || original.reviewCriteria!==request.reviewCriteria || original.conflictJobId !== request.conflictJobId;
    return { ...this.receipt(row), reused: true, definitionChanged,
      reuseMessage: definitionChanged
        ? "已有使用同一 BOT 的同名创建请求，本次未重复创建。新定义与原请求不同，未覆盖或投递新增要求，请核对原请求后补充指令。"
        : "已有创建请求，复用原回执，未重复创建。" };
  }
  retireDuplicateCreation(row, canonical, request) {
    const notice = this.reuseNotice(canonical, request);
    this.update(row.dispatch_id, { status: "cancelled", error_code: "TASK_CREATION_DUPLICATE",
      error_message: `${notice.reuseMessage}原请求：${canonical.dispatch_id}` });
    this.scheduleReports();
  }
  dispatchScope(metadata) {
    let scope = this.collaboration.coordinationScope(metadata);
    const requestOwner = this.requests?.forShadow(scope.logicalSessionId);
    const executorSessionId = scope.logicalSessionId;
    if (requestOwner) {
      this.requests.assertDelegate(scope.logicalSessionId);
      const main = this.store.getLogicalSession(requestOwner.main_session_id);
      scope = this.collaboration.coordinationScope({ sessionId: main.logicalSessionId, providerBindingId: main.activeBinding.bindingId });
    }
    const delegation = this.shadow?.forShadow(scope.logicalSessionId);
    if (delegation) {
      this.shadow.assertDelegate(scope.logicalSessionId, "dispatch_children");
      const main = this.store.getLogicalSession(delegation.main_session_id);
      scope = this.collaboration.coordinationScope({ sessionId: main.logicalSessionId, providerBindingId: main.activeBinding.bindingId });
    }
    if (scope.logicalSessionId !== scope.parent.id || scope.parent.legacy_session_id !== scope.session.id) fail("TASK_PARENT_OUTSIDE_SCOPE");

    return {scope,requestOwner,delegation,executorSessionId};
  }
  setAutoReclaim(metadata, {workerSessionId, enabled, requestKey}) {
    const {scope,executorSessionId}=this.dispatchScope(metadata);
    if (typeof enabled !== "boolean" || typeof requestKey !== "string" || !requestKey.trim() || requestKey.length>200) fail("INVALID_INPUT");
    requireAccess(scope,"manage_descendant",this.store.getWorkerSession(workerSessionId),this.store);
    this.store.runInTransaction(() => {
      const previous = this.store.selectOne("SELECT enabled FROM child_reclaim_setting_changes WHERE worker_session_id=? AND request_key=?", [workerSessionId,requestKey]);
      if (previous) {
        if (Boolean(previous.enabled)!==enabled) fail("IDEMPOTENCY_CONFLICT");
        return;
      }
      this.store.db.run("INSERT INTO child_reclaim_setting_changes VALUES(?,?,?,?,?)",[workerSessionId,requestKey,executorSessionId,Number(enabled),new Date().toISOString()]);
      this.store.db.run(`UPDATE logical_sessions AS t SET auto_reclaim_on_completion=? WHERE t.logical_session_id=? AND ${ordinaryWorker()}`,[Number(enabled),workerSessionId]);
    });
    this.scheduleReports();
    this.changed(scope.parent.id);
    return {workerSessionId,autoReclaimOnCompletion:Boolean(this.store.selectOne(`SELECT auto_reclaim_on_completion AS enabled FROM logical_sessions t WHERE t.logical_session_id=? AND ${ordinaryWorker()}`,[workerSessionId]).enabled)};
  }
  resolveDeliveryChild({ scope, executorSessionId }, workerSessionId) {
    if (workerSessionId !== scope.parent.id) {
      const child = this.store.getWorkerSession(workerSessionId);
      this.collaboration.assertDirectChild(scope, child);
      return child;
    }
    const child = scope.parent;
    if (executorSessionId !== scope.logicalSessionId || !child.parent_logical_session_id)
      fail("TASK_PARENT_OUTSIDE_SCOPE", "只有子任务当前任务会话可以交付自身。", 403);
    const parent = this.store.getWorkerSession(child.parent_logical_session_id);
    if (!parent || parent.project_id !== child.project_id || parent.archived || parent.deletion_status
        || parent.lifecycle_state === "done") fail("TASK_PARENT_UNAVAILABLE", "父任务已不可用。", 403);
    return child;
  }
  deliverChild(metadata, { workerSessionId, requestKey }, reviewTarget = null) {
    const context = this.dispatchScope(metadata);
    const { scope } = context;
    if (typeof requestKey !== "string" || !requestKey.trim() || requestKey.length > 200) fail("INVALID_INPUT");
    const child = this.resolveDeliveryChild(context, workerSessionId);
    if (context.delegation) {
      this.shadow.assertDelegate(context.executorSessionId,"deliver_children");
      if(reviewTarget?.workerSessionId!==child.id || !this.shadow.currentReview(reviewTarget,scope.parent.id))
        fail("SHADOW_REVIEW_CHANGED","影子会话只可交付已核对的本次派发结果。",403);
    }
    const actor = { type: workerSessionId === scope.parent.id ? "child_session" : "parent_session", id: context.executorSessionId };
    const approval = { operationId: `child-deliver:${scope.logicalSessionId}:${workerSessionId}:${requestKey}` };
    return this.store.runInTransaction(() => {
      const existing = this.store.selectOne("SELECT operation_id FROM child_session_delivery_operations WHERE approval_operation_id=?", [approval.operationId]);
      if (existing) {
        const prior = this.childDelivery.getOperation(existing.operation_id);
        if (prior.workerSessionId !== child.id || prior.parentWorkerSessionId !== child.parent_logical_session_id
          || prior.projectId !== child.project_id || prior.progress.purpose !== "deliver_only") {
          fail("IDEMPOTENCY_CONFLICT", "The existing delivery belongs to a different child or parent.", 409);
        }
        return this.childDelivery.present(prior);
      }
      if (child.archived || child.deletion_status || childReclamationActive(this.store, child.id)) fail("CHILD_TASK_INACTIVE");
      const snapshot = { version: 2, workerSessionId, parentWorkerSessionId: child.parent_logical_session_id, projectId: child.project_id,
        title: child.title, taskRevision: child.revision, sessionIds: [], git: null, artifacts: [] };
      const op = this.childDelivery.repository.createFromApproval(approval, snapshot, actor, "deliver_only");
      this.childDelivery.wake(op.operationId);
      return this.childDelivery.present(op);
    });
  }
  reclaimAll(metadata,{requestKey}) {
    const {scope}=this.dispatchScope(metadata);
    if (typeof requestKey!=="string" || !requestKey.trim() || requestKey.length>100) fail("INVALID_INPUT");
    return this.store.runInTransaction(() => {
      const saved=this.store.selectOne("SELECT receipt_json FROM child_reclaim_batches WHERE parent_id=? AND request_key=?",[scope.parent.id,requestKey]);
      if (saved) return JSON.parse(saved.receipt_json);
      const targets=this.store.selectAll(`SELECT t.logical_session_id AS id FROM logical_sessions t WHERE parent_logical_session_id=? AND ${ordinaryWorker()} AND archived=0
        AND deletion_status IS NOT 'deleted' AND NOT (${unstartedChildFailure}) ORDER BY id`,[scope.parent.id]);
      const completed=this.store.selectAll("SELECT worker_session_id FROM child_reclamation_receipts WHERE parent_worker_session_id=? AND completed_at IS NOT NULL ORDER BY worker_session_id",[scope.parent.id]).map(row=>row.worker_session_id);
      const items=targets.map(({id})=>({action:"request_reclamation",workerSessionId:id,text:"回收直属子任务",idempotencyKey:`reclaim-all:${requestKey.length}:${requestKey}:${id}`}));
      const batch=this.progress.ensure(scope,"reclaim-all:"+requestKey);
      const batchId=batch.batch_id;
      for (const workerSessionId of completed) {
        this.store.db.run(`INSERT OR IGNORE INTO coordination_progress_assignments(batch_id,assignment_id,worker_session_id,created_at,state_json)
          VALUES(?,?,?,?,?)`,[batchId,workerSessionId,workerSessionId,batch.created_at,JSON.stringify({reclamationRequested:true})]);
      }
      const dispatches=[];
      for (let offset=0;offset<items.length;offset+=10) {
        const receipt=this.acceptDispatch(metadata,{items:items.slice(offset,offset+10)},{sourceTurnId:"reclaim-all:"+requestKey,batchId});
        dispatches.push(...receipt.dispatches);
      }
      this.progress.schedule(batchId);
      const receipt={accepted:true,batchId,targets:[...new Set([...targets.map(row=>row.id),...completed])],completed,dispatches};
      this.store.db.run("INSERT INTO child_reclaim_batches VALUES(?,?,?)",[scope.parent.id,requestKey,JSON.stringify(receipt)]);
      return receipt;
    });
  }
  acceptDispatch(metadata, input, progressContext = {}) {
    const {scope,requestOwner,delegation,executorSessionId}=this.dispatchScope(metadata);
    const progressScope = scope;
    const requestTurnId = requestOwner && `coordination:${requestOwner.request_id}:${requestOwner.attempt}`;
    if (!input || Object.keys(input).some(key => key !== "items")) fail("INVALID_DISPATCH", "Only items may be supplied.", 400);
    if (!Array.isArray(input?.items) || input.items.length < 1 || input.items.length > 100) fail("INVALID_TASK_BATCH_SIZE", "Dispatch accepts 1-100 items, internally admitted in groups of ten.", 400);
    if(input.items.length>10) {
      if(new Set(input.items.map(item=>item.idempotencyKey)).size!==input.items.length) fail("DUPLICATE_TASK_BATCH_KEY");
      const sourceTurnId=progressContext.sourceTurnId ?? requestTurnId ?? scope.session.external?.activeTurnId ?? `dispatch-admission:${randomUUID()}`;
      const dispatches=[];let batchId=progressContext.batchId ?? null;
      for(let offset=0;offset<input.items.length;offset+=10) {
        const receipt=this.acceptDispatch(metadata,{items:input.items.slice(offset,offset+10)},{...progressContext,sourceTurnId,batchId,partialBatch:true});
        batchId=receipt.batchId;dispatches.push(...receipt.dispatches);
      }
      return dispatchBatchReceipt(batchId,dispatches,"派发已受理，子任务正在准备，尚不代表已开始执行。立即交还控制权；不要轮询。");
    }
    if (input.items.some(item => !item || typeof item !== "object" || Array.isArray(item) ||
        (item.interruptRunning !== undefined && typeof item.interruptRunning !== "boolean"))) fail("INVALID_DISPATCH");
    const interrupt = input.items.some(item => item.interruptRunning === true);
    if (interrupt && (input.items.length !== 1 || input.items[0].action !== "send")) fail("INVALID_DISPATCH");
    let interruptTarget;
    const prepared = input.items.map(({ interruptRunning, ...item }) => this.collaboration.prepareCoordinationDispatch(scope, item, {
      partialBatch: input.items.length>1 || progressContext.partialBatch===true,
      replay: Boolean(this.store.selectOne("SELECT 1 FROM session_coordination_dispatches WHERE source_session_id=? AND idempotency_key=?", [scope.logicalSessionId, item?.idempotencyKey ?? null]))
    }));
    if (new Set(prepared.map(item => item.request.idempotencyKey)).size !== prepared.length) fail("DUPLICATE_TASK_BATCH_KEY");
    const rows = [], reused = new Map(), amendments = [];
    const shadowOwner = prepared.some(({request})=>request.action!=="request_reclamation") && this.shadow && !delegation
      ? this.shadow.reserve(scope.logicalSessionId) : null;
    const sourceTurnId = progressContext.sourceTurnId ?? requestTurnId ?? scope.session.external?.activeTurnId ?? `dispatch-admission:${randomUUID()}`;
    let batch;
    this.store.runInTransaction(() => {
      for (const { request, runtime, targetUnavailable } of prepared) {
        // Reuse each original amendment even when the summary handles a batch.
        // executor_session_id remains the original request identity for UI replies.
        if (!targetUnavailable && delegation && request.action === "send") {
          const explicit = progressContext.managementDispatchId && this.get(progressContext.managementDispatchId);
          const management = explicit?.target_worker_session_id === request.workerSessionId ? explicit
            : this.store.selectOne(`SELECT * FROM session_coordination_dispatches WHERE parent_worker_session_id=? AND target_worker_session_id=?
              AND json_extract(request_json,'$.action')='send' AND (error_code='SHADOW_REVIEW_PENDING' OR json_extract(runtime_json,'$.managementAdmissionKey')=?)
              ORDER BY created_at,dispatch_id LIMIT 1`, [scope.parent.id, request.workerSessionId, request.idempotencyKey]);
          if (management?.parent_worker_session_id === scope.parent.id && JSON.parse(management.request_json).action === "send" && (management.error_code === "SHADOW_REVIEW_PENDING"
            || JSON.parse(management.runtime_json).managementExecutorSessionId)) {
            if (management.error_code === "SHADOW_REVIEW_PENDING") this.update(management.dispatch_id, {
              status: "accepted", error_code: null, error_message: null,
              runtime_json: JSON.stringify({ ...JSON.parse(management.runtime_json),
                managementExecutorSessionId: executorSessionId, managementAdmissionKey: request.idempotencyKey }) });
            rows.push(this.get(management.dispatch_id));
            continue;
          }
        }
        const old = this.store.selectOne("SELECT * FROM session_coordination_dispatches WHERE source_session_id=? AND idempotency_key=?", [scope.logicalSessionId, request.idempotencyKey]);
        if (old) {
          const saved = readDispatchRequest(old);
          if (request.action === "request_reclamation" && saved.action === request.action && old.target_worker_session_id === request.workerSessionId
              && this.store.selectOne(`SELECT 1 FROM logical_sessions t WHERE t.logical_session_id=? AND ${ordinaryWorker()} AND deletion_status='deleted'`,[request.workerSessionId])) {
            rows.push(old); continue;
          }
          // Both fields are advanced by the host on retry or workspace recovery.
          // Only compare the original, caller-controlled dispatch definition.
          delete saved.retryStartupOperationId;
          delete saved.executionGeneration;
          delete saved.reassignment;
          if (saved.text === null && old.mailbox_message_id) {
            const body=this.store.selectOne("SELECT body FROM session_mailbox_messages WHERE message_id=?", [old.mailbox_message_id])?.body;
            const context=readDispatchRequest(old).reassignment?.context;
            saved.text=context && body?.startsWith(context+"\n\n") ? body.slice(context.length+2) : body;
          }
          if (JSON.stringify(saved) !== JSON.stringify(request)) fail("IDEMPOTENCY_CONFLICT", "Use the original dispatch key only for the same instruction.");
          rows.push(old); continue;
        }
        if (request.action === "request_reclamation") {
          const original = this.store.selectOne(`SELECT d.* FROM child_reclamation_receipts r
            JOIN session_coordination_dispatches d ON d.dispatch_id=r.dispatch_id
            WHERE r.session_id=? AND r.worker_session_id=? AND json_extract(d.request_json,'$.action')='request_reclamation'`,[scope.logicalSessionId,request.workerSessionId]);
          if (original) { rows.push(original); continue; }
        }
        const pending = this.pendingCreation(scope.parent.id, scope.session.agentId, request, runtime);
        if (pending) { rows.push(pending); reused.set(rows.length - 1, this.reuseNotice(pending, request)); continue; }
        const skip = request.action === "request_reclamation" && isUnstartedChild(this.store,request.workerSessionId);
        const wait = request.afterDeliveryOf && !this.hasDelivery(scope.parent.id, request.afterDeliveryOf);
        const id = `dispatch:${randomUUID()}`, now = new Date().toISOString();
        this.store.db.run(`INSERT INTO session_coordination_dispatches
          (dispatch_id,source_session_id,parent_worker_session_id,source_role_id,idempotency_key,request_json,runtime_json,mode_at_admission,target_worker_session_id,created_at,updated_at,status,error_code,error_message)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [id, scope.logicalSessionId, scope.session.workerSessionId, scope.session.agentId, request.idempotencyKey,
          JSON.stringify(request), JSON.stringify(runtime),
          scope.parent.coordination_enabled === 1 ? 1 : 0, targetUnavailable ? null : request.workerSessionId ?? null, now, now,
          skip ? skippedReclamation.status : wait ? "waiting_dispatch" : "accepted",
          skip ? skippedReclamation.error_code : wait ? "WAITING_CHILD_DELIVERY" : null,
          skip ? skippedReclamation.error_message : wait ? "等待前置子任务交付到父工作区，交付后自动创建。" : null]);
        if (requestOwner || delegation) this.store.db.run("UPDATE session_coordination_dispatches SET executor_session_id=? WHERE dispatch_id=?", [executorSessionId, id]);
        if (targetUnavailable) {
          this.update(id,{status:"failed",error_code:"DISPATCH_TARGET_UNAVAILABLE",error_message:unavailableTarget.get("DISPATCH_TARGET_UNAVAILABLE")+"。"+alternativeTarget});
          rows.push(this.get(id));
          continue;
        }
        // Capture only an existing dispatch for this child. A replay or a later turn must never be interrupted.
        if (interrupt) interruptTarget = this.store.selectOne(`SELECT a.session_id AS sessionId, a.target_turn_id AS turnId
          FROM logical_sessions t JOIN agent_operations a ON a.session_id=t.legacy_session_id
          JOIN session_coordination_dispatches d ON d.operation_id=a.operation_id AND d.target_worker_session_id=t.logical_session_id
          WHERE t.logical_session_id=? AND ${ordinaryWorker()} AND t.parent_logical_session_id=d.parent_worker_session_id AND d.parent_worker_session_id=? AND a.status='running' AND a.target_turn_id IS NOT NULL LIMIT 1`,
          [request.workerSessionId, scope.parent.id]);
        if (request.action === "send" && !this.deliverChildInstruction(scope, this.get(id), request)) {
          rows.push(this.get(id));
          continue;
        }
        rows.push(this.get(id));
        if (request.action==="send") this.childDelivery?.repairChanged(scope.parent.id,request.workerSessionId,id,"replacement");
        if (request.action === "send") amendments.push({ id, workerSessionId: request.workerSessionId, text: request.text.slice(0, 2400) });
      }
      for (let index=0; index<rows.length; index++) {
        const row=rows[index];
        if(JSON.parse(row.request_json).action==="request_reclamation") rows[index]=this.handoffReclamation(row);
      }
      const allReused = rows.length && rows.every((row,index)=>reused.has(index)||row.progress_batch_id);
      const candidate = allReused && rows[0].progress_batch_id ? this.progress.batch(rows[0].progress_batch_id) : null;
      const reuseBatch = candidate?.source_session_id===scope.logicalSessionId ? candidate.batch_id : null;
      batch=this.progress.ensure(progressScope,sourceTurnId,progressContext.batchId??reuseBatch);
      this.progress.attach(batch, rows.filter(row => row.error_code !== skippedReclamation.error_code &&
        (row.status !== "failed" || !unavailableTarget.has(row.error_code) || row.mailbox_message_id)));
      if (shadowOwner && amendments.length) this.shadow.revise(scope.logicalSessionId);
    });
    this.store.scheduleSave();
    if (shadowOwner) this.shadow.requestRecovery(scope.logicalSessionId);
    for (const row of rows) if (row.status === "accepted") this.runDispatch(row.dispatch_id);
    this.changed(scope.parent.id);
    const result = dispatchBatchReceipt(batch.batch_id, rows.map((row, index) => reused.get(index) ?? this.receipt(row)), rows.every(row => readDispatchRequest(row).action === "request_reclamation")
      ? "宿主已登记回收。请按每项 reclamation 回执说明当前步骤和阻塞原因，后续由宿主自动推进。"
      : "派发已受理，子任务正在准备，尚不代表已开始执行。立即将控制权交还用户，不要轮询等待子任务。");
    if (rows.every(row => row.error_code === skippedReclamation.error_code)) result.instruction = skippedReclamation.error_message;
    if (rows.every(row => row.error_code === "WAITING_CHILD_DELIVERY")) {
      result.instruction = "已登记等待，前置成果交付后宿主将自动创建子任务。无需轮询或重复派发。";
    }
    if (interruptTarget && result.accepted && rows[0].mailbox_message_id) result.interruptTarget = interruptTarget;
    return result;
  }
  deliverChildInstruction(scope, row, request) {
    const id = row.dispatch_id;
    const child = workerIncludingDeleted(this.store, row.target_worker_session_id);
    requireAccess(scope,"manage_descendant",child,this.store);
    let code;
    if (child.deletion_status === "deleted") code = "CHILD_TASK_RECLAIMED";
    else if (child.deletion_status || childReclamationActive(this.store, child.id)) code = "CHILD_RECLAMATION_IN_PROGRESS";
    else if (child.archived || child.lifecycle_state === "done") code = "CHILD_TASK_INACTIVE";
    if (code) {
      const result=routeUnavailable(this,scope,row,child,request,code);
      if (result==="reassigned") return false;
      if (result==="waiting" || result==="paused") {
        this.update(id,{status:"waiting_dispatch",error_code:result==="paused"?MANUAL_CHILD_STOP:code,
          error_message:result==="paused"?MANUAL_CHILD_STOP_MESSAGE:"等待当前交付结束，随后自动核对返工目标。"});
        return false;
      }
      if (result!=="restored") {
      this.update(id, {status:"failed", error_code:code, error_message:unavailableTarget.get(code) + "。" + alternativeTarget});
      return false;
      }
    }
    const logical = this.store.getLogicalSessionByLegacySessionId(child.legacy_session_id);
    if (!logical || logical.logicalSessionId !== child.id || logical.archived || logical.deletedAt) fail("RECIPIENT_SESSION_UNAVAILABLE");
    const message = this.mailbox.receiveEvent({ recipientSessionId: logical.logicalSessionId, sourceType: "background", sourceId: id,
      body: request.reassignment?.context ? request.reassignment.context+"\n\n"+request.text : request.text, intent: "action_required", idempotencyKey: id,
      authorization: { ownerLogicalSessionId: logical.logicalSessionId, sourceId: id,
        coordinationDispatchId: id, sourceSessionId: row.source_session_id, purpose: "child_instruction" } });
    this.update(id, { mailbox_message_id: message.messageId, operation_id: message.operationId,
      status: "queued", error_code:null,error_message:null,request_json: JSON.stringify({ ...readDispatchRequest(row), text: null }) });
    return true;
  }
  handoffReclamation(row) {
    if (row.status === "cancelled") return row;
    const target=workerIncludingDeleted(this.store, row.target_worker_session_id);
    requireAccess({session:{id:row.source_session_id},parent:this.store.getWorkerSession(row.parent_worker_session_id)},"manage_descendant",target,this.store);
    const receipt = this.childDelivery.admitReclamation({workerSessionId:row.target_worker_session_id,parentId:target.parent_logical_session_id,
      dispatchId:row.dispatch_id,actor:{type:'parent_session',id:row.source_session_id}});
    if (receipt.skipped) this.update(row.dispatch_id,skippedReclamation);
    else if(row.status!=='completed' || row.error_code) this.update(row.dispatch_id,{
      status:'completed',error_code:null,error_message:null
    });
    return this.get(row.dispatch_id);
  }
  reportOwner(row) {
    return this.shadow?.forShadow(row.source_session_id)?.main_session_id
      ?? this.store.selectOne("SELECT main_session_id FROM coordination_shadow_reports WHERE shadow_session_id=? LIMIT 1", [row.source_session_id])?.main_session_id
      // Older dispatches used the summary executor as source. Their progress
      // batch already records the main Session, even if no report was published.
      ?? this.store.selectOne("SELECT source_session_id FROM coordination_progress_batches WHERE batch_id=? AND parent_worker_session_id=?",
        [row.progress_batch_id, row.parent_worker_session_id])?.source_session_id
      ?? row.source_session_id;
  }
  sourceContext(row) {
    const logical = this.store.getLogicalSession(this.reportOwner(row));
    if (!logical || logical.archived || logical.activeBinding?.state !== "active") fail("SOURCE_SESSION_UNAVAILABLE");
    const metadata = { sessionId: logical.logicalSessionId, providerBindingId: logical.activeBinding.bindingId };
    const scope = this.collaboration.coordinationScope(metadata);
    if (scope.parent.id !== row.parent_worker_session_id) fail("TASK_PARENT_OUTSIDE_SCOPE");
    return { metadata, scope };
  }
  runDispatch(id) { return this.scheduleDispatch(id); }


  validateMailbox(row, authorization) {
    if (authorization.observedOperationId) {
      const work = this.adoptedExecution(this.store.getAgentTask(authorization.observedOperationId));
      const session = work && this.store.getSession(work.sessionId);
      const child = session?.workerSessionId && this.store.getWorkerSession(session.workerSessionId);
      const parent = child?.parent_logical_session_id && this.store.getWorkerSession(child.parent_logical_session_id);
      const main = parent?.legacy_session_id && this.store.getLogicalSessionByLegacySessionId(parent.legacy_session_id);
      if (!child || child.legacy_session_id !== session.id || child.id !== authorization.childWorkerSessionId || child.project_id !== parent?.project_id
        || row.source_id !== work.operationId || main?.logicalSessionId !== authorization.mainSessionId) fail("COORDINATION_REPORT_SCOPE_INVALID");
      this.shadow?.assertRecipient(row, main.logicalSessionId);
      return;
    }
    const dispatch = this.get(authorization.coordinationDispatchId);
    if (!dispatch || dispatch.dispatch_id !== row.source_id) fail("COORDINATION_AUTHORIZATION_REVOKED");
    if (authorization.purpose==="shadow_report" && row.message_id &&
        (dispatch.report_message_id!==row.message_id || dispatch.report_generation!==authorization.reportGeneration || !inspectable.has(dispatch.status))) {
      const owner=this.reportOwner(dispatch);
      const sibling=this.store.selectAll(`SELECT * FROM session_coordination_dispatches
        WHERE parent_worker_session_id=? AND report_message_id=? AND dispatch_id<>? LIMIT 8`,
        [dispatch.parent_worker_session_id,row.message_id,dispatch.dispatch_id])
        .find(d=>inspectable.has(d.status) && this.reportOwner(d)===owner);
      if(!sibling)fail("COORDINATION_REPORT_SCOPE_INVALID");
      this.sourceContext(sibling);
      this.shadow.assertRecipient(row,owner);
      return;
    }
    const { scope } = this.sourceContext(dispatch);
    if (authorization.purpose === "shadow_requirement") {
      this.shadow?.assertRecipient(row, this.reportOwner(dispatch));
      return;
    }
    if (authorization.purpose === "shadow_report") {
      this.shadow?.assertRecipient(row, this.reportOwner(dispatch));
      if (!inspectable.has(dispatch.status) || authorization.reportGeneration !== dispatch.report_generation) fail("COORDINATION_REPORT_SCOPE_INVALID");
      return;
    }
    if (authorization.purpose === "parent_report") {
      if (this.shadow) {
        this.shadow.assertRecipient(row, this.reportOwner(dispatch));
        if (!inspectable.has(dispatch.status) || authorization.reportGeneration !== dispatch.report_generation) fail("COORDINATION_REPORT_SCOPE_INVALID");
        return;
      }
      if (authorization.statusNotice && (!Number.isSafeInteger(authorization.reportGeneration)
        || authorization.reportGeneration < 0 || authorization.reportGeneration > dispatch.report_generation)) fail("COORDINATION_REPORT_SCOPE_INVALID");
      if (row.recipient_session_id !== this.reportOwner(dispatch)
        || (!authorization.statusNotice && (!terminal.has(dispatch.status) || authorization.reportGeneration !== dispatch.report_generation))) fail("COORDINATION_REPORT_SCOPE_INVALID");
      return;
    }
    const child = this.store.getWorkerSession(dispatch.target_worker_session_id);
    requireAccess(scope,"manage_descendant",child,this.store);
    const recipient = this.store.getLogicalSession(row.recipient_session_id);
    if (!recipient || recipient.logicalSessionId !== child.id || child.legacy_session_id !== recipient.legacySessionId
        || this.store.getSession(recipient.legacySessionId)?.workerSessionId !== child.id || terminal.has(dispatch.status)) fail("COORDINATION_INSTRUCTION_STALE");
  }
  pendingShadowReview(shadowId, messageId, options) {
    return this.pendingShadowReviewTargets(shadowId, messageId, options).length > 0;
  }
  pendingShadowReviewTargets(shadowId, messageId, { requirementChanged = false } = {}) {
    const shadow = this.shadow?.forShadow(shadowId);
    if (!shadow || !messageId) return [];
    const mail = this.store.selectOne(`SELECT * FROM session_mailbox_messages WHERE message_id=? AND recipient_session_id=?
      AND source_type='background' AND disposition='pending' AND adopted_turn_id IS NULL`, [messageId,shadowId]);
    if (!mail) return [];
    const auth = JSON.parse(mail.authorization_json);
    if (auth.ownerLogicalSessionId !== shadowId) return [];
    try {
      if (auth.purpose === "shadow_delivery_blocked") {
        const context = this.shadow.deliveryBlockContext(mail, auth);
        if (!context || (requirementChanged && !this.deliveryNeedsRevisionReview(mail, context))) return [];
        return [context.workerSessionId];
      }
      if (auth.purpose !== "shadow_report") return [];
      this.validateMailbox(mail, auth);
    } catch (error) {
      if (error.statusCode >= 400 && error.statusCode < 500) return [];
      throw error;
    }
    // One report can cover multiple dispatches. Only current, unreviewed
    // results still owned by this parent can resume child management.
    const targets = auth.observedOperationId
      ? this.store.selectAll(`SELECT t.logical_session_id AS id FROM logical_sessions t WHERE t.logical_session_id=? AND ${ordinaryWorker()} AND t.parent_logical_session_id=? AND t.archived=0 AND t.deletion_status IS NULL
          AND (SELECT op.operation_id FROM agent_operations op WHERE op.session_id=t.legacy_session_id ORDER BY op.created_at DESC,op.rowid DESC LIMIT 1)=?
          AND NOT EXISTS (SELECT 1 FROM coordination_shadow_reclamation r WHERE r.worker_session_id=t.logical_session_id AND r.updated_at>=?)`,
        [auth.childWorkerSessionId,shadow.parent_worker_session_id,auth.observedOperationId,mail.created_at])
      : this.store.selectAll(`SELECT d.target_worker_session_id AS id FROM session_coordination_dispatches d JOIN logical_sessions t ON t.logical_session_id=d.target_worker_session_id AND ${ordinaryWorker()}
          WHERE d.parent_worker_session_id=? AND t.parent_logical_session_id=d.parent_worker_session_id AND d.report_message_id=? AND t.archived=0 AND t.deletion_status IS NULL
          AND d.dispatch_id=(SELECT recent.dispatch_id FROM session_coordination_dispatches recent WHERE recent.parent_worker_session_id=d.parent_worker_session_id
            AND recent.target_worker_session_id=t.logical_session_id AND json_extract(recent.request_json,'$.action') IN ('send','create')
            AND NOT (recent.status='failed' AND recent.mailbox_message_id IS NULL AND recent.operation_id IS NULL)
            ORDER BY recent.rowid DESC LIMIT 1)
          AND NOT EXISTS (SELECT 1 FROM coordination_shadow_reclamation r WHERE r.worker_session_id=t.logical_session_id AND json_extract(r.recovery_json,'$.latestDispatchId')=d.dispatch_id)`,
        [shadow.parent_worker_session_id,messageId]);
    return targets.filter(({id}) => !manualChildHold(this.store, id) && !this.store.selectOne(
      "SELECT 1 FROM child_session_delivery_operations WHERE child_worker_session_id=? AND state<>'superseded' AND created_at>=? LIMIT 1",
      [id,mail.created_at])).map(target => target.id);
  }
  deliveryNeedsRevisionReview(mail, block) {
    if (block.errorCode !== "SHADOW_REVIEW_CHANGED") return false;
    const owner = this.store.selectOne(`SELECT d.report_message_id FROM child_session_delivery_operations o
      JOIN logical_sessions child ON child.logical_session_id=o.child_worker_session_id AND ${ordinaryWorker('child')} AND child.parent_logical_session_id=o.parent_worker_session_id
      JOIN coordination_shadow_reclamation r ON r.worker_session_id=child.logical_session_id AND o.approval_operation_id=r.report_id||':'||child.logical_session_id
      LEFT JOIN session_coordination_dispatches d ON d.dispatch_id=(SELECT dispatch_id FROM session_coordination_dispatches
        WHERE target_worker_session_id=child.logical_session_id ORDER BY created_at DESC,dispatch_id DESC LIMIT 1)
      WHERE o.operation_id=? AND child.archived=0 AND child.deletion_status IS NULL
        AND r.updated_at<=? AND (d.created_at IS NULL OR d.created_at<=?)`,
    [block.operationId,mail.created_at,mail.created_at]);
    if (!owner) return false;
    // The latest dispatch may already own a pending review of this same result.
    // Give that route priority when its own mailbox and delivery checks still pass.
    const result = owner.report_message_id && this.store.selectOne(`SELECT m.message_id FROM session_mailbox_messages m
      JOIN agent_operations a ON a.operation_id=m.operation_id
      LEFT JOIN session_turns t ON t.session_id=a.session_id AND t.turn_id=a.target_turn_id
      WHERE m.message_id=? AND m.recipient_session_id=? AND json_extract(m.authorization_json,'$.purpose')='shadow_report'
        AND (a.status IN ('queued','running') OR (a.status='failed' AND t.execution_status='failed'
          AND json_extract(a.execution_evidence_json,'$.cancellation') IS NULL
          AND json_extract(a.source_json,'$.coordinationContinuation.segment')=0
          AND (json_extract(t.failure_json,'$.code')='SHADOW_REQUIREMENT_CHANGED'
            OR json_extract(a.source_json,'$.coordinationContinuation.phase')='review_timeout')))`,
    [owner.report_message_id,mail.recipient_session_id]);
    return !result || !this.pendingShadowReviewTargets(mail.recipient_session_id, result.message_id).includes(block.workerSessionId);
  }
  adoptedExecution(operation) {
    if (!operation?.operationId) return operation;
    const message = this.store.selectOne(`SELECT * FROM session_mailbox_messages
      WHERE operation_id=? AND disposition='adopted' AND adopted_turn_id IS NOT NULL`, [operation.operationId]);
    if (!message) return operation;
    const turn = this.store.getSessionTurn(message.adopted_provider_session_id,message.adopted_binding_id,message.adopted_turn_id);
    const status = turn?.executionStatus ?? turn?.execution_status;
    return { ...operation, status: status === "blocked" ? "waiting_input" : status === "running" ? "running"
      : terminal.has(status) ? status : "blocked",
      sessionId:message.adopted_provider_session_id, targetTurnId: message.adopted_turn_id };
  }
  retryDispatch(metadata, id) {
    const {scope} = this.dispatchScope(metadata), row = this.get(id);
    if (!row || row.source_session_id !== scope.logicalSessionId || row.parent_worker_session_id !== scope.parent.id) fail("TASK_PARENT_OUTSIDE_SCOPE");
    if (row.error_code === "CHILD_INSTRUCTION_NOT_SENT") return {...this.receipt(row),reused:true,retryAction:"select_another_child"};
    if (row.error_code === "WAITING_CHILD_DELIVERY") {
      this.resumeAfterDelivery(row.parent_worker_session_id, readDispatchRequest(row).afterDeliveryOf);
      return {...this.receipt(this.get(id)), reused:true, retryAction:"inspect_delivery"};
    }
    if (JSON.parse(row.request_json).action==='request_reclamation') {
      const receipt=this.store.runInTransaction(()=>this.handoffReclamation(row));
      return {...this.receipt(receipt ?? this.get(id)),reused:true,retryAction:'inspect_delivery'};
    }
    if (row.error_code !== "CHILD_RECLAMATION_IN_PROGRESS" && unavailableTarget.has(row.error_code) && !row.mailbox_message_id) return {...this.receipt(row),reused:true,retryAction:"select_another_child"};
    if (row.error_code === "CHILD_RECLAMATION_IN_PROGRESS" ||
        (JSON.parse(row.request_json).action === "send" && childReclamationActive(this.store,row.target_worker_session_id))) {
      return {...this.receipt(row),reused:true,retryAction:"inspect_delivery"};
    }
    const managementMessage = row.mailbox_message_id && !row.operation_id
      ? this.store.selectOne("SELECT * FROM session_mailbox_messages WHERE message_id=?", [row.mailbox_message_id]) : null;
    const managementWork = managementMessage?.operation_id && this.store.getAgentTask(managementMessage.operation_id);
    const managementAuthorization = parseJson(managementMessage?.authorization_json);
    const awaitingSummary = managementAuthorization?.purpose === "shadow_requirement"
      && managementAuthorization?.coordinationDispatchId === row.dispatch_id
      && ["waiting_dispatch", "blocked", "failed"].includes(row.status);
    const managementSettled = managementWork && ["failed", "cancelled"].includes(managementWork.status)
      && ["rejected", "settled"].includes(managementWork.source?.dispatchBlock?.kind);
    if (managementMessage?.disposition === "pending" && awaitingSummary && managementSettled && !managementWork.targetTurnId && !managementWork.source?.mailboxDispatchAttempted && this.mailbox.resumeUnsentReceipt(managementWork)) {
      this.store.updateAgentTask(managementWork.operationId, { status: "queued", lastError: null,
        source: { ...managementWork.source, dispatchBlock: null } });
      this.update(id,{status:"waiting_dispatch",error_code:"SHADOW_REVIEW_PENDING",error_message:"正在恢复汇总处理，子任务尚未收到指令。"});
      this.mailbox.wake(managementWork.sessionId,managementWork.operationId);
      return {...this.receipt(this.get(id)),reused:true,retryAction:"resume_summary_management"};
    }
    if (row.error_code === "SHADOW_REVIEW_PENDING") {
      void this.shadow.requestRecovery(this.reportOwner(row));
      return { ...this.receipt(row), reused: true, retryAction: "await_summary_management" };
    }
    if(row.mailbox_message_id) {
      const message=this.store.selectOne("SELECT * FROM session_mailbox_messages WHERE message_id=?",[row.mailbox_message_id]);
      const operation=row.operation_id && this.adoptedExecution(this.store.getAgentTask(row.operation_id));
      if(!message || !operation) fail("DISPATCH_RECEIPT_NOT_FOUND","原投递记录不存在，无法恢复原指令。");
      const deliveryId=operation.deliveryId ?? operation.source?.deliveryId;
      const delivery=deliveryId && this.store.getMessageDelivery?.(deliveryId);
      const turnId=operation.targetTurnId ?? delivery?.providerTurnId ?? message.adopted_turn_id;
      if(turnId || operation.status==="completed" || message.disposition==="adopted") {
        const blocked=operation.status==="blocked";
        this.update(id,blocked ? {status:'blocked',error_code:'DISPATCH_RECEIPT_NOT_FOUND',error_message:'接手该消息的执行缺少有效回执，保留原消息。'}
          : {status:inspectable.has(operation.status)?operation.status:"running",error_code:null,error_message:null});
        return {...this.receipt(this.get(id)),reused:true, retryAction: blocked || terminal.has(operation.status) ? "inspect_original_result" : "reuse_running", originalOperationId: operation.operationId, originalTurnId: turnId ?? null};
      }
      if(operation.status==="queued" && !operation.source?.mailboxDispatchAttempted && !operation.executionEvidence?.cancellation) {
        this.update(id,{status:"queued",error_code:null,error_message:null});
        this.mailbox.wake(operation.sessionId,operation.operationId);
        return {...this.receipt(this.get(id)),reused:true, retryAction:"reuse_queued", originalOperationId:operation.operationId, originalTurnId:null};
      }
      const neverAttempted=operation.source?.mailboxDispatchAttempted!==true && this.mailbox.hasUnsentReceipt(operation);
      const rejected=delivery && ["rejected","not_sent"].includes(delivery.status) && !delivery.providerTurnId;
      if(message.disposition==="pending" && !operation.executionEvidence?.cancellation && ["failed","cancelled"].includes(operation.status) && (neverAttempted || rejected)) {
        if (neverAttempted) this.mailbox.resumeUnsentReceipt(operation);
        this.store.updateAgentTask(operation.operationId,{status:"queued",lastError:null});
        this.update(id,{status:"queued",error_code:null,error_message:null});
        this.mailbox.wake(operation.sessionId,operation.operationId);
      } else {
        this.update(id,{status:"blocked",error_code:"DISPATCH_RECEIPT_NOT_FOUND",
          error_message:"原指令是否已被接收尚未确认；已保留原消息，等待现有投递恢复核对，不重复发送。"});
      }
      return {...this.receipt(this.get(id)),reused:true, retryAction:this.get(id).status === "queued" ? "requeue_unaccepted" : "inspect_original_result", originalOperationId:operation.operationId, originalTurnId:null};
    }
    if(row.status!=="failed") return {...this.receipt(row),reused:true,retryAction:"reuse_existing",originalOperationId:row.operation_id};
    const request = readDispatchRequest(row);
    // A failed startup is terminal under its original idempotency key. Bind
    // this explicit retry to that attempt before asynchronous work begins.
    // The Task is not a dispatch target until its Session is actually ready.
    const startup = this.failedCreation(row);
    if (startup && startup.deletion_status !== "deleted" && (startup.cleanup_status || startup.state === "failed_manual_cleanup")) {
      return {...this.receipt(row), retryAction:"resume_startup_cleanup", startupOperationId:startup.startup_operation_id};
    }
    if (startup) request.retryStartupOperationId = startup.startup_operation_id;
    else if (request.action === "create" && !row.target_worker_session_id) resumeUnstartedChild(this.store, id);
    request.executionGeneration=(request.executionGeneration??0)+1;
    this.update(id, { status: "accepted", error_code: null, error_message: null, report_message_id: null,
      request_json: JSON.stringify(request) });
    this.runDispatch(id);
    return {...this.receipt(this.get(id)),retryAction:"restart_preparation",originalOperationId:row.operation_id};
  }
  resumeWorkspace(row, payload = {}) {
    if (row.operation_id || row.mailbox_message_id || row.target_worker_session_id || dispatchPaused(this,row)) return;
    const binding = this.store.getWorkerSessionDeliveryBinding(row.parent_worker_session_id);
    const job = payload.job;
    const repo = job?.repositoryId ?? payload.repositoryId ?? payload.worktree?.repositoryId;
    const tree = payload.worktreeId ?? payload.worktree?.worktreeId ?? payload.entity?.worktreeId;
    if (repo && binding?.repository_id!==repo || tree && binding?.worktree_id!==tree) return;
    if (job && job.status && !["paused","completed","canceled"].includes(job.status)) return;
    if (binding) {
      const plan=job?.plan ?? job?.details?.plan;
      if (plan && ![plan.targetWorktreeId,plan.mainWorktreeId,...(plan.writeWorktreeIds??[]),
        ...(plan.reservedWorktreeIds??[]),...(plan.items??[]).map(item=>item.worktreeId)].includes(binding.worktree_id)) return;
      const owners=this.store.listWorktreeIntegrationJobs(binding.repository_id)
        .filter(job=>["queued","running","paused","cancellation_requested","replanning"].includes(job.status));
      if (owners.length) {
        const trees=this.store.listGitWorktrees(binding.repository_id);
        if (owners.some(job=>integrationBlocksWorkspaceCapture(job,binding.worktree_id,trees))) return;
      }
    }
    const request=readDispatchRequest(row);
    request.executionGeneration=(request.executionGeneration??0)+1;
    this.update(row.dispatch_id,{status:"accepted",request_json:JSON.stringify(request),error_code:null,error_message:null});
    this.runDispatch(row.dispatch_id);
  }
  resumeRework(workerSessionId) {
    for (const row of this.store.selectAll(`SELECT * FROM session_coordination_dispatches WHERE target_worker_session_id=?
      AND status='waiting_dispatch' AND error_code='CHILD_RECLAMATION_IN_PROGRESS'`,[workerSessionId])) {
      if (dispatchPaused(this,row)) continue;
      if (row.operation_id) {
        recoverRejectedInstruction(this,row,this.store.getAgentTask(row.operation_id));
        continue;
      }
      const {scope}=this.sourceContext(row);
      this.deliverChildInstruction(scope,row,readDispatchRequest(row));
    }
  }
  onRuntimeEvent(type, payload) {
    if(type==="WorkerSessionChanged" && payload?.entity?.id){
      this.progress.adoptManualWorkerSession(payload.entity.id);
      this.progress.scheduleWorkerSession(payload.entity.id);
      if (["child-delivery-state","deletion-started","deletion-failed","deleted"].includes(payload.action))
        this.resumeRework(payload.entity.id);
      if (payload.action === "child-delivery-state" && payload.delivery?.purpose === "deliver_only"
          && !deliveryInProgress(payload.delivery) && this.store.selectOne(
            `SELECT 1 FROM session_coordination_dispatches WHERE target_worker_session_id=? AND parent_worker_session_id=?
             AND status='completed' AND report_message_id IS NULL AND created_at<=? LIMIT 1`,
            [payload.entity.id, payload.delivery.parentWorkerSessionId, payload.delivery.createdAt])) {
        this.scheduleReports();
      }
      if (["deletion-started","deletion-failed","deleted"].includes(payload.action)) {
        const task = this.store.selectOne(`SELECT creation_state,idempotency_key,created_by_session_id FROM logical_sessions t WHERE t.logical_session_id=? AND ${ordinaryWorker()}`,[payload.entity.id]);
        const dispatchId = task?.creation_state === "failed" && /^coordination:(dispatch:[^:]+)/.exec(task.idempotency_key)?.[1];
        if (dispatchId && this.get(dispatchId)?.source_session_id === task.created_by_session_id) this.progress.scheduleDispatch(dispatchId);
      }
      if (payload.entity.parent_logical_session_id && ["created", "creation-ready", "startup-ready", "session-bound"].includes(payload.action)) {
        this.handleModeChanged(payload.entity.parent_logical_session_id);
      }
      if (["startup-ready", "startup-failed"].includes(payload.action)) {
        for (const row of this.store.selectAll(`SELECT d.dispatch_id FROM session_coordination_dispatches d
          JOIN logical_sessions t ON ${ordinaryWorker()} AND t.parent_logical_session_id=d.parent_worker_session_id AND t.created_by_session_id=d.source_session_id AND (t.idempotency_key='coordination:'||d.dispatch_id OR t.idempotency_key='coordination:'||d.dispatch_id||':'||json_extract(d.request_json,'$.retryStartupOperationId'))
          WHERE t.logical_session_id=? AND d.status='preparing' AND d.target_worker_session_id IS NULL`, [payload.entity.id])) {
          this.runDispatch(row.dispatch_id);
        }
      }
    }
    if (["WorktreeIntegrationJobChanged", "GitWorktreeChanged", "WorkspaceChanged"].includes(type)) {
      for (const row of this.store.selectAll("SELECT * FROM session_coordination_dispatches WHERE status='waiting_workspace'"))
        this.resumeWorkspace(row,payload);
    }
    const receivedWork = payload?.task;
    const currentWork = receivedWork?.operationId ? this.adoptedExecution(this.store.getAgentTask(receivedWork.operationId)) : null;
    // Events are notifications about stored state, not a second state authority.
    // A late started/cancelled event must not roll a newer operation back.
    const work = currentWork ?? receivedWork;
    if (work?.status==="completed" && work.targetTurnId && work.sessionId) {
      const main=this.store.getLogicalSessionByLegacySessionId(work.sessionId);
      const batch=main && this.store.selectOne("SELECT batch_id FROM coordination_progress_batches WHERE source_session_id=? AND source_turn_id=?",[main.logicalSessionId,work.targetTurnId]);
      if (batch) this.progress.schedule(batch.batch_id);
    }
    if (currentWork && receivedWork?.status && currentWork.status !== receivedWork.status && !["blocked", "waiting_input"].includes(currentWork.status)) return;
    if (currentWork?.updatedAt && receivedWork?.updatedAt && receivedWork.updatedAt < currentWork.updatedAt) return;
    if (work?.sessionId && ["AgentWorkStarted", "AgentWorkFailed", "AgentWorkCompleted"].includes(type)) {
      const logical = this.store.getLogicalSessionByLegacySessionId(work.sessionId);
      const shadow = logical && this.shadow?.forShadow(logical.logicalSessionId);
      if (shadow) {
        const turn = work.status === "failed" && work.targetTurnId && logical.activeBinding
          ? this.store.getSessionTurn(work.sessionId, logical.activeBinding.bindingId, work.targetTurnId) : null;
        const cause = turn?.failure_json && JSON.parse(turn.failure_json);
        let lastError = work.status === "failed" ? cause?.code ?? work.lastError ?? "SHADOW_EXECUTION_FAILED" : null;
        if (!lastError && ["COORDINATION_MODEL_TIMEOUT","COORDINATION_TOTAL_TIMEOUT","SHADOW_REQUIREMENT_CHANGED"].includes(shadow.last_error)) {
          lastError = this.unresolvedReviewError?.(shadow.main_session_id) ?? null;
        }
        this.store.db.run("UPDATE coordination_shadow_sessions SET last_error=? WHERE main_session_id=?",
          [lastError,shadow.main_session_id]);
        this.store.scheduleSave();this.shadow.changed(shadow.main_session_id);
      }
    }
    if (work?.operationId && ["AgentWorkFailed", "AgentWorkCompleted"].includes(type)
      && ["failed", "cancelled"].includes(work.status)) {
      for (const pending of this.store.selectAll(`SELECT d.* FROM session_coordination_dispatches d
        JOIN session_mailbox_messages m ON m.message_id=d.mailbox_message_id
        WHERE m.operation_id=? AND d.error_code='SHADOW_REVIEW_PENDING'`, [work.operationId])) {
        this.update(pending.dispatch_id, { status: "blocked",
          error_code: work.source?.dispatchBlock?.code ?? "SHADOW_EXECUTION_FAILED",
          error_message: work.lastError ?? "汇总处理失败，子任务尚未收到指令。" });
      }
    }
    if(work?.operationId && ["AgentWorkDispatchBlocked","AgentWorkDispatchReady"].includes(type)) {
      const row=this.store.selectOne("SELECT * FROM session_coordination_dispatches WHERE operation_id=?",[work.operationId]);
      if(row && !terminal.has(row.status)) {
        const reason=payload.reason ?? work.source?.dispatchBlock;
        this.update(row.dispatch_id,{status:type==="AgentWorkDispatchReady" ? "queued" : reason?.kind==="waiting" ? "waiting_dispatch" : "blocked",
          error_code:type==="AgentWorkDispatchReady" ? null : reason?.code ?? "DISPATCH_BLOCKED",
          error_message:type==="AgentWorkDispatchReady" ? null : reason?.message ?? work.lastError ?? "消息暂时无法派发。"});
        this.scheduleReports();
      }
    }
    if (work?.operationId && ["AgentWorkStarted", "AgentWorkCompleted", "AgentWorkFailed"].includes(type)) {
      const row = this.store.selectOne("SELECT * FROM session_coordination_dispatches WHERE operation_id=?", [work.operationId]);
      if (row) {
        const status = currentWork?.status ?? (type === "AgentWorkStarted" ? "running" : type === "AgentWorkFailed" ? "failed" : work.status === "cancelled" ? "cancelled" : "completed");
        const held = type !== "AgentWorkStarted" && manualChildHold(this.store, row.target_worker_session_id);
        if (currentWork && recoverRejectedInstruction(this,row,currentWork)) return;
        this.update(row.dispatch_id, { status, error_code:held ? MANUAL_CHILD_STOP : type === "AgentWorkStarted" ? null : work.source?.dispatchBlock?.code ?? null,
          error_message: held ? MANUAL_CHILD_STOP_MESSAGE : type === "AgentWorkStarted" ? null : work.lastError ?? null });
      }
    }
    if (["AgentWorkCompleted", "AgentWorkFailed"].includes(type) && work) this.observeChildOperation(work);
    if (["SessionTurnCompleted", "SessionTurnFailed", "SessionRunCompleted", "SessionRunFailed", "SessionRunInterrupted", "TurnCompleted", "AgentTurnCompleted", "AgentTurnFailed", "TaskBlocked", "SessionApprovalRequested"].includes(type)) {
      const id = payload?.sessionId ?? payload?.session?.id;
      const session = id && (this.store.getSession(id) ?? this.store.getSession(this.store.getLogicalSession(id)?.legacySessionId));
      if (session) {
        const latest = this.store.selectOne("SELECT operation_id FROM agent_operations WHERE session_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1", [session.id]);
        const operation = latest && this.adoptedExecution(this.store.getAgentTask(latest.operation_id));
        if (operation) {
          const status = session.status === "blocked" && operation.status === "running" ? "waiting_input" : operation.status;
          const row = this.store.selectOne("SELECT dispatch_id FROM session_coordination_dispatches WHERE operation_id=?", [operation.operationId]);
          if (row && inspectable.has(status)) this.update(row.dispatch_id, { status });
          else this.observeChildOperation({ ...operation, status });
        }
      }
    }
    if (["TaskBlocked", "SessionApprovalRequested", "AgentWorkDispatchBlocked", "AgentWorkCompleted", "AgentWorkFailed", "SessionTurnCompleted", "SessionTurnFailed", "SessionRunCompleted", "SessionRunFailed", "SessionRunInterrupted", "TurnCompleted", "AgentTurnCompleted", "AgentTurnFailed", "MessageDeliveryChanged"].includes(type)) this.scheduleReports();
  }
  scheduleReports() { return this.scheduleReportRefresh(); }
  observeChildOperation(operation) {
    if (!this.shadow || !operation) return;
    const work = this.adoptedExecution(operation);
    const session = this.store.getSession(work.sessionId), child = session?.workerSessionId && this.store.getWorkerSession(session.workerSessionId);
    if (child?.legacy_session_id !== session?.id || !child?.parent_logical_session_id || child.archived || child.deletion_status || !inspectable.has(work.status)) return;
    if (manualChildHold(this.store, child.id) || this.store.selectOne('SELECT 1 FROM child_reclamation_receipts WHERE worker_session_id=?',[child.id])) return;
    if (this.store.selectOne("SELECT 1 FROM session_coordination_dispatches WHERE operation_id=? LIMIT 1", [work.operationId])) return;
    // Ignore an obsolete execution if another operation now owns this child.
    const latest = this.store.selectOne("SELECT operation_id FROM agent_operations WHERE session_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1", [work.sessionId]);
    if (latest?.operation_id !== work.operationId) return;
    const parent = this.store.getWorkerSession(child.parent_logical_session_id);
    const main = parent?.legacy_session_id && this.store.getLogicalSessionByLegacySessionId(parent.legacy_session_id);
    if (!main || parent.project_id !== child.project_id) return;
    const target = this.shadow.mailboxRecipient(main.logicalSessionId);
    if (!target.sessionId) return;
    const key = `child-stop:${work.operationId}:${work.targetTurnId ?? "none"}:${work.status}`;
    if (this.store.selectOne("SELECT 1 FROM session_mailbox_messages WHERE source_type='background' AND source_id=? AND json_extract(authorization_json,'$.idempotencyKey')=? LIMIT 1", [work.operationId,key])) {
      this.shadow.reconcileMailbox(this.mailbox,main.logicalSessionId); return;
    }
    this.mailbox.receiveEvent({ recipientSessionId: target.sessionId, sourceType: "background", sourceId: work.operationId,
      intent: "response_required", priority: 5, idempotencyKey: key,
      body: `${CHILD_TASK_RESULT_NOTICE_PREFIX}宿主检测到子会话停止或需要输入，请检查当前状态和结果；执行结束不代表目标完成。\n${JSON.stringify({ targetWorkerSessionId: child.id, childSessionId: work.sessionId, operationId: work.operationId, turnId: work.targetTurnId, status: work.status, targetOutcome: "not_assessed" })}`,
      authorization: { ownerLogicalSessionId: target.sessionId, sourceId: work.operationId, purpose: "shadow_report",
        observedOperationId: work.operationId, childWorkerSessionId: child.id, mainSessionId: main.logicalSessionId } });
  }
  activateShadow(workerSessionId) { this.handleModeChanged(workerSessionId); }
  handleModeChanged(workerSessionId) {
    if (!this.shadow) return;
    const task = this.store.getWorkerSession(workerSessionId), main = task?.legacy_session_id && this.store.getLogicalSessionByLegacySessionId(task.legacy_session_id);
    if (!main) return;
    if (task.coordination_enabled !== 1 && !this.shadow.needsManagement(main.logicalSessionId)) return;
    this.shadow.retryAfterLifecycleChange(main.logicalSessionId);
    this.shadow.reserve(main.logicalSessionId);
    void this.shadow.requestRecovery(main.logicalSessionId);
    this.shadow.recover(this.mailbox, main.logicalSessionId);
    this.scheduleReports(); this.changed(workerSessionId);
  }
  // This belongs to the dispatch's original conversation, even when a shadow
  // reads its mailbox. The worker commits the timeline, unread cursor and
  // product outbox together. A missing/busy reviewer must not suppress it.
  publishChildFeedback(row, work, reply) {
    if (row.report_message_id || !row.progress_batch_id || !row.target_worker_session_id || row.status === "waiting_input") return;
    const request = readDispatchRequest(row);
    if (!["send", "create"].includes(request.action) || request.conflictJobId) return;
    const phase = reply ? "reported" : row.status;
    const id = `child-result:${row.dispatch_id}:${row.report_generation}:${phase}`;
    if (this.store.hasSessionEvent(id)) return;
    const owner = this.reportOwner(row);
    const route = this.store.getLogicalSession(owner);
    if (!route || route.archived || route.deletedAt) return;
    const scope = this.store.selectOne(`SELECT child.title FROM logical_sessions parent
      JOIN sessions s ON s.id=parent.legacy_session_id
      JOIN logical_sessions child ON child.parent_logical_session_id=parent.logical_session_id AND child.project_id=parent.project_id
      WHERE parent.logical_session_id=? AND s.id=? AND child.logical_session_id=?
        AND ${ordinaryWorker('parent')} AND ${ordinaryWorker('child')} AND parent.archived=0 AND parent.deletion_status IS NULL
        AND child.archived=0 AND child.deletion_status IS NULL AND s.archived=0 AND s.deleted_at IS NULL`,
      [row.parent_worker_session_id, route.legacySessionId, row.target_worker_session_id]);
    if (!scope) return;
    const links = this.progress.checklists?.repository.assignments(row.parent_worker_session_id, [row.dispatch_id],
      {ownerId:owner, activeOnly:false}) ?? [];
    const objective = links.length === 1 && links[0].step.text?.trim();
    const planId = links.length && links.every(link=>link.planId === links[0].planId) ? links[0].planId : null;
    const title = (objective || scope.title || request.creation?.title || "子任务").slice(0,160);
    const fallback = {
      completed: "执行已结束，尚未取得最终报告，结果待核验。",
      failed: "执行失败，结果待核验。",
      blocked: "执行受阻，进展待确认。",
      cancelled: "本次执行已取消。"
    }[phase];
    if (!reply && !fallback) return;
    const excerpt = reply?.excerpt?.trim();
    const body = reply ? (excerpt ? excerpt + (reply.truncated ? "…" : "") : "已收到子任务报告，结果待核验。")
      : [fallback, row.error_message?.slice(0, 300)].filter(Boolean).join(" ");
    const coordinationEvent = {kind:"child_result", phase, sessionId:owner, batchId:row.progress_batch_id,
      ...(planId ? {planId} : {}), ...(reply ? {reportId:id} : {})};
    const resultSource = reply && {dispatchId:row.dispatch_id, childSessionId:work.sessionId,
      turnId:work.targetTurnId, finalMessageId:reply.id};
    const item = {id, turnId:id, type:"agentMessage", presentationRole:"final_answer", status:"completed",
      turnStatus:"completed", title:"子任务回报", text:`${title}\n${body}`, createdAt:new Date().toISOString(),
      rawMetadataJSON:JSON.stringify({coordinationEvent, resultSource})};
    this.progress.publishMilestone(route.legacySessionId, item, id);
  }
  flushReports() {
    const cursor = this.reportCursor;
    const rows = this.store.selectAll(`SELECT d.* FROM session_coordination_dispatches d
      JOIN logical_sessions parent ON parent.logical_session_id=d.parent_worker_session_id AND ${ordinaryWorker('parent')}
      JOIN sessions s ON s.id=parent.legacy_session_id
      LEFT JOIN logical_sessions child ON child.logical_session_id=d.target_worker_session_id AND ${ordinaryWorker('child')}
        AND child.parent_logical_session_id=parent.logical_session_id AND child.project_id=parent.project_id
      WHERE d.status IN ('completed','failed','cancelled','unknown','blocked','waiting_input') AND (d.report_message_id IS NULL OR
        (child.auto_reclaim_on_completion=1 AND child.archived=0 AND child.deletion_status IS NULL AND d.status='completed'
         AND d.rowid=(SELECT MAX(x.rowid) FROM session_coordination_dispatches x WHERE x.target_worker_session_id=child.logical_session_id
          AND json_extract(x.request_json,'$.action') IN ('send','create') AND COALESCE(x.error_code,'')<>'CHILD_RECLAMATION_IN_PROGRESS')))
      AND parent.archived=0 AND parent.deleted_at IS NULL AND parent.deletion_status IS NULL
      AND s.archived=0 AND s.deleted_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM child_reclamation_receipts r WHERE r.worker_session_id=d.target_worker_session_id)
      AND NOT EXISTS (SELECT 1 FROM child_session_delivery_operations o WHERE o.child_worker_session_id=d.target_worker_session_id
        AND o.state='superseded' AND (o.approval_operation_id=d.dispatch_id OR json_extract(o.progress_json,'$.withdrawal.previousDispatchId')=d.dispatch_id))
      ${cursor ? "AND (d.created_at>? OR (d.created_at=? AND d.dispatch_id>?))" : ""}
      ORDER BY d.created_at,d.dispatch_id LIMIT 100`, cursor ? [cursor.created_at, cursor.created_at, cursor.dispatch_id] : []);
    this.reportCursor = rows.length === 100 ? rows.at(-1) : null;
    let capacitySkipped = false, delivered = false;
    const groups = new Map(), plansByOwner=new Map(), recipients=new Map();
    const recipientFor=owner=>{
      if(!recipients.has(owner)) recipients.set(owner,this.shadow?.mailboxRecipient(owner)?.sessionId);
      return recipients.get(owner);
    };
    for (const raw of rows) {
      const row = withReceiptStatus(raw);
      const work = row.operation_id && this.store.getAgentTask(row.operation_id);
      if (row.status === "cancelled" && !work?.targetTurnId) continue;
      if (row.status === "completed" && !work?.targetTurnId) continue;
      const final = row.status === "completed" && this.store.selectOne(
        `SELECT id,presentation_role,substr(text,1,1200) excerpt,length(text)>1200 truncated
         FROM session_items WHERE session_id=? AND turn_id=? AND type='agentMessage'
         AND COALESCE(status,'completed')='completed' AND COALESCE(presentation_role,'') NOT IN ('commentary','reasoning')
         ORDER BY (presentation_role='final_answer') DESC,created_at DESC,id DESC LIMIT 1`,
        [work.sessionId, work.targetTurnId]);
      const hasResult = Boolean(final);
      // A stop notice is inspectable, but it is never a result receipt.
      if (row.status === "completed" && !hasResult && row.report_message_id) continue;
      if (row.status === "blocked" && (row.error_code === "MAILBOX_PAUSED" || work?.source?.dispatchBlock?.kind === "waiting")) continue;
      if (!terminal.has(row.status) && ["SESSION_BUSY", "CHANNEL_BATCH_WAIT", "SESSION_RECOVERING"].includes(row.error_code)) continue;
      if (!["CHILD_SIGNOFF_REQUIRED","CHILD_REVIEW_FAILED","CHILD_REVIEW_NEEDS_ACTION","CHILD_CLOSEOUT_CHOICE_REQUIRED",MANUAL_CHILD_STOP].includes(row.error_code)) {
        this.publishChildFeedback(row, work, final || null);
      }
      if (hasResult && row.target_worker_session_id) {
        const contract=JSON.parse(row.request_json);
        const policy = this.store.selectOne(`SELECT auto_reclaim_on_completion AS enabled,
          EXISTS(SELECT 1 FROM session_coordination_dispatches d WHERE d.parent_worker_session_id=t.parent_logical_session_id
            AND d.status='waiting_dispatch' AND d.error_code='WAITING_CHILD_DELIVERY'
            AND json_extract(d.request_json,'$.afterDeliveryOf')=t.logical_session_id) AS needsDelivery
          FROM logical_sessions t WHERE t.logical_session_id=? AND ${ordinaryWorker()}`, [row.target_worker_session_id]);
        const autoReclaim = policy?.enabled;
        const policyMode = closeoutPolicy(this.store,row).closeoutMode;
        const closeoutMode = ["model_review","user_signoff"].includes(policyMode) ? policyMode
          : autoReclaim ? "host_on_result" : null;
        if(closeoutMode==="host_on_result") {
          const child=this.store.getWorkerSession(row.target_worker_session_id);
          const final=child?.legacy_session_id===work.sessionId && work.status==="completed" && !manualChildHold(this.store,child.id) && this.store.selectOne(
            `SELECT id FROM session_items WHERE session_id=? AND turn_id=? AND type='agentMessage' AND COALESCE(status,'completed')='completed'
             AND presentation_role='final_answer' AND NOT EXISTS (
               SELECT 1 FROM execution_checklist_plans c JOIN execution_checklist_runtime r USING(plan_id)
               JOIN json_each(c.body_json,'$.steps') step WHERE c.worker_session_id=? AND r.state<>'cancelled'
               AND (r.enabled=1 OR json_extract(step.value,'$.status')='blocked')
               AND json_extract(step.value,'$.status')<>'completed') LIMIT 1`,
            [work.sessionId,work.targetTurnId,child.id]);
          if (final && !child.archived && !child.deletion_status) {
            const parentSession=this.store.getLogicalSession(row.source_session_id);
            if(parentSession && !parentSession.archived && this.store.getSession(parentSession.legacySessionId)?.workerSessionId===row.parent_worker_session_id) {
              const receipt=this.store.runInTransaction(()=>{
                const pendingWork=this.store.selectOne(`SELECT 1 FROM session_coordination_dispatches
                  WHERE target_worker_session_id=? AND (rowid>(SELECT rowid FROM session_coordination_dispatches WHERE dispatch_id=?)
                    OR status NOT IN ('completed','failed','cancelled'))
                  AND json_extract(request_json,'$.action') IN ('send','create')
                  AND COALESCE(error_code,'')<>'CHILD_RECLAMATION_IN_PROGRESS' LIMIT 1`,[child.id,row.dispatch_id]);
                return pendingWork ? null : this.childDelivery.admitReclamation({workerSessionId:child.id,parentId:row.parent_worker_session_id,
                  actor:{type:'parent_session',id:row.source_session_id},dispatchId:row.dispatch_id});
              });
              if (receipt) { this.progress.scheduleDispatch(row.dispatch_id); continue; }
            }
          }
        }
        if (row.report_message_id) continue;
        if (!closeoutMode && !contract.conflictJobId && final.presentation_role === "final_answer") {
          if (policy?.needsDelivery) {
            // Feedback is already visible. Leave this report pending until
            // the matching delivery settles or needs attention.
            const delivery = this.store.selectOne(`SELECT state,error_code AS errorCode FROM child_session_delivery_operations
              WHERE parent_worker_session_id=? AND child_worker_session_id=? AND created_at>=?
                AND state IN ('queued','running','waiting') AND json_extract(progress_json,'$.purpose')='deliver_only' LIMIT 1`,
              [row.parent_worker_session_id, row.target_worker_session_id, row.created_at]);
            if (delivery && deliveryInProgress(delivery) &&
                latestWorkDispatch(this.store, row.target_worker_session_id)?.dispatch_id === row.dispatch_id) continue;
          } else {
            const recipient=recipientFor(this.reportOwner(row));
            if (!recipient) continue;
            const result={childSessionId:work.sessionId,turnId:work.targetTurnId,finalMessageId:final.id};
            this.store.runInTransaction(()=>{
              const receipt=this.mailbox.receiveEvent({recipientSessionId:recipient,sourceType:"background",sourceId:row.dispatch_id,
                intent:"acknowledgement",body:JSON.stringify({...result,resultExcerpt:final.excerpt}),idempotencyKey:"child-final:"+final.id,
                authorization:{ownerLogicalSessionId:recipient,sourceId:row.dispatch_id,purpose:"child_result_receipt"}});
              this.recordResultReceipt(row,result,receipt.messageId);
              this.update(row.dispatch_id,{report_message_id:receipt.messageId});
            });
            continue;
          }
        }
        if(closeoutMode==="user_signoff") {
          this.update(row.dispatch_id,{status:"blocked",error_code:"CHILD_SIGNOFF_REQUIRED",error_message:"已收到执行结果，等待用户签收或主动回收。"});
          continue;
        }
      }
      if(["CHILD_SIGNOFF_REQUIRED","CHILD_REVIEW_FAILED","CHILD_REVIEW_NEEDS_ACTION","CHILD_CLOSEOUT_CHOICE_REQUIRED"].includes(row.error_code))continue;
      if (terminal.has(row.status) && !JSON.parse(row.runtime_json).retryReview && this.reconcileReportedResult(row)) continue;
      const ownerId=this.reportOwner(row);
      if (!plansByOwner.has(ownerId)) {
        const ids=rows.filter(d=>d.parent_worker_session_id===row.parent_worker_session_id).map(d=>d.dispatch_id);
        const plans=new Map();
        for (const link of this.progress.checklists?.repository.assignments(row.parent_worker_session_id,ids,{ownerId})??[])
          plans.set(link.step.assignment.dispatchId,link.planId);
        plansByOwner.set(ownerId,plans);
      }
      const key = JSON.stringify([ownerId,plansByOwner.get(ownerId).get(row.dispatch_id)]);
      const group = groups.get(key) ?? [];
      if (group.length < 8) group.push(row); else capacitySkipped = true;
      groups.set(key, group);
    }
    for (const group of groups.values()) {
      const ownerId = this.reportOwner(group[0]);
      const recipientSessionId = recipientFor(ownerId);
      if (!recipientSessionId) continue;
      const first = group[0];
      const results = group.map(row => {
        const work = row.operation_id ? this.store.getAgentTask(row.operation_id) : null;
        const reply = work?.targetTurnId ? this.store.selectOne(`SELECT id,binding_id,substr(text,1,1200) AS text,length(text) AS fullLength
          FROM session_items WHERE session_id=? AND turn_id=? AND type='agentMessage'
          AND COALESCE(presentation_role,'') NOT IN ('commentary','reasoning') ORDER BY created_at DESC,id DESC LIMIT 1`, [work.sessionId, work.targetTurnId]) : null;
        return { ...this.receipt(row), childSessionId: work?.sessionId ?? null, turnId: work?.targetTurnId ?? null,
          outcome: row.status === "completed" ? "execution_ended" : `execution_${row.status}`, targetOutcome: "not_assessed",
          errorCode:row.error_code ?? null,errorMessage:row.error_message ?? work?.lastError ?? null,
          finalMessageId: reply?.id ?? null, bindingId: reply?.binding_id ?? null,
          resultExcerpt: reply?.text ?? null, excerptTruncated: (reply?.fullLength ?? 0) > 1200 };
      });

      const body = `${CHILD_TASK_RESULT_NOTICE_PREFIX}宿主检测到子会话执行停止，不代表目标完成或已验收。读取本批实际状态和最终结果，自行推进交付、返工或必要检查；仅缺少必要信息时提问。子任务无需主动汇报，不要求收件确认或查找汇总会话；实质结果集中展示。\n${JSON.stringify(results)}`;
      this.store.runInTransaction(() => {
        const message = this.mailbox.receiveEvent({ recipientSessionId, sourceType: "background", sourceId: first.dispatch_id,
          body, intent: "response_required", priority: 5, idempotencyKey: `report:${first.dispatch_id}:${first.report_generation}`,
          authorization: { ownerLogicalSessionId: recipientSessionId, sourceId: first.dispatch_id,
            coordinationDispatchId: first.dispatch_id, purpose: "shadow_report", reportGeneration: first.report_generation,
            statusNotice:false } });
        for (const row of group) {
          const result = results.find(result => result.dispatchId === row.dispatch_id);
          this.recordResultReceipt(row, result, message.messageId);
          this.update(row.dispatch_id, { report_message_id: message.messageId,runtime_json:JSON.stringify({...JSON.parse(row.runtime_json),retryReview:false}) });
          if (!result?.finalMessageId) this.progress.correlateReports(row.dispatch_id,null);
        }
      });
      delivered = true;
    }
    if (this.reportCursor || capacitySkipped && delivered) this.scheduleReports();
  }
  recordResultReceipt(row, result, mailboxMessageId, channelMessageId = null) {
    if (!result?.finalMessageId || !result.turnId || !result.childSessionId) return;
    this.store.db.run(`INSERT OR IGNORE INTO coordination_result_receipts
      (recipient_session_id,execution_session_id,turn_id,final_message_id,dispatch_id,mailbox_message_id,channel_message_id,created_at)
      VALUES(?,?,?,?,?,?,?,?)`, [row.source_session_id,result.childSessionId,result.turnId,result.finalMessageId,
      row.dispatch_id,mailboxMessageId,channelMessageId,new Date().toISOString()]);
    // The dispatch references the mailbox receipt. The progress row needs
    // the child's actual final message. update() schedules one refresh.
    this.store.records.coordinationProgress.setReportMessage(result.finalMessageId, row.dispatch_id);
  }
  reconcileReportedResult(row) {
    const operation = this.store.getAgentTask(row.operation_id);
    if (!operation?.targetTurnId) return false;
    const result = this.store.selectOne(`SELECT id,text FROM session_items WHERE session_id=? AND turn_id=?
      AND type='agentMessage' AND COALESCE(presentation_role,'') NOT IN ('commentary','reasoning')
      ORDER BY created_at DESC,id DESC LIMIT 1`,[operation.sessionId,operation.targetTurnId]);
    if (!result) return false;
    const receipt = this.store.selectOne(`SELECT mailbox_message_id FROM coordination_result_receipts
      WHERE recipient_session_id=? AND execution_session_id=? AND turn_id=? AND final_message_id=?`,
      [row.source_session_id,operation.sessionId,operation.targetTurnId,result.id]);
    if (receipt) {
      const message = this.store.selectOne("SELECT * FROM session_mailbox_messages WHERE message_id=?", [receipt.mailbox_message_id]);
      if (message) {
        const authorization=JSON.parse(message.authorization_json);
        if (authorization.coordinationDispatchId===row.dispatch_id && authorization.reportGeneration!==row.report_generation)
          return false;
        this.shadow?.reconcileMailbox(this.mailbox, this.reportOwner(row));
        this.update(row.dispatch_id,{report_message_id:receipt.mailbox_message_id});
        return true;
      }
      // Without the original mailbox evidence we cannot prove it was never
      // processed. Preserve the result identity rather than replaying it.
      console.warn(`[coordination-report] RESULT_MAILBOX_MISSING ${row.dispatch_id}`);
      this.update(row.dispatch_id, { report_message_id: receipt.mailbox_message_id });
      return true;
    }
    // An unstarted Channel item can carry the final result from the same execution.
    // Keep both payloads via the existing result receipt; already consumed messages
    // deduplicate only exact content, never swallow a later substantive result.
    const channel = this.store.selectOne(`SELECT m.message_id,mm.message_id AS mailbox_message_id
      FROM session_collaboration_messages m JOIN session_collaboration_deliveries d ON d.message_id=m.message_id
      JOIN session_mailbox_messages mm ON mm.channel_delivery_id=d.delivery_id
      WHERE m.recipient_session_id=? AND m.sender_provider_session_id=? AND m.sender_turn_id=?
      AND m.sender_operation_id=? AND m.delivery_intent IN ('action_required','response_required','notification')
      AND (m.body=? OR (mm.disposition='pending' AND mm.adopted_turn_id IS NULL
        AND m.message_kind<>'question' AND EXISTS(SELECT 1 FROM agent_operations channel_op
          WHERE (channel_op.operation_id=mm.operation_id OR channel_op.delivery_id=d.delivery_id OR channel_op.channel_delivery_id=d.delivery_id) AND channel_op.status='queued'
          AND channel_op.started_at IS NULL AND channel_op.target_turn_id IS NULL
          AND COALESCE(json_extract(channel_op.source_json,'$.mailboxDispatchAttempted'),0)=0)
        AND NOT EXISTS(SELECT 1 FROM session_collaboration_batch_items bi WHERE bi.delivery_id=d.delivery_id)))
      AND d.status IN ('pending','queued','delivered') AND mm.disposition IN ('pending','adopted')
      ORDER BY m.created_at LIMIT 1`,[row.source_session_id,operation.sessionId,operation.targetTurnId,operation.operationId,result.text]);
    if (!channel) return false;
    this.store.runInTransaction(() => {
      this.recordResultReceipt(row,{childSessionId:operation.sessionId,turnId:operation.targetTurnId,finalMessageId:result.id},channel.mailbox_message_id,channel.message_id);
      this.update(row.dispatch_id,{report_message_id:channel.mailbox_message_id});
      this.progress.correlateReports(row.dispatch_id,result.id);
    });
    return true;
  }
  finishSelfDelivery(operation, reclaimPending) {
    const owner = this.store.getLogicalSession(operation.actor.id);
    if (!owner?.legacySessionId) return;
    const queued = this.store.selectAll(`SELECT o.operation_id, d.delivery_id, json_extract(o.source_json,'$.coordinationDispatchId') AS dispatchId
      FROM agent_operations o JOIN message_deliveries d ON d.message_id=o.operation_id
      WHERE o.session_id=? AND o.status='queued' AND ${queuedChildInstruction}`, [owner.legacySessionId]);
    for (const item of queued) {
      if (!reclaimPending) {
        this.mailbox.wake(owner.legacySessionId,item.operation_id);
        continue;
      }
      // Purge removes the child mailbox. Save only an authenticated, undelivered
      // parent amendment before cancelling its queue entry. Never auto-reassign.
      const row = item.dispatchId && this.get(item.dispatchId);
      const mail = this.store.records.sessionMailbox.byId(item.delivery_id);
      if (!row || row.operation_id!==item.operation_id || row.mailbox_message_id!==item.delivery_id
          || row.parent_worker_session_id!==operation.parentWorkerSessionId || row.target_worker_session_id!==operation.workerSessionId
          || terminal.has(row.status) || mail.source_id!==row.dispatch_id
          || parseJson(mail.authorization_json,{}).purpose!=="child_instruction") continue;
      const request = readDispatchRequest(row);
      if (request.action!=="send") continue;
      this.mailbox.cancelQueued(mail,"child_reclamation");
      this.store.records.sessionMailbox.ignore(new Date().toISOString(),item.delivery_id);
      this.update(row.dispatch_id,{status:"failed",operation_id:null,mailbox_message_id:null,
        request_json:JSON.stringify({...request,text:mail.body}),error_code:"CHILD_INSTRUCTION_NOT_SENT",
        error_message:"子任务已进入回收，追加指令未发送。原指令保留在父任务，请另选目标。"});
    }
  }
  hasDelivery(parentId, childId) {
    // Ignore deliveries predating a later amendment. Purge keeps the completed reclamation receipt.
    return Boolean(this.store.selectOne(`SELECT 1 FROM child_session_delivery_operations op
      WHERE op.parent_worker_session_id=? AND op.child_worker_session_id=? AND op.state='completed'
      AND NOT EXISTS (SELECT 1 FROM session_coordination_dispatches d WHERE d.target_worker_session_id=op.child_worker_session_id
        AND d.created_at>op.created_at AND d.status NOT IN ('failed','cancelled')
        AND json_extract(d.request_json,'$.action') IN ('send','create'))
      UNION ALL SELECT 1 FROM child_reclamation_receipts WHERE parent_worker_session_id=? AND worker_session_id=?
        AND phase='completed' AND completed_at IS NOT NULL AND operation_id IS NOT NULL LIMIT 1`, [parentId, childId, parentId, childId]));
  }
  resumeAfterDelivery(parentId, childId) {
    const waiting = this.store.selectAll(`SELECT dispatch_id,parent_worker_session_id,target_worker_session_id,progress_batch_id FROM session_coordination_dispatches
      WHERE parent_worker_session_id=? AND status='waiting_dispatch' AND error_code='WAITING_CHILD_DELIVERY'
      AND json_extract(request_json,'$.afterDeliveryOf')=?`, [parentId, childId]);
    if (!waiting.length || !this.hasDelivery(parentId, childId)) return;
    for (const row of waiting) {
      if (dispatchPaused(this,row)) continue;
      this.update(row.dispatch_id, {status:"accepted", error_code:null, error_message:null});
      this.runDispatch(row.dispatch_id);
    }
  }
  resumeManagement(mainId) {
    for (const row of this.store.selectAll(`SELECT d.* FROM session_coordination_dispatches d
      WHERE d.source_session_id=? AND d.status='waiting_dispatch' AND d.operation_id IS NULL AND d.mailbox_message_id IS NULL`, [mainId])) {
      if (!["send","request_reclamation"].includes(readDispatchRequest(row).action)
          || [MANUAL_CHILD_STOP,"CHILD_RECLAMATION_IN_PROGRESS"].includes(row.error_code) || dispatchPaused(this,row)) continue;
      this.update(row.dispatch_id, { status: "accepted", error_code: null, error_message: null });
      this.runDispatch(row.dispatch_id);
    }
  }
  recover({stage='creations',after=''}={}) {
    const finish=(rows,key,next)=>({processed:rows.length,nextCursor:rows.length===100?{stage,after:rows.at(-1)[key]}:next?{stage:next,after:''}:null});
    if (stage === 'creations') {
      const { rows, parents } = settleUnstartedChildren(this.store, { after });
      for (const parentId of parents) this.changed(parentId);
      return finish(rows, 'dispatch_id', 'emptyReclamations');
    }
    if (stage === 'emptyReclamations') {
      return finish(retireEmptyReclamations(this,after),'worker_session_id','tasks');
    }
    if(stage==='tasks'){
      const rows=this.shadow?this.store.selectAll(`SELECT DISTINCT t.logical_session_id AS id FROM logical_sessions t
        LEFT JOIN coordination_shadow_sessions sh ON sh.parent_worker_session_id=t.logical_session_id
        WHERE t.logical_session_id>? AND ${ordinaryWorker()} AND t.deleted_at IS NULL AND (t.coordination_enabled=1 OR sh.main_session_id IS NOT NULL
          OR EXISTS(SELECT 1 FROM logical_sessions child WHERE child.parent_logical_session_id=t.logical_session_id AND ${ordinaryWorker('child')} AND child.deleted_at IS NULL AND child.archived=0 AND COALESCE(child.deletion_status,'')='')
          OR EXISTS(SELECT 1 FROM session_coordination_dispatches d WHERE d.parent_worker_session_id=t.logical_session_id AND d.report_message_id IS NULL))
          AND t.archived=0 AND COALESCE(t.deletion_status,'')='' AND t.legacy_session_id IS NOT NULL ORDER BY t.logical_session_id LIMIT 100`,[after]):[];
      for(const row of rows)this.handleModeChanged(row.id);
      return finish(rows,'id','progress');
    }
    if(stage==='progress'){
      const rows=this.store.selectAll(`SELECT b.batch_id FROM coordination_progress_batches b
        JOIN logical_sessions l ON l.logical_session_id=b.source_session_id JOIN sessions s ON s.id=l.legacy_session_id
        WHERE b.batch_id>? AND s.archived=0 AND s.deleted_at IS NULL ORDER BY b.batch_id LIMIT 100`,[after]);
      for(const row of rows)this.progress.schedule(row.batch_id);
      return finish(rows,'batch_id','reclamations');
    }
    if(stage==='reclamations'){
      const rows=this.store.selectAll(`SELECT d.* FROM session_coordination_dispatches d
        JOIN logical_sessions t ON t.logical_session_id=d.target_worker_session_id AND ${ordinaryWorker()} AND t.parent_logical_session_id=d.parent_worker_session_id
        WHERE d.dispatch_id>? AND json_extract(d.request_json,'$.action')='request_reclamation'
          AND d.status<>'cancelled' AND NOT EXISTS (SELECT 1 FROM child_reclamation_receipts r WHERE r.worker_session_id=t.logical_session_id)
        ORDER BY d.dispatch_id LIMIT 100`,[after]);
      for(const row of rows){
        try { this.sourceContext(row); }
        catch(error){this.update(row.dispatch_id,{status:'blocked',error_code:error.code,error_message:error.message});continue;}
        this.store.runInTransaction(() => this.handoffReclamation(row));
      }
      return finish(rows,'dispatch_id','dispatches');
    }
    if(stage==='dispatches'){
      const rows=this.store.selectAll("SELECT * FROM session_coordination_dispatches WHERE dispatch_id>? AND status NOT IN ('completed','failed','cancelled','unknown') ORDER BY dispatch_id LIMIT 100",[after]);
      for(const row of rows){
      if (row.error_code === "WAITING_CHILD_DELIVERY") {
        this.resumeAfterDelivery(row.parent_worker_session_id, readDispatchRequest(row).afterDeliveryOf);
        continue;
      }
      if (row.error_code===MANUAL_CHILD_STOP || dispatchPaused(this,row)) continue;
      if (row.error_code==="CHILD_RECLAMATION_IN_PROGRESS" && !row.operation_id) { this.resumeRework(row.target_worker_session_id); continue; }
      if (row.status==="waiting_workspace") { this.resumeWorkspace(row); continue; }
      if (["accepted", "preparing"].includes(row.status)) { this.runDispatch(row.dispatch_id); continue; }
      if (row.error_code === "SHADOW_REVIEW_PENDING") {
        const message = this.store.selectOne("SELECT operation_id FROM session_mailbox_messages WHERE message_id=?",[row.mailbox_message_id]);
        const management = message?.operation_id && this.store.getAgentTask(message.operation_id);
        if (["failed","cancelled"].includes(management?.status)) this.update(row.dispatch_id,{
          status:"blocked",error_code:management.source?.dispatchBlock?.code ?? "SHADOW_EXECUTION_FAILED",
          error_message:management.lastError ?? "汇总处理失败，子任务尚未收到指令。"});
        continue;
      }
      const work = this.store.getAgentTask(row.operation_id);
      if (recoverRejectedInstruction(this,row,work)) continue;
      if(["waiting_dispatch","blocked"].includes(row.status) && work?.status === "queued") continue;
      const adopted = row.mailbox_message_id && this.store.selectOne("SELECT * FROM session_mailbox_messages WHERE message_id=? AND disposition='adopted'", [row.mailbox_message_id]);
      if (adopted) {
        const status=this.adoptedExecution(work)?.status;
        this.update(row.dispatch_id, !status || status==="blocked"
          ? {status:"blocked",error_code:"DISPATCH_RECEIPT_NOT_FOUND",error_message:"接手该消息的执行缺少有效回执，保留原消息。"}
          : {status,error_code:null,error_message:null});
      }
      else if (!work) this.update(row.dispatch_id, { status: "blocked", error_code: "DISPATCH_RECEIPT_NOT_FOUND",error_message:"缺少原投递记录，未重发指令。" });
      else if (!work.targetTurnId && work.source?.mailboxDispatchAttempted) {
        if (work.status === "queued") this.store.updateAgentTask(work.operationId, { status: "cancelled", lastError: "已尝试投递但缺少接收回执，未重发指令。" });
        this.update(row.dispatch_id, { status: "blocked", error_code: "DISPATCH_RECEIPT_NOT_FOUND",error_message:"已尝试投递但缺少接收回执，未重发指令。" });
      }
      else if (["completed", "failed", "cancelled"].includes(work.status)) this.update(row.dispatch_id, { status: work.status, error_message: work.lastError ?? null });
      }
      return finish(rows,'dispatch_id','children');
    }
    if(stage!=='children')throw Object.assign(new Error('Invalid coordination recovery cursor.'),{code:'COORDINATION_RECOVERY_CURSOR_INVALID'});
    const rows=this.shadow?this.store.selectAll(`SELECT op.operation_id FROM agent_operations op
      JOIN sessions s ON s.id=op.session_id JOIN logical_sessions t ON t.legacy_session_id=s.id AND ${ordinaryWorker()}
      WHERE op.operation_id>? AND t.parent_logical_session_id IS NOT NULL AND t.deleted_at IS NULL AND t.archived=0
        AND COALESCE(t.deletion_status,'')='' AND op.rowid=(SELECT recent.rowid FROM agent_operations recent WHERE recent.session_id=s.id ORDER BY recent.created_at DESC,recent.rowid DESC LIMIT 1)
        AND NOT EXISTS(SELECT 1 FROM session_coordination_dispatches d WHERE d.operation_id=op.operation_id)
      ORDER BY op.operation_id LIMIT 100`,[after]):[];
    for(const row of rows)this.observeChildOperation(this.store.getAgentTask(row.operation_id));
    this.scheduleReports();return finish(rows,'operation_id',null);
  }
}
