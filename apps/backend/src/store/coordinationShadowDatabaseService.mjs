import { ordinaryWorker } from "./coordinationWorkerSession.mjs";
import { isDescendant } from "../domain/sessionAuthorization.mjs";
import { closeoutPolicy, latestWorkDispatch, matchesReviewedResult } from "./storedDispatchRequest.mjs";
import { isMainThread } from "node:worker_threads";
import { childManagementRelation } from "../application/childManagementRoute.mjs";
import { coordinationDelegation } from "../domain/coordinationDelegation.mjs";
import { messageDomainHandlers } from "./messageDomainCommands.mjs";
import { projectWorkspaceDataHandlers } from "./projectWorkspaceDataCommands.mjs";
import { readConflictDecisionWait } from "./projectWorkspaceDataQueries.mjs";
import { randomUUID } from "node:crypto";
import { assertChildAutomationAllowed, manualChildHold } from "../application/manualChildStop.mjs";
import { RESTART_INTERRUPTION } from "../store/startupExecutionRepair.mjs";
import { matchesDeliveryJob, waitingForConflictRepair } from "../domain/childDeliveryJob.mjs";
import { ChildTaskDeliveryRepository } from "./repositories/childTaskDeliveryRepository.mjs";
import { verificationPauseForPlan } from "./verificationBudgetDatabaseService.mjs";

function deliveryBlockKey({operationId, errorCode, conflictNoticeId,repair}) {
  return `delivery-blocked:${operationId}:${errorCode}` + (conflictNoticeId ? ":" + conflictNoticeId : "")
    + (repair ? ":" + JSON.stringify([repair.dispatchId,repair.status,repair.headOid,repair.replacementId]) : "");
}

const fail = (code, message = code) => { throw Object.assign(new Error(message), { code, statusCode: 409 }); };
export const SHADOW_SCOPE = Object.freeze(["read_children", "dispatch_children", "review_results", "deliver_children", "reclaim_children", "publish_reports"]);

// This service owns the delegation, not execution. Provider lifecycle, mailbox
// admission and running turns stay with their existing Session services.
export class CoordinationShadowDatabaseService {
  constructor({ store, createSession, deleteSession = null, recoverSession = null, recoveryDelaysMs = [1000, 5000, 15000], emitEvent = () => {} }) {
    if (isMainThread) throw new Error("Shadow decisions require the database Worker.");
    Object.assign(this, { store, emitEvent });
    this.creating = new Map();
    this.recovering = new Map();
    this.retryTimers = new Map(); this.retryAttempts = new Map();
  }
  forMain(id) { return this.store.selectOne("SELECT * FROM coordination_shadow_sessions WHERE main_session_id=?", [id]); }
  forShadow(id) { return this.store.selectOne("SELECT * FROM coordination_shadow_sessions WHERE shadow_session_id=?", [id]); }
  needsManagement(mainId) {
    if (this.forMain(mainId)) return true;
    const { task } = this.owner(mainId);
    return Boolean(this.store.selectOne(`SELECT 1 FROM logical_sessions t WHERE parent_logical_session_id=? AND ${ordinaryWorker()} AND deleted_at IS NULL AND archived=0
      AND COALESCE(deletion_status,'')='' LIMIT 1`, [task.id])
      || this.store.selectOne("SELECT 1 FROM session_coordination_dispatches WHERE parent_worker_session_id=? AND report_message_id IS NULL LIMIT 1", [task.id]));
  }
  // Summary delegation is independent of how the main Session handles user input.
  inspect(mainId) {
    try { this.owner(mainId); } catch (error) { return { status: "unavailable", mainId, reason: error.code }; }
    const row = this.forMain(mainId);

    if (!row?.shadow_session_id) return { status: "recovering", mainId, row, reason: "SHADOW_SESSION_MISSING" };
    const logical = this.store.getLogicalSession(row.shadow_session_id);
    const session = logical && this.store.getSession(logical.legacySessionId);
    if (!session || session.deletedAt || logical.deletedAt) return { status: "recovering", mainId, row, reason: "SHADOW_SESSION_DELETED" };
    if (session.archived || logical.archived) return { status: "recovering", mainId, row, reason: "SHADOW_SESSION_ARCHIVED" };
    if (logical.activeBinding?.state !== "active") return { status: "recovering", mainId, row, reason: "SHADOW_BINDING_UNAVAILABLE" };
    try { this.assertDelegate(row.shadow_session_id); }
    catch (error) { return { status: "unavailable", mainId, row, reason: error.code }; }
    return { status: "ready", role: "summary-shadow", mainId, sessionId: row.shadow_session_id, row };
  }
  resolveRecipient(mainId) { return this.inspect(mainId); }
  changed(mainId) {
    const row = this.forMain(mainId);
    if (row) this.emitEvent("WorkerSessionChanged", { workerSessionId: row.parent_worker_session_id, action: "coordination-state" });
  }
  requestRecovery(mainId, options = {}) { return this.scheduleRecovery(mainId, options); }

