import { isUserConversation } from "../application/conversationMessage.mjs";
import { shadowCreationDefaults } from "../utils/newSessionDefaults.mjs";
import { manualChildHold, isDirectUserOperation } from "../application/manualChildStop.mjs";
import { queueBlock, queueHead, startQueueMessage } from "./messageQueue.mjs";
import { hasPendingRequestWake } from "./coordinationEffects.mjs";
import { coordinationDelegation, delegatedWorktreePaths } from "../domain/coordinationDelegation.mjs";
import { randomUUID } from "node:crypto";
import { isMainThread } from "node:worker_threads";
import { dispatchResponse } from "../application/coordinationDispatchResponse.mjs";

const terminal = new Set(["completed", "failed", "cancelled"]);
const fault = (code, message = code) => Object.assign(new Error(message), { code, statusCode: 409 });
const now = () => new Date().toISOString();
// Main-message admission and temporary Session execution have separate lifetimes.
// This is a projection over existing Delivery/Session/dispatch authorities, not a mailbox.
export class CoordinationRequestDatabaseService {
  constructor({store,turns,resolveReference,emitEvent=()=>{},enqueueEffect}) {
    if(isMainThread)throw new Error('Coordination requests require the central database Worker.');
    Object.assign(this,{store,turns,resolveReference,emitEvent,enqueueEffect});this.previews=new Map();
    this.forgetQueued=(sessionId,operationId)=>enqueueEffect('queue.forget',{sessionId,operationId});
  }
  get(id) { return this.store.selectOne("SELECT * FROM coordination_requests WHERE request_id=?", [id]); }
  forShadow(id) { return this.store.selectOne("SELECT * FROM coordination_requests WHERE shadow_session_id=?", [id]); }
  accepts(reference, source = {}) {
    return !this.forShadow(reference.logicalSessionId) && !this.turns.dispatch.shadow?.forShadow(reference.logicalSessionId)
      && this.turns.taskFor(reference)?.coordination_enabled === 1
      && !["mailbox_event", "session_channel", "automation", "background"].includes(source.type);
  }
  owner(row) {
    const reference = this.resolveReference(row.main_session_id), task = this.turns.taskFor(reference);
    if (!task || task.id !== row.main_session_id || task.id !== row.parent_worker_session_id || task.legacy_session_id !== reference.sessionId
      || task.archived || task.deletion_status) throw fault("REQUEST_OWNER_UNAVAILABLE");
    return reference;
  }
  update(id, values) {
    const allowed=new Set(['status','phase','attempt','relation','related_request_id','dependency_id','shadow_session_id','context_json','context_cursor','message_json','source_json','response_item_id','dispatch_json','error_code','error_message','cleanup_error']);
    if(Object.keys(values).some(key=>!allowed.has(key)))throw fault('REQUEST_PATCH_INVALID');
    const entries = Object.entries({ ...values, updated_at: now() });
    this.store.db.run(`UPDATE coordination_requests SET ${entries.map(([k]) => `${k}=?`).join(",")} WHERE request_id=?`, [...entries.map(([, v]) => v), id]);
    this.store.scheduleSave();
  }
  admit(reference, message, source, delivery, operation) {
    const messageId = source.messageId ?? delivery?.messageId ?? randomUUID();
    const previous = this.store.selectOne("SELECT * FROM coordination_requests WHERE main_session_id=? AND message_id=?", [reference.logicalSessionId, messageId]);
    if (previous) {
      if (operation) this.store.updateAgentTask(operation.operationId, { status: "completed", lastError: null });
      this.schedule(previous.request_id); return previous;
    }
    // An admission can race a cancellation or a mode change while the
    // gateway resolves its route. Never reclaim a retired transport row.
    if (operation) {
      const current = this.store.getAgentTask(operation.operationId);
      if (!current || current.sessionId !== reference.sessionId ||
          !["queued","running"].includes(current.status) || current.source?.liveDispatchReserved)
        throw fault("SESSION_BUSY");
    }
    const id = `request:${randomUUID()}`, timestamp = now();
    this.store.runInTransaction(() => {
      this.store.db.run(`INSERT INTO coordination_requests
        (request_id,main_session_id,parent_worker_session_id,message_id,delivery_id,operation_id,message_json,source_json,config_json,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?)`, [id, reference.logicalSessionId, this.turns.taskFor(reference).id,
        messageId, delivery?.deliveryId ?? source.deliveryId ?? null, operation?.operationId ?? null,
        JSON.stringify(message), JSON.stringify(source), JSON.stringify(shadowCreationDefaults(
          this.store.settings?.().newSessionDefaults, reference.providerId,
          this.store.getSession(reference.sessionId).external)), timestamp, timestamp]);
      // Transport work has handed off to a durable independent request; it must
      // not keep the main Session's ordinary work queue occupied.
      if (operation) this.store.updateAgentTask(operation.operationId, { status: "completed", lastError: null });
    });
    this.store.scheduleSave();
    const deliveryId = delivery?.deliveryId ?? source.deliveryId;
    if (deliveryId && this.store.getMessageDelivery(deliveryId)) this.store.updateMessageDelivery(deliveryId, { status: "processing" });
    this.publishStatus(id);
    this.schedule(id);
    return this.get(id);
  }
  migrateQueued(mainId) {
    const reference = this.resolveReference(mainId);
    if (!this.accepts(reference, { type: "desktop" })) return;
    for (const operation of this.store.listQueuedAgentTasksForSession(reference.sessionId, 100)) {
      const source = operation.source ?? {};
      if (operation.kind !== "user" || source.liveDispatchReserved || source.runtimeDispatchAttempted || !["desktop", "remote-client", "feishu"].includes(source.type)) continue;
      this.admit(reference, source.messageContent ?? { text: operation.text, images: [] }, source,
        source.deliveryId && this.store.getMessageDelivery(source.deliveryId), operation);
      this.forgetQueued(reference.sessionId, operation.operationId);
    }
  }
  index(mainId, exclude = null, { activeOnly = false, offset = 0, limit = 20 } = {}) {
    // Only the parent detail needs a navigation target. Planner context and
    // completed requests never acquire a link to another Session.
    const target = activeOnly ? `CASE WHEN status='running' AND main_session_id=parent_worker_session_id THEN (
      SELECT sh.logical_session_id FROM logical_sessions sh JOIN logical_sessions owner
        ON owner.logical_session_id=coordination_requests.main_session_id AND owner.project_id=sh.project_id
      WHERE sh.logical_session_id=coordination_requests.shadow_session_id AND sh.logical_session_id<>owner.logical_session_id
        AND sh.session_kind='worker' AND sh.deleted_at IS NULL AND sh.legacy_session_id IS NOT NULL
      ) END AS shadowSessionId,` : "";
    return this.store.selectAll(`SELECT request_id AS requestId,message_id AS messageId,status,relation,${target}
      related_request_id AS relatedRequestId,response_item_id AS responseItemId,dispatch_json AS dispatches,
      error_code AS errorCode,error_message AS errorMessage,cleanup_error AS cleanupError,phase,
      substr(json_extract(message_json,'$.text'),1,800) AS question FROM coordination_requests
      WHERE main_session_id=? AND request_id<>COALESCE(?,'') ${activeOnly ? "AND (status NOT IN ('completed','cancelled') OR cleanup_error IS NOT NULL)" : ""}
      ORDER BY CASE WHEN status='running' THEN 0 WHEN status IN ('accepted','preparing','waiting') THEN 1 ELSE 2 END,created_at DESC LIMIT ? OFFSET ?`, [mainId, exclude, Math.min(100,limit), Math.max(0,offset)]);
  }
  // Wake only the next accepted user request. Starting it wakes its
  // successor without serializing already running Super Mode turns.
  wakeQueued(sessionId, { fromRequest = false, recoveringRequestId = null } = {}) {
    const next = queueHead(this.store,sessionId);
    if (!next?.operation_id || next.paused) return;
    if (recoveringRequestId && (next.request_id !== recoveringRequestId
        || hasPendingRequestWake(this.store, next.request_id, next.attempt))) return;
    if (!next.request_id) {
      // A concurrent admission may not yet have handed off to its
      // executor. Wake registered work without taking ownership of it.
      if (fromRequest) this.enqueueEffect("queue.wake",{sessionId,drainOnly:true});
      return;
    }
    this.enqueueEffect("coordination.request",{requestId:next.request_id,attempt:next.attempt},
      {requestId:next.request_id,attempt:next.attempt,wake:randomUUID()});
  }
  schedule(id) {
    const row=this.get(id);if(!row||terminal.has(row.status)||row.status==='waiting')return null;
    if (row.status === "accepted" && row.operation_id && this.store.selectOne(`SELECT 1
      FROM logical_sessions l JOIN session_message_queues s ON s.session_id=l.legacy_session_id
      JOIN pending_user_messages q ON q.session_id=s.session_id
      WHERE l.logical_session_id=? AND s.paused=1 AND q.operation_id=?`, [row.main_session_id,row.operation_id])) return null;
    return this.enqueueEffect('coordination.request' ,{requestId:id,attempt:row.attempt},{requestId:id,attempt:row.attempt});
  }
  prepareRun(id) {
    const row=this.get(id);
    if(row?.status !== "accepted")return null;
    const main=this.owner(row),session=this.store.getSession(main.sessionId);
    const operation = row.operation_id && this.store.getAgentTask(row.operation_id);
    if (operation && this.store.selectOne(
      "SELECT 1 FROM pending_user_messages WHERE session_id=? AND operation_id=?", [main.sessionId,operation.operationId])) {
      if (queueBlock(this.store, operation, row.main_session_id)) return null;
      const hold = manualChildHold(this.store,session.workerSessionId);
      if (hold && (!isDirectUserOperation(operation) || operation.createdAt < hold.stoppedAt)) return null;
      startQueueMessage(this.store, operation, now());
      this.wakeQueued(main.sessionId,{fromRequest:true});
    }
    this.update(id,{status:'preparing'});this.publishStatus(id);
    const items=[];let before={createdAt:row.created_at,id:'\uffff'},hasMore=false,pages=0;
    if(!row.context_json)do{
      const page=this.store.readContextConversationPage(main.sessionId,{limit:20,before});
      hasMore=page.hasMore;before=page.nextCursor;pages++;
      for(const item of page.items)if(item.createdAt<=row.created_at)items.push({id:item.id,role:item.type,text:item.text??'',truncated:Boolean(item.textTruncated),cursor:{id:item.id,createdAt:item.createdAt}});
    }while(hasMore&&before&&items.length<100&&pages<10);
    return {row,main,session,history:{messages:items.reverse(),historyTruncated:hasMore},cursor:{version:1,boundary:row.created_at,older:before,hasMore}};
  }
  saveContext(id,expected,{instructions,history,cursor}) {
    const row=this.get(id);if(!row||terminal.has(row.status))return null;
    const main=this.owner(row);
    if(row.attempt!==expected.attempt||main.bindingId!==expected.bindingId)throw fault('REQUEST_OWNER_CHANGED');
    if(!row.context_json)this.update(id,{context_json:JSON.stringify({instructions,...history}),context_cursor:JSON.stringify(cursor)});
    return this.get(id);
  }
  prepareSessionCreation(id) {
    const row=this.get(id);if(!row||terminal.has(row.status))return null;
    const main=this.owner(row),session=this.store.getSession(main.sessionId);
    if(row.shadow_session_id)return {exists:true};
    if(row.phase==='creating')throw fault('REQUEST_OUTCOME_UNCERTAIN');
    this.update(id,{phase:'creating'});
    const cwd = this.store.getLogicalSession(row.main_session_id)?.activeBinding?.boundCwd ?? session.external?.cwd ?? session.cwd;
    const { providerId, model, reasoningLevel, serviceTier, sandbox, approvalPolicy } = JSON.parse(row.config_json);
    return {providerId,input:{title:`请求影子_${id.split(':')[1]}`,sessionKind:'worker',cwd,
      runtimeWorkspaceRoots:delegatedWorktreePaths(this.store,this.store.getWorkerSession(row.parent_worker_session_id),cwd),
      model, reasoningLevel, ...(sandbox && { sandbox, approvalPolicy }), ...(serviceTier && { serviceTier })},context:{deferToolHostFinalization:true,source:'coordination-request',requestId:id,shadowOwnerSessionId:row.main_session_id,expectedOwnerBindingId:main.bindingId,actorId:session.agentId,projectId:session.projectId,workerSessionId:session.workerSessionId}};
  }
  beginExecution(id, { native = false } = {}) {
    const row=this.get(id);if(row?.status!=="preparing" || row.phase==="native_dispatch")return null;
    const main=this.owner(row);if(!row.shadow_session_id)throw fault('REQUEST_BINDING_UNAVAILABLE');
    const reference=this.resolveReference(row.shadow_session_id);this.assertDelegate(row.shadow_session_id);
    // Creating a Session does not mean a Provider has accepted a turn.
    // Mark this attempt before dispatch so duplicate wakes cannot resend it.
    this.update(id, { status: native ? "preparing" : "running",
      phase: native ? "native_dispatch" : "reading", attempt: row.attempt + 1 });
    if (!native) this.publishStatus(id);
    const concurrentRequests = native ? this.store.selectAll(`
      SELECT request_id AS requestId, message_id AS messageId, status, phase,
        relation, related_request_id AS relatedRequestId
      FROM coordination_requests
      WHERE main_session_id=? AND parent_worker_session_id=? AND request_id<>? AND created_at<=?
        AND status IN ('accepted','preparing','running','waiting')
      ORDER BY created_at DESC LIMIT 20`, [row.main_session_id, row.parent_worker_session_id, id, row.created_at]) : [];
    return {row:this.get(id),main,reference,concurrentRequests};
  }
  recordNativeReceipt(id, attempt, sessionId, bindingId, turnId) {
    const row = this.get(id);
    if (row?.status !== "preparing" || row.phase !== "native_dispatch" || row.attempt !== attempt) return;
    const receipt = { sessionId, bindingId, turnId };
    this.update(id, {status:"running", phase:"native_turn", context_json:JSON.stringify({...JSON.parse(row.context_json), nativeReceipt:receipt})});
    this.publishStatus(id);
    this.settleNativeTurn(row.shadow_session_id, receipt);
  }
  settleNativeTurn(logicalId, receipt) {
    const row = this.forShadow(logicalId);
    if (row?.phase !== "native_turn" || row.status !== "running") return;
    const expected = JSON.parse(row.context_json).nativeReceipt;
    if (expected.turnId !== receipt.turnId || expected.bindingId !== receipt.bindingId || expected.sessionId !== receipt.sessionId) return;
    const turn = this.store.getSessionTurn(receipt.sessionId, receipt.bindingId, receipt.turnId);
    if (!terminal.has(turn?.execution_status)) return;
    const item = turn.final_item_id && this.store.getSessionItem(receipt.sessionId, turn.final_item_id);
    if (turn.execution_status === "completed" && item) this.publish(row.request_id, item);
    else this.finish(row.request_id, turn.execution_status === "cancelled" ? "cancelled" : "failed",
      fault("REQUEST_NATIVE_TURN_FAILED", "副会话执行结束，未返回有效的最终回复。"));
  }
  dependency(id) {
    const row = this.get(id);
    if (!row) return null;
    const sessionId = this.store.getLogicalSession(row.main_session_id)?.legacySessionId;
    const result = sessionId && row.response_item_id && this.store.selectOne("SELECT text FROM session_items WHERE session_id=? AND id=?", [sessionId, row.response_item_id]);
    return { requestId: id, status: row.status, responseItemId: row.response_item_id, result: result?.text ?? null, errorCode: row.error_code, dispatches: this.dispatches(row) };
  }
  dispatches(row) {
    if (row?.dispatch_json) return this.store.selectAll(`SELECT d.dispatch_id AS dispatchId,d.target_worker_session_id AS workerSessionId,d.status
      FROM json_each(?) item JOIN session_coordination_dispatches d ON d.dispatch_id=json_extract(item.value,'$.dispatchId')
      WHERE d.parent_worker_session_id=? AND d.source_session_id=? ORDER BY item.key`, [row.dispatch_json,row.parent_worker_session_id,row.main_session_id]);
    return row?.shadow_session_id ? this.store.selectAll("SELECT dispatch_id AS dispatchId,target_worker_session_id AS workerSessionId,status FROM session_coordination_dispatches WHERE executor_session_id=?", [row.shadow_session_id]) : [];
  }
  supplementPending(target) {
    return !terminal.has(target.status) || this.dispatches(target).some(item => !item.workerSessionId && !["failed", "cancelled", "unknown"].includes(item.status));
  }
  assertDelegate(id) {
    const row = this.forShadow(id);
    if (!row || terminal.has(row.status)) throw fault("REQUEST_RETIRED");
    const delegation = coordinationDelegation(this.store, id);
    if (delegation?.kind !== "request-shadow" || delegation.requestId !== row.request_id) throw fault("REQUEST_SCOPE_INVALID");
    const main = this.owner(row), reference = this.resolveReference(id);
    const a = this.store.getSession(main.sessionId), b = this.store.getSession(reference.sessionId);
    if (!b || b.workerSessionId !== a.workerSessionId || b.projectId !== a.projectId) throw fault("REQUEST_SCOPE_INVALID");
    return row;
  }
  relate(id, relation, targetId) {
    const row = this.get(id), target = this.get(targetId);
    if (!target || target.main_session_id !== row.main_session_id || target.created_at > row.created_at || targetId === id)
      throw fault("REQUEST_RELATION_INVALID");
    if (!["supplement", "depends_on", "cancel"].includes(relation)) throw fault("REQUEST_RELATION_INVALID");
    let cursor = target;
    const seen = new Set([id]);
    while (cursor) {
      if (seen.has(cursor.request_id)) throw fault("REQUEST_DEPENDENCY_CYCLE");
      seen.add(cursor.request_id);
      cursor = cursor.dependency_id ? this.get(cursor.dependency_id) : null;
    }
    this.update(id, { relation, related_request_id: targetId, dependency_id: relation === "depends_on" ? targetId : null });
    if (relation === "cancel") return this.cancel(row.main_session_id, targetId);
    if (relation === "depends_on" && !terminal.has(target.status)) { this.update(id, { status: "waiting" }); return { waiting: true }; }
    return { waiting: false, target };
  }
  retry(mainId, id) {
    const row = this.get(id);
    if (!row || row.main_session_id !== mainId) throw fault("REQUEST_NOT_FOUND");
    this.owner(row);
    if (row.status !== "failed") return row;
    if (row.phase === "admitting" || row.dispatch_json) throw fault("REQUEST_OUTCOME_UNCERTAIN", "请先核对已受理派发的结果，不能重复执行。");
    if(row.shadow_session_id&&this.store.getLogicalSession(row.shadow_session_id)?.activeBinding?.state==='active'){this.reclaim(row);return {coordinationOutcome:'refused',error:{code:'REQUEST_CLEANUP_PENDING',message:'等待原请求会话清理完成。',statusCode:409}};}
    if (this.get(id).cleanup_error) throw fault("REQUEST_CLEANUP_PENDING", this.get(id).cleanup_error);
    const delivery = row.delivery_id && this.store.getMessageDelivery(row.delivery_id);
    const operation = row.operation_id && this.store.getAgentTask(row.operation_id);
    const source = row.source_json ? JSON.parse(row.source_json) : operation?.source ?? {};
    const message = row.message_json ? JSON.parse(row.message_json) : source.messageContent ?? { text: delivery?.text ?? "" };
    if (!message.text && !message.images?.length) throw fault("REQUEST_INPUT_UNAVAILABLE");
    // An explicit retry starts a fresh execution while retaining original input identity.
    if (isUserConversation(operation)) {
      this.store.db.run("UPDATE session_items SET queue_visibility=1 WHERE session_id=? AND id=? AND queue_visibility=0",
        [operation.sessionId,operation.operationId]);
      this.store.notifyTimelineDirty(operation.sessionId);
    }
    this.update(id, { status: "accepted", phase: "reading", shadow_session_id: null,
      message_json: JSON.stringify(message), source_json: JSON.stringify(source), response_item_id:null, error_code: null, error_message: null });
    if (delivery) {
      if (delivery.messageId !== row.message_id || delivery.sessionId !== this.owner(row).sessionId)
        throw fault("REQUEST_OUTCOME_UNCERTAIN");
      if (delivery.status === "failed") {
        // Only an explicit retry of the same unattempted input may reopen its receipt.
        this.store.records.sessionMailbox.retryDelivery(now(),row.delivery_id,row.message_id,delivery.sessionId);
        if (this.store.getMessageDelivery(row.delivery_id)?.status !== "queued") throw fault("REQUEST_OUTCOME_UNCERTAIN");
      }
      this.store.updateMessageDelivery(row.delivery_id, { status: "processing", lastError: null });
      this.emitEvent("MessageDeliveryChanged", { delivery: this.store.getMessageDelivery(row.delivery_id) }, { sessionId: this.owner(row).sessionId });
    }
    const main=this.owner(row);
    if (isUserConversation(operation)) {
      // The card owns the retry until prepareRun. Retire the synthetic
      // failure it replaces without creating an orphaned running reply.
      if (row.response_item_id === `${id}:reply`) this.store.removeItem(main.sessionId,row.response_item_id);
    } else {
      const item={id:`${id}:reply`,turnId:id,type:"agentMessage",text:"重试请求已受理。",status:"inProgress",turnStatus:"running",createdAt:now(),
        rawMetadataJSON:JSON.stringify({requestId:id,replyToMessageId:row.message_id,coordinationEvent:{kind:"receipt",requestId:id,sessionId:row.main_session_id}})};
      this.store.upsertTimelineItemProjection(main.sessionId,item);
      this.emitEvent("SessionCoordinationMilestone",{turnId:id,item},{sessionId:main.sessionId});
    }
    this.publishStatus(id); this.schedule(id); return this.get(id);
  }
  cancel(mainId,id,queuedOnly=false) {
    const row=this.get(id);if(!row||row.main_session_id!==mainId)throw fault('REQUEST_NOT_FOUND');
    const main = this.owner(row);
    // The request inspector can cancel the same unstarted input as the
    // shortcut card. Keep it hidden on both paths, including after recovery.
    const pending = row.status === "accepted" && !row.shadow_session_id && row.operation_id;
    if (queuedOnly || (pending && this.store.selectOne(
      "SELECT 1 FROM pending_user_messages WHERE session_id=? AND operation_id=?", [main.sessionId,row.operation_id]))) {
      if (!pending) throw fault("SESSION_BUSY");
      this.store.db.run(`UPDATE session_items SET queue_visibility=2 WHERE session_id=? AND id=? AND queue_visibility=1`,
        [main.sessionId,row.operation_id]);
      if (!this.store.db.getRowsModified()) throw fault("SESSION_BUSY");
      this.update(id,{status:"cancelled",phase:"queue_cancelled"});
      if (row.delivery_id) this.store.updateMessageDelivery(row.delivery_id,{status:"cancelled"});
      this.store.notifyTimelineDirty(main.sessionId);
      this.publishStatus(id);
      this.wakeDependents(id);
      this.wakeQueued(main.sessionId,{fromRequest:true});
      this.reclaim(this.get(id));
      return this.get(id);
    }
    if(terminal.has(row.status))return row;
    if(row.shadow_session_id)this.update(id,{cleanup_error:'资源清理中'});
    this.finish(id,'cancelled');
    this.enqueueEffect('coordination.request_interrupt',{requestId:id,shadowId:row.shadow_session_id??null},{requestId:id,attempt:row.attempt});
    this.reclaim(this.get(id));return this.get(id);
  }
  cancelForMain(mainId) {
    const rows=this.store.selectAll("SELECT request_id FROM coordination_requests WHERE main_session_id=? AND status NOT IN ('completed','failed','cancelled') LIMIT 100",[mainId]);
    for(const row of rows)this.cancel(mainId,row.request_id);
    if(rows.length===100)this.enqueueEffect('coordination.request_cancel_page',{mainId});
    return {count:rows.length};
  }
  preview(id, text) {
    // Only display a declared conversational reply; never expose raw planner JSON.
    if (!/"kind"\s*:\s*"(?:discussion|clarification)"/.test(text)) return;
    const match = /"reply"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(text);
    if (!match) return;
    let body;
    try { body = JSON.parse('"' + match[1] + '"'); } catch { return; }
    const previous = this.previews.get(id);
    if (!body || previous?.text === body || previous && Date.now() - previous.time < 120) return;
    const row = this.get(id);
    if (!row || terminal.has(row.status)) return;
    const main = this.owner(row), createdAt = previous?.createdAt ?? now();
    this.previews.set(id, { text: body, time: Date.now(), createdAt });
    const item = { id: `${id}:reply`, turnId: id, bindingId: main.bindingId, type: "agentMessage",
      presentationRole: "final_answer", text: body, status: "inProgress", turnStatus: "running", createdAt,
      rawMetadataJSON: JSON.stringify({ executionMode: "coordination-request", requestId: id,
        replyToMessageId: row.message_id, sourceSessionId: row.shadow_session_id }) };
    this.store.upsertTimelineItemProjection(main.sessionId, item);
    this.emitEvent("SessionCoordinationMilestone", { item, turnId: id }, { sessionId: main.sessionId });
  }
  publishDispatch(id, admitted) {
    const row=this.get(id); if(!row || terminal.has(row.status))return;
    const main = this.owner(row);
    this.turns.dispatch.progress?.refresh(admitted.batchId);
    const dispatches = admitted.dispatches.map(receipt => ({dispatchId:receipt.dispatchId,workerSessionId:receipt.targetWorkerSessionId,
      status:receipt.status,...(receipt.delivered===false ? {delivered:false,errorMessage:receipt.errorMessage}:{}),...(receipt.reused ? {reused:true} : {})}));
    const response = dispatchResponse(this.store, main.sessionId, row, admitted.batchId, dispatches, now());
    this.store.runInTransaction(() => {
      if (response.item) this.store.upsertTimelineItemProjection(main.sessionId, {...response.item,bindingId:main.bindingId});
      this.update(id,{response_item_id:response.id,dispatch_json:JSON.stringify(dispatches)});
    });
    this.emitEvent("SessionCoordinationCompleted", {turnId:id,hasAgentMessage:Boolean(response.item),item:response.item,
      progressBatchId:admitted.batchId}, {sessionId:main.sessionId});
    this.refreshReplyProgress(row);
    this.finish(id,"completed");
  }
  publish(id, item, dispatches = null) {
    const row = this.get(id);
    if (!row || terminal.has(row.status)) return;
    const main = this.owner(row), itemId = `${id}:reply`;
    const projected = { ...item, createdAt: this.previews.get(id)?.createdAt ?? item.createdAt, id: itemId, turnId: id, bindingId: main.bindingId,
      rawMetadataJSON: JSON.stringify({ executionMode: "coordination-request", requestId: id,
        coordinationEvent:item.coordinationEvent ?? undefined, replyToMessageId: row.message_id, sourceSessionId: row.shadow_session_id }) };
    this.store.runInTransaction(() => {
      this.store.upsertTimelineItemProjection(main.sessionId, projected);
      this.update(id, { response_item_id: itemId, dispatch_json: JSON.stringify(this.store.selectAll("SELECT dispatch_id AS dispatchId,target_worker_session_id AS workerSessionId,status FROM session_coordination_dispatches WHERE executor_session_id=?", [row.shadow_session_id])) });
    });
    this.emitEvent("SessionCoordinationCompleted", { turnId: id, item: projected, hasAgentMessage: true }, { sessionId: main.sessionId });
    this.refreshReplyProgress(row);
    this.finish(id, "completed");
  }
  refreshReplyProgress(request) {
    const batch=this.store.selectOne("SELECT batch_id FROM coordination_progress_batches WHERE source_session_id=? AND source_turn_id=?",
      [request.main_session_id,`coordination:${request.request_id}:${request.attempt}`]);
    if(batch) this.turns.dispatch.progress?.schedule(batch.batch_id);
    for (const plan of this.store.selectAll(`SELECT plan_id FROM execution_checklist_plans
      WHERE worker_session_id=? AND owner_session_id=? AND json_extract(body_json,'$.originRequestId')=?`,
      [request.parent_worker_session_id,request.main_session_id,request.request_id])) this.turns.dispatch.progress?.refreshGroup(plan.plan_id);
  }
  finish(id, status, error = null) {
    const row = this.get(id);
    if (!row || terminal.has(row.status)) return;
    if (row.status === "accepted" && row.operation_id) {
      const operation = this.store.getAgentTask(row.operation_id);
      if (operation) {
        startQueueMessage(this.store, operation, now());
        this.wakeQueued(operation.sessionId,{fromRequest:true});
      }
    }
    this.update(id, { status, error_code: error?.code ?? null, error_message: error?.message ?? null });
    if (row.delivery_id && this.store.getMessageDelivery(row.delivery_id)) {
      this.store.updateMessageDelivery(row.delivery_id, { status: status === "completed" ? "completed" : status,
        lastError: error?.message ?? null });
      const main = this.store.getLogicalSession(row.main_session_id);
      this.emitEvent("MessageDeliveryChanged", { delivery: this.store.getMessageDelivery(row.delivery_id) }, { sessionId: main?.legacySessionId });
    }
    if(status!=="completed")this.projectFailure(this.get(id),status,error);
    this.previews.delete(id);
    this.publishStatus(id); this.wakeDependents(id); this.reclaim(this.get(id));
  }
  retryable(row) { return row?.status === "failed" && row.phase !== "admitting" && !row.dispatch_json; }
  projectFailure(row,status,error=null) {
    const id=row.request_id,main=this.store.getLogicalSession(row.main_session_id);
    if(!main || main.logicalSessionId!==row.parent_worker_session_id || this.store.getSession(main.legacySessionId)?.workerSessionId!==row.parent_worker_session_id)return;
    const existing=this.store.getSessionItem(main.legacySessionId,`${id}:reply`);
    const partial=this.previews.get(id) ?? (existing?.status==="inProgress" ? existing : null);
    const retryable=this.retryable(row),cause=error?.message ?? row.error_message ?? "未知错误";
    const outcome=row.dispatch_json || row.phase==="admitting" ? "已尝试派发，需核对原记录；不会自动重复执行。" : "本次未受理新的派发。";
    const item={id:`${id}:reply`,turnId:id,type:"agentMessage",status,turnStatus:status,
      text:[partial?.text,status==="cancelled"?"请求已取消。":`请求处理失败：${cause}`,outcome].filter(Boolean).join("\n\n"),
      createdAt:existing?.createdAt ?? row.updated_at ?? now(),rawMetadataJSON:JSON.stringify({requestId:id,replyToMessageId:row.message_id,
        sourceSessionId:row.shadow_session_id,coordinationEvent:{kind:"failure",requestId:id,sessionId:row.main_session_id,
          phase:row.phase,errorCode:error?.code ?? row.error_code,retryable}})};
    this.store.upsertTimelineItemProjection(main.legacySessionId,item);this.update(id,{response_item_id:item.id});
    this.emitEvent("SessionCoordinationCompleted",{turnId:id,item},{sessionId:main.legacySessionId});
  }
  publishStatus(id) {
    const row = this.get(id);
    if (!row) return;
    let main; try { main = this.resolveReference(row.main_session_id); } catch { return; }
    this.emitEvent("WorkerSessionChanged", { workerSessionId: row.parent_worker_session_id, action: "coordination-request" });
    this.turns.dispatch.progress?.invalidateRequestMessage(main.sessionId, row.main_session_id, id);
    this.emitEvent("SessionCoordinationRequestChanged", { requestId: id, messageId: row.message_id,
      status: row.status, errorCode: row.error_code, errorMessage: row.error_message }, { sessionId: main.sessionId });
  }
  wakeDependents(id) {
    if (!terminal.has(this.get(id)?.status)) return;
    for (const row of this.store.selectAll("SELECT request_id,relation FROM coordination_requests WHERE dependency_id=? AND status='waiting'", [id])) {
      if (row.relation === "supplement" && this.supplementPending(this.get(id))) continue;
      this.update(row.request_id, { status: "accepted" }); this.schedule(row.request_id);
    }
  }
  reclaim(row) {
    row=this.get(row.request_id);if(!row||!terminal.has(row.status))return null;
    return this.enqueueEffect('coordination.request_reclaim',{requestId:row.request_id,shadowId:row.shadow_session_id??null,attempt:row.attempt},
      {requestId:row.request_id,shadowId:row.shadow_session_id??null,attempt:row.attempt});
  }
  reclaimAuthority(input) {
    const row=this.get(input.requestId);if(!row||!terminal.has(row.status)||row.shadow_session_id!==input.shadowId||row.attempt!==input.attempt)return null;
    const logical=row.shadow_session_id&&this.store.getLogicalSession(row.shadow_session_id);
    const session=logical?.legacySessionId&&this.store.getSession(logical.legacySessionId);
    if(row.main_session_id!==row.parent_worker_session_id || row.shadow_session_id===row.main_session_id || session && (session.workerSessionId!==row.parent_worker_session_id || this.store.getLogicalSession(row.main_session_id)?.legacySessionId===session.id))throw fault('REQUEST_CLEANUP_SCOPE_CHANGED');
    return {row,logical,ids:[...new Set([row.shadow_session_id,logical?.legacySessionId].filter(Boolean))]};
  }
  completeReclaim(input) {
    const current=this.reclaimAuthority(input);if(!current)return null;
    if(current.logical?.activeBinding?.state==='active')throw fault('REQUEST_CLEANUP_PENDING');
    for(const sessionId of current.ids){
      for(const table of ['session_items','session_events','session_logs','provider_event_inbox','outbox_routes','message_deliveries','session_turns','session_execution_plan_state','session_memory_topics','memory_extraction_progress','memory_backfill_progress','memory_extraction_jobs'])this.store.db.run(`DELETE FROM ${table} WHERE session_id=?`,[sessionId]);
      this.store.db.run('DELETE FROM session_context_references WHERE owner_session_id=?',[sessionId]);
      this.store.db.run("UPDATE agent_operations SET text='',source_json='{}',execution_evidence_json=NULL,last_error=NULL WHERE session_id=?",[sessionId]);
      this.store.db.run("UPDATE sessions SET title='',summary='',raw_json='{}' WHERE id=?",[sessionId]);
    }
    this.update(input.requestId,{message_json:current.row.status==='failed'?current.row.message_json:null,source_json:current.row.status==='failed'?current.row.source_json:null,context_json:null,cleanup_error:null});
    this.publishStatus(input.requestId);return this.get(input.requestId);
  }
  failReclaim(input,code) {
    if(!this.reclaimAuthority(input))return null;
    this.update(input.requestId,{cleanup_error:String(code).slice(0,1000)});this.publishStatus(input.requestId);return this.get(input.requestId);
  }
  // A crash can strand a claimed wake before prepareRun takes the message
  // out of the queue. Keep the old receipt and require an exact, unstarted
  // handoff before issuing a new wake through the normal queue controls.
  #recoverQueuedHead(row) {
    if (row.phase !== "reading" || row.main_session_id !== row.parent_worker_session_id
        || !row.operation_id || row.operation_id !== row.message_id
        || row.shadow_session_id || row.context_json || row.dispatch_json || !row.delivery_id) return;
    const operation = this.store.getAgentTask(row.operation_id);
    if (!isUserConversation(operation) || operation.status !== "completed" || operation.targetTurnId
        || operation.source.deliveryId !== row.delivery_id || operation.source.runtimeDispatchAttempted
        || operation.source.liveDispatchReserved || operation.source.deleted || operation.source.withdrawnMessage) return;
    const delivery = this.store.getMessageDelivery(row.delivery_id);
    if (delivery?.status !== "processing" || delivery.sessionId !== operation.sessionId
        || delivery.messageId !== row.message_id || delivery.attemptCount || delivery.lastAttemptAt
        || delivery.providerTurnId || delivery.pendingProviderTurnId || delivery.providerAcknowledgedAt) return;
    const owner = this.store.getLogicalSession(row.main_session_id);
    if (owner?.legacySessionId !== operation.sessionId || owner.archived || owner.deleting || owner.transitionState
        || owner.activeBinding?.state !== "active" || owner.activeBinding.bindingId !== delivery.bindingId
        || owner.routingVersion !== delivery.routingVersion) return;
    this.wakeQueued(operation.sessionId, { recoveringRequestId: row.request_id });
  }
  recover(after='') {
    const rows=this.store.selectAll('SELECT * FROM coordination_requests WHERE request_id>? ORDER BY request_id LIMIT 100',[after]);
    for(const row of rows){
      if(terminal.has(row.status)){if(row.status!=='completed'&&row.phase!=='queue_cancelled'&&!row.response_item_id)this.projectFailure(row,row.status);if(row.context_json||row.message_json)this.reclaim(row);continue;}
      if(row.response_item_id){this.finish(row.request_id,'completed');this.reclaim(this.get(row.request_id));continue;}
      if (row.phase === "native_turn") {
        const receipt = JSON.parse(row.context_json).nativeReceipt;
        this.settleNativeTurn(row.shadow_session_id, receipt);
        const route = this.store.getLogicalSession(row.shadow_session_id);
        if (!terminal.has(this.get(row.request_id).status) && (!route || route.activeBinding?.bindingId !== receipt.bindingId
          || route.activeBinding.state !== "active" || route.archived)) {
          this.finish(row.request_id, "failed", fault("REQUEST_OUTCOME_UNCERTAIN", "原副会话绑定已失效，无法确认已发送请求的结果。"));
        }
        continue;
      }
      if(row.status==='waiting'){this.wakeDependents(row.dependency_id);continue;}
      // A claimed request may have created a Provider Session or entered a
      // turn before its reply was lost. Only never-started admission is replayed.
      if(row.status!=='accepted'||row.phase==='admitting'||row.phase==='creating'){
        this.finish(row.request_id,'failed',fault('REQUEST_OUTCOME_UNCERTAIN','原执行结果不确定，请核对原记录后再明确重试。'));continue;
      }
      const effect = this.schedule(row.request_id);
      if (effect && effect.phase !== "pending") this.#recoverQueuedHead(row);
    }
    const nextCursor=rows.length===100?rows.at(-1).request_id:null;
    if(nextCursor)this.enqueueEffect('coordination.request_recover',{after:nextCursor});
    return {nextCursor};
  }
}