  admit(mainId, turnId, body, source, mailbox) {
    this.reserve(mainId);
    const requestId = `shadow-request:${randomUUID()}`;
    this.store.db.run(`INSERT OR IGNORE INTO coordination_shadow_requests
      (request_id,main_session_id,source_turn_id,body,source_json,created_at) VALUES(?,?,?,?,?,?)`,
      [requestId, mainId, turnId, body, JSON.stringify(source ?? {}), new Date().toISOString()]);
    this.store.scheduleSave();
    const row = this.store.selectOne("SELECT * FROM coordination_shadow_requests WHERE main_session_id=? AND source_turn_id=?", [mainId, turnId]);
    if (!row.mailbox_message_id) {
      this.deliverRequest(row.request_id, mailbox);
    }
    return { requestId: row.request_id, status: "queued" };
  }
  deliverRequest(requestId, mailbox) {
    const row = this.store.selectOne("SELECT * FROM coordination_shadow_requests WHERE request_id=?", [requestId]);
    if (!row) return;
    if (row.mailbox_message_id) { this.reconcileMailbox(mailbox, row.main_session_id); return; }
    const target = this.mailboxRecipient(row.main_session_id);
    if (!target.sessionId) return; // pendingRequests retries this row after recovery.
    this.store.runInTransaction(() => {
      const message = mailbox.receiveEvent({ recipientSessionId: target.sessionId, sourceType: "background", sourceId: requestId,
        intent: "response_required", priority: 50, idempotencyKey: requestId, body: row.body,
        authorization: { ownerLogicalSessionId: target.sessionId, sourceId: requestId,
          purpose: "shadow_request", shadowRequestId: requestId, sourceSessionId: row.main_session_id, sourceTurnId: row.source_turn_id } });
      this.store.db.run("UPDATE coordination_shadow_requests SET mailbox_message_id=? WHERE request_id=?", [message.messageId, requestId]);
    });
    this.store.scheduleSave();
  }
  validateRequest(row, authorization) {
    const request = this.store.selectOne("SELECT * FROM coordination_shadow_requests WHERE request_id=?", [authorization.shadowRequestId]);
    if (!request || request.request_id !== row.source_id) fail("SHADOW_REQUEST_SCOPE_INVALID");
    this.assertRecipient(row, request.main_session_id);
  }
  assertRecipient(row, mainId) {
    const target = this.resolveRecipient(mainId);
    if (target.status !== "ready" || target.sessionId !== row.recipient_session_id) fail("SHADOW_RECIPIENT_CHANGED");
  }
  reconcileMailbox(mailbox, mainId, probe = false, previousShadowId = null) {
    const target = this.resolveRecipient(mainId);
    if (target.status === "unavailable") return probe ? false : undefined;
    // Only the committed replacement may recover the retired executor's mail.
    // Keep the indexed recipient lookup even when the old route is deleted.
    let more;
    do {
      const rows = this.store.selectAll(`SELECT ${probe ? "1" : "mm.*"} FROM logical_sessions l
        CROSS JOIN session_mailbox_messages mm INDEXED BY idx_session_mailbox_pending
          ON mm.recipient_session_id=l.logical_session_id
        CROSS JOIN agent_operations op ON op.operation_id=mm.operation_id
        -- Retiring a worker detaches its projection. The pending operation still
        -- names the exact former recipient, even for a migrated session ID.
        CROSS JOIN sessions s ON s.id=op.session_id AND s.project_id=l.project_id
          AND (s.id=l.legacy_session_id OR (l.legacy_session_id IS NULL AND l.deleted_at IS NOT NULL
            AND s.deleted_at IS NOT NULL AND s.session_kind='worker' AND l.logical_session_id=?))
        WHERE l.logical_session_id IN (?,?,?) AND l.session_kind='worker' AND mm.disposition='pending' AND mm.channel_delivery_id IS NULL
        AND mm.adopted_turn_id IS NULL AND op.target_turn_id IS NULL AND op.started_at IS NULL
        AND COALESCE(json_extract(op.source_json,'$.mailboxDispatchAttempted'),0)=0
        AND (op.status='queued' OR (op.status='cancelled' AND s.deleted_at IS NOT NULL AND json_extract(op.execution_evidence_json,'$.cancellation') IS NULL))
        AND json_extract(mm.authorization_json,'$.purpose') IN
          ('shadow_request','shadow_requirement','shadow_report','parent_report','shadow_decision','shadow_delivery_blocked','checklist_continuation','checklist_decision_answer','verification_continuation')
        AND mm.recipient_session_id<>? ${probe ? "LIMIT 1" : "ORDER BY mm.sequence LIMIT 100"}`,
        [previousShadowId, mainId, target.row?.shadow_session_id ?? null, previousShadowId, target.sessionId ?? ""]);
      if (probe) return rows.length > 0;
      if (!rows.length) return;
      if (target.status !== "ready") { if (target.status === "recovering") void this.requestRecovery(mainId); return; }
      let moved = 0;
      for (const row of rows) {
        const auth = JSON.parse(row.authorization_json);
        if (["shadow_report", "parent_report"].includes(auth.purpose)) auth.purpose = target.role === "parent" ? "parent_report" : "shadow_report";
        if (mailbox.retargetUnstarted(row.message_id, target.sessionId, auth)){moved++;this.continuations?.retargetOperation(row.operation_id,target.sessionId);}
      }
      more = rows.length === 100 && moved > 0;
    } while (more);
  }
  recover(mailbox, mainId = null) {
    if (mainId) this.reconcileMailbox(mailbox, mainId);
    return this.scheduleRequests(mainId);
  }
  pendingRequests(mainId = null, cursor = null) {
    return this.store.selectAll(`SELECT request_id,created_at,main_session_id FROM coordination_shadow_requests
      WHERE mailbox_message_id IS NULL AND (? IS NULL OR main_session_id=?)
      ${cursor ? "AND (created_at>? OR (created_at=? AND request_id>?))" : ""}
      ORDER BY created_at,request_id LIMIT 100`, [mainId,mainId,...(cursor ? [cursor.created_at,cursor.created_at,cursor.request_id] : [])]);
  }
  retryAfterLifecycleChange(mainId) {
    const row = this.forMain(mainId);
    if (row?.state !== "failed") return;
    this.store.db.run("UPDATE coordination_shadow_sessions SET state=?,last_error=NULL WHERE main_session_id=?",
      [row.shadow_session_id ? "ready" : "pending", mainId]);
    this.store.scheduleSave();
  }
  summary(mainId) {
    const row = this.forMain(mainId);
    if (!row) return null;
    const route = row.shadow_session_id && this.store.getLogicalSession(row.shadow_session_id);
    const session = route && this.store.getSession(route.legacySessionId);
    const reports = this.store.selectAll(`SELECT report_id AS id,substr(body,1,1200) AS text,created_at AS createdAt
      FROM coordination_shadow_reports WHERE main_session_id=? ORDER BY created_at DESC,report_id DESC LIMIT 3`, [mainId]);
    const pendingDecisions = this.decisions?this.decisions.pending(mainId).length:this.store.selectOne(`SELECT COUNT(*) AS count FROM coordination_shadow_reports
      WHERE main_session_id=? AND decision_json IS NOT NULL AND json_extract(decision_json,'$.answerMessageId') IS NULL`, [mainId]).count;
    const target = this.inspect(mainId);
    const status = this.creating.has(mainId) || this.recovering.has(mainId) ? "recovering"
      : target.status !== "ready" || row.last_error ? "failed" : ["running", "blocked"].includes(session?.status) ? "running" : "idle";
    return { sessionId: target.status === "ready" && target.role === "summary-shadow" ? row.shadow_session_id : null, status,
      recoveryReason: status === "failed" ? row.last_error ?? target.reason : null, canRecover: status === "failed" && target.status !== "unavailable",
      lastReportAt: reports[0]?.createdAt ?? null, pendingDecisions, reports };
  }
  owner(mainId) {
    const logical = this.store.getLogicalSession(mainId);
    const session = logical && this.store.getSession(logical.legacySessionId);
    const task = session?.workerSessionId && this.store.getWorkerSession(session.workerSessionId);
    if (!session || session.archived || session.deletedAt || logical.archived || logical.deletedAt || logical.activeBinding?.state !== "active"
      || !task || task.id !== mainId || task.project_id !== session.projectId || task.archived || task.deletion_status || task.legacy_session_id !== session.id) fail("SHADOW_OWNER_UNAVAILABLE");
    return { logical, session, task };
  }
  reserve(mainId) {
    const { task } = this.owner(mainId);
    const existing = this.forMain(mainId);
    if (existing) {
      if (existing.parent_worker_session_id !== task.id) fail("SHADOW_OWNER_CHANGED");
      return existing;
    }
    const now = new Date().toISOString();
    this.store.db.run(`INSERT OR IGNORE INTO coordination_shadow_sessions
      (main_session_id,parent_worker_session_id,scope_json,created_at,updated_at) VALUES(?,?,?,?,?)`,
      [mainId, task.id, JSON.stringify(SHADOW_SCOPE), now, now]);
    const row = this.forMain(mainId);
    if (row.parent_worker_session_id !== task.id) fail("SHADOW_OWNER_CHANGED");
    this.store.scheduleSave();
    return row;
  }


  mailboxRecipient(mainId) {
    const target = this.resolveRecipient(mainId);
    if (target.status === "recovering") this.store.afterCommit(() => this.requestRecovery(mainId));
    return target;
  }
  title(mainId) { return `影子会话_${mainId.replace(/[^a-zA-Z0-9_-]/g, "_")}_${randomUUID().slice(0, 8)}`; }
  channelRecipient(envelope) {
    const relation = childManagementRelation(this.store, envelope.message.senderSessionId, envelope.message.recipientSessionId);
    if (!relation) return null;
    const ownerId = relation.mainSessionId;
    if (!ownerId) fail("SHADOW_OWNER_UNAVAILABLE");
    this.reserve(ownerId);
    const target = this.resolveRecipient(ownerId);
    if (target.status === "ready") return target.sessionId;
    if (target.status === "recovering") {
      void this.requestRecovery(ownerId);
      fail("SHADOW_SESSION_PREPARING");
    }
    fail(target.reason ?? "SHADOW_SESSION_PREPARING");
  }

  automationOwner(task) {
    if (task?.policySpec?.childManagementMainSessionId) return task.policySpec.childManagementMainSessionId;
    return task?.logicalSessionId ? this.forShadow(task.logicalSessionId)?.main_session_id ?? null : null;
  }
  captureAutomationOwner(sessionId, actor) {
    if (actor?.type !== "session" || actor.id !== sessionId) return null;
    const shadow = this.forShadow(sessionId);
    if (shadow) return { childManagementMainSessionId: shadow.main_session_id };
    const logical = this.store.getLogicalSession(sessionId);
    const operation = logical && this.store.getRunningAgentTaskForSession(logical.legacySessionId);
    const source = operation?.source;
    const dispatch = source?.coordinationDispatchId && this.store.selectOne("SELECT source_session_id FROM session_coordination_dispatches WHERE dispatch_id=?", [source.coordinationDispatchId]);
    if (dispatch?.source_session_id === sessionId && ["parent_report", "shadow_report"].includes(source.coordinationPurpose)) return { childManagementMainSessionId: sessionId };
    if (source?.type === "scheduled_session_task") {
      const previous = this.store.getScheduledSessionTask(source.automationId);
      const owner = this.automationOwner(previous);
      if (owner) return { childManagementMainSessionId: owner };
    }
    return null;
  }

  assertDelegate(shadowId, capability = null) {
    const row = this.forShadow(shadowId);
    if (!row || row.state !== "ready") fail("SHADOW_DELEGATION_UNAVAILABLE");
    const delegation = coordinationDelegation(this.store, shadowId, { summaryCapability: capability });
    if (delegation?.kind !== "summary-shadow" || delegation.mainSessionId !== row.main_session_id) {
      this.owner(row.main_session_id);
      fail("SHADOW_DELEGATION_INVALID");
    }
    return row;
  }
  revise(mainId) {
    this.reserve(mainId);
    this.store.db.run("UPDATE coordination_shadow_sessions SET requirement_revision=requirement_revision+1,updated_at=? WHERE main_session_id=?",
      [new Date().toISOString(), mainId]);
    this.store.scheduleSave();
    return this.forMain(mainId).requirement_revision;
  }
  deliveryEvidence(workerSessionId) {
    const latest = this.store.selectOne(`SELECT json_extract(request_json,'$.action') AS action
      FROM session_coordination_dispatches WHERE target_worker_session_id=? ORDER BY created_at DESC,dispatch_id DESC LIMIT 1`,[workerSessionId]);
    // A rejected pre-Provider handoff produced no new child output. During an
    // explicit review, anchor evidence to the latest instruction that could run.
    const dispatch=this.store.selectOne(`SELECT d.operation_id FROM session_coordination_dispatches d
      WHERE d.target_worker_session_id=? AND COALESCE(json_extract(d.request_json,'$.action'),'')<>'request_reclamation'
        AND NOT (?=1 AND EXISTS (SELECT 1 FROM agent_operations op
          WHERE op.operation_id=d.operation_id AND op.status='failed' AND op.target_turn_id IS NULL
            AND json_extract(op.source_json,'$.dispatchBlock.code')='MESSAGE_DELIVERY_NOT_FOUND'
            AND NOT EXISTS (SELECT 1 FROM message_deliveries md
              WHERE md.delivery_id=json_extract(op.source_json,'$.deliveryId'))))
      ORDER BY d.created_at DESC,d.dispatch_id DESC LIMIT 1`,[workerSessionId,latest?.action==="request_reclamation"?1:0]);
    const work=dispatch?.operation_id && this.store.getAgentTask(dispatch.operation_id);
    if(!dispatch) {
      const final=this.store.selectOne(`SELECT i.id FROM session_items i JOIN logical_sessions t ON t.legacy_session_id=i.session_id
        WHERE t.logical_session_id=? AND ${ordinaryWorker()} AND i.type='agentMessage' AND COALESCE(i.presentation_role,'') NOT IN ('commentary','reasoning')
        ORDER BY i.created_at DESC,i.id DESC LIMIT 1`,[workerSessionId]);
      if(final)return [final.id];
    }
    if(!work?.targetTurnId)fail("SHADOW_REVIEW_EVIDENCE_UNAVAILABLE");
    const rows=this.store.selectAll(`SELECT i.id FROM session_items i JOIN logical_sessions t ON t.legacy_session_id=i.session_id
      WHERE t.logical_session_id=? AND ${ordinaryWorker()} AND i.session_id=? AND i.turn_id=? AND i.type='agentMessage'
      AND COALESCE(i.presentation_role,'') NOT IN ('commentary','reasoning') ORDER BY i.created_at DESC,i.id DESC LIMIT 1`,[workerSessionId,work.sessionId,work.targetTurnId]);
    if(!rows.length)fail("SHADOW_REVIEW_EVIDENCE_UNAVAILABLE");
    return rows.map(row=>row.id);
  }
  allowsModelReview(workerSessionId) {
    const policy=closeoutPolicy(this.store,latestWorkDispatch(this.store,workerSessionId));
    return policy?.closeoutMode==="model_review" && Boolean(policy.reviewCriteria);
  }
  // Only host results can be reviewed. Never substitute another Turn's final
  // message, including a subsequent send to the same TaskSession.
  reviewTarget(dispatchId, parentId, messageId = null, recovering = false) {
    const row=this.store.selectOne(`SELECT d.*,o.session_id,o.target_turn_id,i.id AS final_id
      FROM session_coordination_dispatches d JOIN agent_operations o ON o.operation_id=d.operation_id
      JOIN logical_sessions t ON t.logical_session_id=d.target_worker_session_id AND ${ordinaryWorker()} AND t.parent_logical_session_id=d.parent_worker_session_id AND t.legacy_session_id=o.session_id
      JOIN session_items i ON i.session_id=o.session_id AND i.id=(SELECT recent.id FROM session_items recent
        WHERE recent.session_id=o.session_id AND recent.turn_id=o.target_turn_id AND recent.type='agentMessage'
        AND COALESCE(recent.presentation_role,'') NOT IN ('commentary','reasoning')
        ORDER BY recent.created_at DESC,recent.id DESC LIMIT 1)
      WHERE d.dispatch_id=? AND d.parent_worker_session_id=? AND (d.status='completed'
        OR (?=1 AND d.status='blocked' AND d.error_code='CHILD_REVIEW_FAILED'))
        AND o.status='completed' AND COALESCE(i.status,'completed')='completed'
        AND t.archived=0 AND t.deletion_status IS NULL
        AND (? IS NULL OR (d.report_message_id=? AND EXISTS (
          SELECT 1 FROM coordination_result_receipts r WHERE r.dispatch_id=d.dispatch_id
          AND r.mailbox_message_id=d.report_message_id AND r.execution_session_id=o.session_id
          AND r.turn_id=o.target_turn_id AND r.final_message_id=i.id)))
      ORDER BY i.created_at DESC,i.id DESC LIMIT 1`,[dispatchId,parentId,Number(recovering),messageId,messageId]);
    if (!row || latestWorkDispatch(this.store,row.target_worker_session_id)?.dispatch_id!==dispatchId
        || manualChildHold(this.store,row.target_worker_session_id)) return null;
    const policy=closeoutPolicy(this.store,row);
    if(policy.closeoutMode!=="model_review" || !policy.reviewCriteria)return null;
    return {workerSessionId:row.target_worker_session_id,dispatchId,operationId:row.operation_id,turnId:row.target_turn_id,
      finalMessageId:row.final_id,reportGeneration:row.report_generation,reviewCriteria:policy.reviewCriteria,messageId};
  }
  currentReview(target,parentId) {
    if(!target)return false;
    const current=this.reviewTarget(target.dispatchId,parentId,target.messageId);
    return Boolean(current && Object.keys(current).every(key=>current[key]===target[key]));
  }
  recordDelivery({ shadowId, workerSessionId, reportId, evidence, target }) {
    const delegation = this.assertDelegate(shadowId, "deliver_children"), child = this.store.getWorkerSession(workerSessionId);
    if (!isDescendant(this.store,this.store.getWorkerSession(delegation.parent_worker_session_id),child)) fail("SHADOW_CHILD_OUTSIDE_SCOPE");

    const report = this.store.selectOne("SELECT * FROM coordination_shadow_reports WHERE report_id=? AND shadow_session_id=?", [reportId, shadowId]);
    if (!report || report.requirement_revision !== delegation.requirement_revision)
      fail("SHADOW_REQUIREMENT_CHANGED", "交付依据来自较早的需求或其他影子会话，需要按当前需求重新核对。");
    if (!Array.isArray(evidence) || !evidence.length || evidence.length > 20) fail("SHADOW_REVIEW_EVIDENCE_REQUIRED");
    for (const id of evidence) {
      const found = this.store.selectOne(`SELECT i.id FROM session_items i JOIN logical_sessions t ON t.legacy_session_id=i.session_id
        WHERE i.id=? AND t.logical_session_id=? AND ${ordinaryWorker()} AND i.type='agentMessage' AND COALESCE(i.presentation_role,'') NOT IN ('commentary','reasoning')`, [id, workerSessionId]);
      if (!found) fail("SHADOW_REVIEW_EVIDENCE_INVALID");
    }
    if(!this.allowsModelReview(workerSessionId))fail("CHILD_MODEL_REVIEW_NOT_REQUESTED","未登记模型评审标准。请按宿主交付流程处理。");
    if (this.store.selectOne(`SELECT 1 FROM child_session_delivery_operations WHERE child_worker_session_id=?
      AND approval_operation_id=? AND state='superseded' AND json_extract(progress_json,'$.withdrawal') IS NOT NULL`,
      [workerSessionId,reportId+":"+workerSessionId])) fail("SHADOW_REVIEW_CHANGED","已撤销这次交付，请核对返工后的结果。");
    const latestDispatchId=latestWorkDispatch(this.store,workerSessionId)?.dispatch_id;
    const reviewed=target??this.reviewTarget(latestDispatchId,delegation.parent_worker_session_id);
    if(!reviewed || reviewed.workerSessionId!==workerSessionId || !evidence.includes(reviewed.finalMessageId)
      || (target && !this.currentReview(target,delegation.parent_worker_session_id))) {
      fail("SHADOW_REVIEW_CHANGED","该子任务的派发或结果已更新，请只核对新的执行结果。");
    }
    const now = new Date().toISOString();
    this.store.db.run(`INSERT INTO coordination_shadow_reclamation
      (worker_session_id,main_session_id,shadow_session_id,report_id,phase,recovery_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(worker_session_id) DO UPDATE SET report_id=excluded.report_id,recovery_json=excluded.recovery_json,updated_at=excluded.updated_at
      WHERE coordination_shadow_reclamation.phase='delivery' AND NOT EXISTS
        (SELECT 1 FROM child_session_delivery_operations d WHERE d.child_worker_session_id=excluded.worker_session_id AND d.state IN ('queued','running','waiting'))`,
      [workerSessionId, delegation.main_session_id, shadowId, reportId, "delivery", JSON.stringify({ evidence, latestDispatchId }), now, now]);
    this.store.scheduleSave();
    if (!this.deliverChild) fail("SHADOW_DELIVERY_UNAVAILABLE");
  }
  deliver(input) {
    this.recordDelivery(input);
    return this.deliverChild(input.workerSessionId);
  }
  admitReadyChildren({ shadowId, reportId, updates }) {
    // First commit admission for the entire reviewed set. Git preparation and
    // cleanup run outside this model turn and resume from these existing records.
    const admitted = [];
    let firstError;
    for (const update of updates) {
      try {
        const target=update.reviewTarget;
        if (!target || target.workerSessionId!==update.workerSessionId) continue;
        this.recordDelivery({ shadowId, workerSessionId: update.workerSessionId, reportId, target, evidence:[target.finalMessageId] });
        admitted.push(update.workerSessionId);
      } catch (error) {
        console.warn(`[shadow-delivery-admission] ${update.workerSessionId} ${error.code ?? error.message}`);
        firstError ??= error;
      }
    }
    for (const workerSessionId of admitted) this.deliverChild(workerSessionId);
    if (firstError) throw firstError;
    return admitted;
  }
  answer(mainId, reportId, body, sourceTurnId, mailbox) {
    this.owner(mainId);
    const report = this.store.selectOne("SELECT * FROM coordination_shadow_reports WHERE report_id=? AND main_session_id=?", [reportId, mainId]);
    const question = report?.decision_json && JSON.parse(report.decision_json);
    if (!question?.question) fail("SHADOW_DECISION_NOT_FOUND");
    const target = this.mailboxRecipient(mainId);
    if (question.answerMessageId) return { messageId: question.answerMessageId, reused: true };
    if (!target.sessionId) fail("SHADOW_SESSION_PREPARING","汇总影子会话暂不可用，答复尚未提交。");
    let message;
    this.store.runInTransaction(() => {
      message = mailbox.receiveEvent({ recipientSessionId: target.sessionId, sourceType: "background", sourceId: reportId,
        intent: "response_required", priority: 50, idempotencyKey: `shadow-decision:${reportId}`,
        body: `主会话收到用户对待决策事项的答复。按当前需求继续处理，不向主会话确认收件。\n问题：${question.question}\n答复：${body}`,
        authorization: { ownerLogicalSessionId: target.sessionId, sourceId: reportId,
          purpose: "shadow_decision", mainSessionId: mainId, sourceTurnId, shadowReportId: reportId } });
      this.store.db.run("UPDATE coordination_shadow_reports SET decision_json=? WHERE report_id=?",
        [JSON.stringify({ ...question, answerMessageId: message.messageId, answerSourceTurnId: sourceTurnId }), reportId]);
    });
    return message;
  }
  validateDecision(row, authorization) {
    const report = this.store.selectOne("SELECT * FROM coordination_shadow_reports WHERE report_id=?", [authorization.shadowReportId]);
    if (!report || row.source_id !== report.report_id) fail("SHADOW_DECISION_SCOPE_INVALID");
    this.assertRecipient(row, report.main_session_id);
  }
  deliveryBlocked(operation, mailbox) {
    const review = this.store.selectOne("SELECT * FROM coordination_shadow_reclamation WHERE worker_session_id=?", [operation.workerSessionId]);
    if (!review || review.shadow_session_id !== operation.actor.id) fail("SHADOW_DELIVERY_EVENT_INVALID");
    const target = this.mailboxRecipient(review.main_session_id);
    if (!target.sessionId) fail("SHADOW_SESSION_PREPARING","汇总影子会话暂不可用，保留交付阻塞。");
    const authorization = { ownerLogicalSessionId: target.sessionId, sourceId: operation.operationId,
      purpose: "shadow_delivery_blocked", shadowDeliveryId: operation.operationId };
    const row = { recipient_session_id: target.sessionId, source_id: operation.operationId };
    const context = this.#currentDeliveryBlock(row, authorization, operation, review);
    if (!context) return null;
    const idempotencyKey = deliveryBlockKey(context);
    authorization.idempotencyKey = idempotencyKey;
    if (context.conflictNoticeId) authorization.conflictNoticeId=context.conflictNoticeId;
    const existing = this.store.selectOne(`SELECT * FROM session_mailbox_messages WHERE source_type='background'
      AND source_id=? AND recipient_session_id=? AND json_extract(authorization_json,'$.idempotencyKey')=?`,
      [operation.operationId, target.sessionId, idempotencyKey]);
    if (!existing && context.repair?.status==="waiting") return null;
    if (existing) {
      // The notice is immutable. A later host may phrase it differently; the
      // planner reads the current job diagnostic separately when it runs.
      this.restoreUnstartedDeliveryNotice(existing, mailbox);
      return mailbox.get(target.sessionId, existing.message_id);
    }
    return mailbox.receiveEvent({ recipientSessionId: target.sessionId, sourceType: "background", sourceId: operation.operationId,
      intent: "response_required", priority: 5, idempotencyKey,
      body: context.conflictNoticeId
        ? `子会话交付遇到技术阻塞。核对依赖并通过原冲突处理会话继续修复和必要验证，保留原作业与已解决的冲突。不得改写目标工作树、重复派发、绕过暂停或代答用户决策。以下是诊断数据。\n${JSON.stringify(context)}`
        : `子任务交付需要处理。请核对目标工作树并直接解决冲突，或派发给相关子任务修复，不重复发送原派发。\n${JSON.stringify({ workerSessionId: operation.workerSessionId, operationId: operation.operationId, phase: operation.phase, errorCode: operation.errorCode,
        errorMessage: operation.errorMessage, gitJobId: operation.progress?.gitJobId })}`,
      authorization });
  }
  restoreUnstartedDeliveryNotice(row, mailbox) {
    const work = this.store.getAgentTask(row.operation_id);
    const source = work?.source;
    const logical = this.store.getLogicalSession(row.recipient_session_id);
    if (row.disposition !== "pending" || row.adopted_turn_id || row.intent !== "response_required"
      || work?.sessionId !== logical?.legacySessionId || work?.status !== "failed" || work.startedAt || work.targetTurnId
      || source?.type !== "mailbox_event" || source.coordinationPurpose !== "shadow_delivery_blocked"
      || source.sourceId !== row.source_id || source.mailboxMessageId !== row.message_id
      || source.mailboxDispatchAttempted || source.coordinationContinuation || source.deleted || source.withdrawnMessage
      || work.executionEvidence?.cancellation
      || work.executionEvidence?.restartRecovery && work.executionEvidence.restartRecovery.state !== "not_sent"
      || !work.lastError?.endsWith(RESTART_INTERRUPTION)
      || !mailbox.resumeUnsentReceipt(work)) return;
    const { dispatchBlock, ...restoredSource } = source;
    this.store.updateAgentTask(work.operationId, { status: "queued", source: restoredSource, completedAt: null, lastError: null });
    mailbox.notify(logical);
    mailbox.wakeAfterCommit(work.sessionId, work.operationId);
  }
  deliveryBlockContext(row, authorization) {
    const operation = new ChildTaskDeliveryRepository(this.store).getOperation(authorization.shadowDeliveryId);
    const review = operation && this.store.selectOne("SELECT * FROM coordination_shadow_reclamation WHERE worker_session_id=?", [operation.workerSessionId]);
    const context = this.#currentDeliveryBlock(row, authorization, operation, review);
    return context && authorization.idempotencyKey === deliveryBlockKey(context) ? context : null;
  }
  #currentDeliveryBlock(row, authorization, operation, review) {
    const actor = operation?.actor;
    if (!review || authorization.purpose !== "shadow_delivery_blocked" || row.source_id !== operation.operationId
      || authorization.sourceId !== row.source_id || authorization.ownerLogicalSessionId !== row.recipient_session_id
      || actor?.type !== "shadow_session" || actor.id !== review.shadow_session_id || actor.id !== row.recipient_session_id) fail("SHADOW_DELIVERY_EVENT_INVALID");
    this.assertRecipient(row, review.main_session_id);
    const repair = waitingForConflictRepair(operation);
    const {workerSessionId, operationId, phase, errorCode, errorMessage} = operation;
    if ((!repair && operation.state !== "blocked") || review.phase !== "delivery"
      || (operation.approvalOperationId !== `${review.report_id}:${workerSessionId}` && errorCode !== "SHADOW_REVIEW_CHANGED")
      || manualChildHold(this.store, workerSessionId)) return null;
    const diagnostic = {workerSessionId, operationId, phase, errorCode, errorMessage};
    const git = operation.snapshot.git;
    const jobId = operation.progress.gitJobId;
    if (repair) {
      const job = jobId && this.store.getWorktreeIntegrationJob(jobId);
      const resolution = job?.details?.conflictResolution, notice = resolution?.decisionNotice;
      if (job?.status !== "paused" || job.phase !== "conflict_resolution_blocked" || resolution?.status !== "running"
        || !notice?.id || notice.jobId !== jobId || !notice.sessionId || notice.sessionId !== resolution.sessionId
        || job.details.currentWorktreeId !== git?.worktreeId
        || !matchesDeliveryJob({...job, plan:job.details.plan}, git) || resolution.worktreeId !== git.worktreeId) return null;
      const resolver = resolution.workerSessionId && this.store.getWorkerSession(resolution.workerSessionId);
      if (!resolver || resolver.processing_job_id !== jobId || resolver.processing_source !== "child_reclamation"
        || resolver.legacy_session_id !== resolution.sessionId || resolver.project_id !== operation.projectId
        || resolver.archived || resolver.deletion_status || operation.parentWorkerSessionId !== review.main_session_id
        || !coordinationDelegation(this.store, actor.id, {summaryCapability:"deliver_children"})
        || !matchesReviewedResult(this.store, review)) return null;
      const parentId=review.main_session_id;
      const {latestDispatchId}=JSON.parse(review.recovery_json);
      const links=this.checklists.repository.assignments(parentId,[latestDispatchId],{ownerId:parentId});
      const related=new Set(links.map(link=>link.planId));
      const dispatch=this.store.selectOne("SELECT operation_id FROM session_coordination_dispatches WHERE dispatch_id=?",[latestDispatchId]);
      for (const [id,instruction] of [[workerSessionId,dispatch.operation_id],[resolver.id,resolution.instructionId]]) {
        if (instruction) related.add(this.checklists.repository.planIdForInstruction(id,instruction));
      }
      for (const planId of related) {
        if (!planId) continue;
        const runtime=this.checklists.repository.runtime(planId);
        if (runtime?.pauseReason || runtime?.state==="cancelled") return null;
      }
      for (const id of [parentId,workerSessionId,resolver.id]) {
        if (manualChildHold(this.store,id) || verificationPauseForPlan(this.store,{workerSessionId:id,logicalSessionId:id},{})) return null;
      }
      const link=operation.progress.conflictRepair;
      const dependency=link?.noticeId===notice.id ? this.repairEvidence(operation,link.dispatchId) : null;
      return {...diagnostic, gitJobId:jobId, conflictNoticeId:notice.id, conflictSessionId:resolver.id,
        ...(dependency && {repair:dependency}), conflictStepId:notice.stepId, errorMessage:notice.body};
    }
    if (!git || !jobId || phase !== "code" || !["CHILD_DELIVERY_GIT_PAUSED","UNTRACKED_MERGE_DECISION_REQUIRED"].includes(errorCode)) return diagnostic;
    const job = this.store.getWorktreeIntegrationJob(jobId), plan = job?.details?.plan;
    if (job?.repositoryId !== git.repositoryId || plan?.targetWorktreeId !== git.parentWorktreeId
      || plan?.sourceWorktreeIds?.length !== 1 || plan.sourceWorktreeIds[0] !== git.worktreeId) return diagnostic;
    const item = plan.items.find(item => item.worktreeId === git.worktreeId);
    if (!item || (item.commitHead ?? item.sourceHeadBefore) !== git.headOid) return diagnostic;
    if (["queued","running","completed","replanning","cancellation_requested"].includes(job.status)
      || job.phase === "awaiting_repository_commit" || (job.phase === "awaiting_session_idle"
        && job.details.waitingForSession?.code === "TASK_HIERARCHY_BUSY")) return null;
    const reviewFiles = job.details.failureDiagnostic?.collisionReview;
    if (errorCode === "UNTRACKED_MERGE_DECISION_REQUIRED" && reviewFiles) {
      return { ...diagnostic, gitJobId:job.id, gitStatus:job.status, gitPhase:job.phase,
        collisionReview:{...reviewFiles,parentEntries:undefined}, conflictFiles:reviewFiles.differentFiles,
        recoveryAction:"把差异清单交给能读取目标工作树的会话，逐文件比较父版本与固定来源。明确可合并的改动由会话处理，涉及取舍时把具体差异和选择交给用户。保留原始版本，处理后重试同一个 Git 作业。" };
    }
    return { ...diagnostic, gitJobId: job.id, gitStatus: job.status, gitPhase: job.phase,
      conflictFiles: item.conflictFiles ?? [], recoveryAction: job.phase === "conflict" && item.mergeStatus === "conflict"
        ? "在工作树管理中打开此集成作业，选择「在会话中解决冲突」，或手动解决后重试原作业。" : null };
  }
  repairEvidence(operation,dispatchId) {
    const row=this.store.selectOne(`SELECT * FROM session_coordination_dispatches WHERE dispatch_id=?
      AND parent_worker_session_id=? AND json_extract(request_json,'$.action') IN ('create','send')`,
      [dispatchId,operation.parentWorkerSessionId]);
    if (!row || row.target_worker_session_id===operation.workerSessionId) return {dispatchId,status:"unavailable"};
    const workerSessionId=row.target_worker_session_id;
    const result={dispatchId,workerSessionId};
    if (["cancelled","failed","blocked","waiting_input"].includes(row.status))
      return {...result,status:row.status,reason:row.error_message};
    const latest=workerSessionId && latestWorkDispatch(this.store,workerSessionId);
    if (latest && latest.dispatch_id!==dispatchId) return {...result,status:"superseded",replacementId:latest.dispatch_id};
    if (row.status!=="completed") return {...result,status:"waiting"};
    const review=this.store.selectOne("SELECT * FROM coordination_shadow_reclamation WHERE worker_session_id=? AND shadow_session_id=?",
      [workerSessionId,operation.actor.id]);
    const delivery=review && matchesReviewedResult(this.store,review) && this.store.selectOne(`SELECT snapshot_json,state
      FROM child_session_delivery_operations WHERE child_worker_session_id=? AND parent_worker_session_id=? AND approval_operation_id=?
      ORDER BY rowid DESC LIMIT 1`,[workerSessionId,operation.parentWorkerSessionId,review.report_id+":"+workerSessionId]);
    if (delivery?.state==="superseded") return {...result,status:"superseded"};
    if (!review && this.store.selectOne(`SELECT 1 FROM child_session_delivery_operations
        WHERE child_worker_session_id=? AND parent_worker_session_id=? AND state='superseded'
          AND json_extract(progress_json,'$.withdrawal.previousDispatchId')=?`,
        [workerSessionId,operation.parentWorkerSessionId,dispatchId])) return {...result,status:"cancelled"};
    const git=delivery && JSON.parse(delivery.snapshot_json).git;
    if (git?.headOid && git.repositoryId===operation.snapshot.git.repositoryId &&
        git.parentWorktreeId===operation.snapshot.git.parentWorktreeId && !manualChildHold(this.store,workerSessionId))
      return {...result,status:"ready",headOid:git.headOid};
    return {...result,status:"completed"};
  }

  linkRepair(block,dispatchId,delivery) {
    const operation=delivery.getOperation(block.operationId);
    const repair=this.repairEvidence(operation,dispatchId);
    if (repair.status==="unavailable" || block.repair?.dispatchId===dispatchId && repair.status!=="waiting")
      fail("CONFLICT_REPAIR_INVALID","修复派发已结束或不属于当前父会话，请核对原结果。");
    const next=delivery.repository.advanceOperation(operation,{progress:{...operation.progress,
      conflictRepair:{noticeId:block.conflictNoticeId,dispatchId}}});
    if (repair.status!=="waiting") delivery.onShadowBlocked(next,repair);
    return repair;
  }

  resumeConflict(block,plan) {
    const job=this.store.getWorktreeIntegrationJob(block.gitJobId);
    const {decisionNotice,...resolution}=job.details.conflictResolution;
    const sessionId=resolution.sessionId;
    const route=this.store.getLogicalSession(resolution.workerSessionId);
    const session=this.store.getSession(sessionId);
    if (resolution.instructionId) {
      const wait=readConflictDecisionWait(this.store,resolution.workerSessionId,sessionId,resolution.instructionId);
      if (wait?.kind!=="blocked" || wait.stepId!==decisionNotice.stepId || wait.question!==decisionNotice.body)
        fail("SHADOW_DELIVERY_EVENT_RETIRED","该冲突处理步骤的阻塞条件已变化。");
    }
    if (decisionNotice.id!==block.conflictNoticeId || route?.legacySessionId!==sessionId ||
        route.activeBinding?.state!=="active" || !session?.agentId || route.transitionState ||
        this.store.hasUnsettledSessionTurn(sessionId) || this.store.selectOne(`SELECT 1 FROM agent_operations
          WHERE session_id=? AND status IN ('running','queued')`,[sessionId]) ||
        this.store.selectOne("SELECT 1 FROM session_items WHERE session_id=? AND type='userInput' AND status IN ('pending','dispatching')",[sessionId]))
      fail("CONFLICT_RESOLVER_BUSY","原冲突处理会话已有执行或待答问题，已保留现场。");
    const operation=new ChildTaskDeliveryRepository(this.store).getOperation(block.operationId);
    const repair=plan.repairDispatchId && this.repairEvidence(operation,plan.repairDispatchId);
    if (block.repair && block.repair.dispatchId!==plan.repairDispatchId && ["ready","waiting"].includes(block.repair.status))
      fail("CONFLICT_REPAIR_INVALID","请继续已关联的修复派发。");
    if (repair && repair.status!=="ready") fail("CONFLICT_REPAIR_NOT_READY","修复尚无匹配当前交付的固定版本。");
    const messageId=`integration-repair:${job.id}:${decisionNotice.id}`, deliveryId="delivery:"+messageId;
    const text=[`在原工作树继续合入作业 ${job.id}，保留已解决的冲突。只处理当前技术阻塞及原定验证。不得改写目标工作树或整支合入其他分支。`,
      ...(repair ? [`只读取已评审的修复版本 ${repair.headOid} 所需内容。`] : []),
      "汇总影子会话的修复说明不增加授权范围。",plan.reply].join("\n");
    const source={type:"worktree-integration",localVisibility:"normal",messageId,deliveryId,
      conflictNoticeId:decisionNotice.id,jobId:job.id,shadowSessionId:operation.actor.id,deliveryOperationId:operation.operationId};
    const receipt=messageDomainHandlers.admitUserMessage(this.store,{messageId,deliveryId,sessionId,binding:route.activeBinding,
      agentId:session.agentId,title:"继续冲突处理",source,text,content:{text,images:[]},createdAt:new Date().toISOString()});
    if (receipt.task?.sessionId!==sessionId || receipt.task.operationId!==messageId ||
        receipt.delivery?.bindingId!==route.activeBinding.bindingId || !["queued","running"].includes(receipt.task.status))
      fail("CONFLICT_REPAIR_RECEIPT_INVALID","原冲突处理指令未获有效接单回执。");
    projectWorkspaceDataHandlers.transitionWorktreeIntegrationJob(this.store,job,{
      phase:"conflict_resolution_running",details:{...job.details,conflictResolution:{...resolution,instructionId:messageId}},
      auditEvent:"conflict_repair_admitted",auditData:{messageId,noticeId:decisionNotice.id}});
    return {sessionId,operationId:messageId};
  }
  validateDeliveryEvent(row, authorization) {
    if (!this.deliveryBlockContext(row, authorization)) fail("SHADOW_DELIVERY_EVENT_RETIRED");
  }
  publish({ shadowId, turnId, revision, body, decision = null, batchId = null, planId = null, reviewed = [], scoped = false }) {
    const row = this.assertDelegate(shadowId, "publish_reports");
    if (batchId && !this.store.selectOne("SELECT 1 FROM coordination_progress_batches WHERE batch_id=? AND parent_worker_session_id=?", [batchId, row.parent_worker_session_id])) fail("SHADOW_REPORT_BATCH_INVALID");
    if(planId&&!this.checklists?.read(row.parent_worker_session_id,{planId}))fail('SHADOW_REPORT_BATCH_INVALID');
    const reportKey = planId?`summary-plan:${planId}`:batchId && !decision ? `summary-batch:${batchId}:${revision}` : turnId;
    if (revision !== row.requirement_revision)
      fail("SHADOW_REQUIREMENT_CHANGED", "核对期间需求已更新，需要按最新需求重新核对。");
    const old = this.store.selectOne("SELECT * FROM coordination_shadow_reports WHERE main_session_id=? AND source_turn_id=?", [row.main_session_id, reportKey]);
    const sameReview = old?.requirement_revision === revision && old.shadow_session_id === shadowId
      && !reviewed.some(target=>this.store.selectOne(`SELECT 1 FROM coordination_shadow_reclamation
        WHERE worker_session_id=? AND report_id=? AND (json_extract(recovery_json,'$.latestDispatchId') IS NOT ?
          OR json_extract(recovery_json,'$.evidence[0]') IS NOT ?)`,[target.workerSessionId,old.report_id,target.dispatchId,target.finalMessageId]));
    if (old && ((!planId && reportKey === turnId) || (sameReview && old.body === body))) return old;
    if (typeof body !== "string" || !body.trim() || Buffer.byteLength(body) > 32 * 1024) fail("SHADOW_REPORT_INVALID");
    const timestamp = new Date().toISOString();
    const reportId = sameReview ? old.report_id : `shadow-report:${randomUUID()}`;
    const createdAt = sameReview ? old.created_at : timestamp;
    const { logical: main } = this.owner(row.main_session_id);
    const item = { id: reportId, turnId: reportId, bindingId: main.activeBinding.bindingId,
      type: "agentMessage", presentationRole: "final_answer", text: body, status: "completed", turnStatus: "completed", createdAt,
      rawMetadataJSON: JSON.stringify({ executionMode: "shadow_report", sourceSessionId: shadowId, sourceTurnId: turnId, progressBatchId: batchId || null, coordinationEvent:{kind:decision ? "decision" : "summary",batchId}, decision }) };
    this.store.runInTransaction(() => {
      // A plan has one visible summary. Existing approvals still identify the
      // review that authorized them, including its author and requirement.
      if (old && !sameReview) {
        this.store.db.run("UPDATE coordination_shadow_reports SET source_turn_id=? WHERE report_id=?",
          [`${reportKey}:previous:${old.report_id}`, old.report_id]);
        if (!planId) this.store.removeItem(main.legacySessionId, old.report_id);
      }
      if (sameReview) this.store.db.run("UPDATE coordination_shadow_reports SET body=? WHERE report_id=?", [body, reportId]);
      else this.store.db.run(`INSERT INTO coordination_shadow_reports
        (report_id,main_session_id,shadow_session_id,source_turn_id,requirement_revision,body,decision_json,created_at) VALUES(?,?,?,?,?,?,?,?)`,
        [reportId, row.main_session_id, shadowId, reportKey, revision, body, decision ? JSON.stringify(decision) : null, createdAt]);
      if(!planId)this.store.upsertTimelineItemProjection(main.legacySessionId, item);
      if (!scoped) this.store.db.run("UPDATE coordination_shadow_sessions SET processed_revision=?,updated_at=? WHERE main_session_id=?", [revision, timestamp, row.main_session_id]);
    });
    this.store.scheduleSave();
    // Projection only: no mailbox event, Provider send, main turn or main status.
    if(planId)this.progress?.refreshGroup(planId);
    else this.emitEvent("SessionCoordinationMilestone", { turnId: reportId, item, hasAgentMessage: true }, { sessionId: main.legacySessionId });
    return this.store.selectOne("SELECT * FROM coordination_shadow_reports WHERE report_id=?", [reportId]);
  }
}
