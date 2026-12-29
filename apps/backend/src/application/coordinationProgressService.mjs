import { randomUUID } from 'node:crypto';
import { projectCoordinationAssignment, projectCoordinationProgress } from './coordinationProgressProjection.mjs';
import { manualChildHold, MANUAL_CHILD_STOP, MANUAL_CHILD_STOP_MESSAGE } from './manualChildStop.mjs';
import { repairDispatchResponse } from './coordinationDispatchResponse.mjs';
import { redactInlineSecrets } from '../utils/providerRawMetadata.mjs';
import { normalizedExecutionStatus } from '../store/storedSessionProjection.mjs';
const instances=new WeakMap();
function preparationFailureReason(row) {
  if (row.cleanup_state === "succeeded") return "创建失败，已清理。";
  if (row.cleanup_state === "failed") return row.cleanup_error || "创建失败，清理受阻。";
  if (["queued","running"].includes(row.cleanup_state)) return "创建失败，正在清理。";
  const detail = row.error_code === 'START_WORKTREE_PREPARATION_FAILED'
    && /Cannot read properties of (null|undefined)/.test(row.error_message ?? '')
    ? '工作区准备失败，可重试原派发。' : row.error_message;
  return `创建失败，尚未执行${detail ? '：'+detail : ''}`.slice(0,2000);
}
const fail=()=>{throw Object.assign(new Error('Coordination progress is outside this Session.'),{code:'COORDINATION_PROGRESS_NOT_FOUND',statusCode:404});};
export function coordinationProgressFor(store){
  let service=instances.get(store);if(!service){service=new CoordinationProgressService(store);instances.set(store,service);}return service;
}
export class CoordinationProgressService {
  constructor(store){this.store=store;this.pending=new Set();}
  history(sessionId) {
    const records = this.store.records.coordinationProgress;
    const scope = records.historyScope(sessionId);
    if (!scope) return { turns: [] };
    const turns = records.recentTurns(scope).map(row => ({
      ...row, failureCode: typeof row.failureCode === "string" ? row.failureCode : null,
      reason: typeof row.reason === "string" ? redactInlineSecrets(row.reason) : null
    }));
    return scope.requestStatus == null ? { shadowRole: "summary", turns }
      : { shadowRole: "request", requestStatus: scope.requestStatus, turns };
  }
  batch(id){return this.store.records.coordinationProgress.batch(id);}
  latest(parentWorkerSessionId){
    const current=this.checklists?.read(parentWorkerSessionId);
    const grouped=current&&this.refreshGroup(current.planId,{readOnly:true});
    if(grouped)return grouped;
    const row=this.store.records.coordinationProgress.latestSnapshot(parentWorkerSessionId);const snapshot=row?JSON.parse(row.snapshot_json):null;return snapshot?.total>0?snapshot:null;}
  ensure(scope,sourceTurnId,batchId=null){
    if(batchId){const old=this.batch(batchId);if(!old||old.parent_worker_session_id!==scope.parent.id||old.source_session_id!==scope.logicalSessionId)fail();return old;}
    const old=this.store.records.coordinationProgress.sourceBatch(scope.logicalSessionId, sourceTurnId);
    if(old)return old;
    const id=`progress:${randomUUID()}`,now=new Date().toISOString();
    this.store.records.coordinationProgress.createBatch(id, scope.parent.id, scope.logicalSessionId, sourceTurnId, now);
    return this.batch(id);
  }
  attach(batch,rows){
    for (const row of rows) {
      // Pending creations use their durable dispatch identity.
      const assignmentId=row.target_worker_session_id ?? row.dispatch_id;
      const old=row.target_worker_session_id && this.store.records.coordinationProgress.assignmentMatch(batch.batch_id, row.target_worker_session_id, row.target_worker_session_id);
      this.store.records.coordinationProgress.insertAssignment(batch.batch_id, old?.assignment_id??assignmentId, row.dispatch_id, row.target_worker_session_id, batch.created_at);
      this.store.records.coordinationProgress.bindDispatch(batch.batch_id, batch.source_turn_id, row.dispatch_id);
    }
    if (rows.length) this.schedule(batch.batch_id);
  }
  scheduleDispatch(id){for(const row of this.store.records.coordinationProgress.batchesForDispatch(id))this.schedule(row.batch_id);}
  schedule(batchId){if(this.pending.has(batchId))return;this.pending.add(batchId);setImmediate(()=>{this.pending.delete(batchId);if(!this.store.storageOpen)return;try{this.refresh(batchId);}catch(error){console.warn('[coordination-progress]',error.code??error.message);}});}
  facts(batch,offset=null,excludedDispatches=null){
    return this.store.records.coordinationProgress.assignments(batch.batch_id, offset===null?10001:21, offset??0,excludedDispatches).map(row=>({
      reclamationRequested:Boolean(row.reclaimed_dispatch && row.reclaimed_dispatch===row.dispatch_id)||row.request_action==='request_reclamation'||JSON.parse(row.state_json||'{}')?.reclamationRequested===true,
      reviewStatus:row.review_mode==='model_review' && row.report_purpose==='shadow_report'
        ? row.report_disposition==='pending' ? 'queued' : row.review_status==='running' ? 'reviewing' : null : null,
      reclaimed:Boolean(row.reclaimed_at),
      dispatchId:row.dispatch_id,operationId:row.operation_id,dispatchedAt:row.dispatched_at,verificationAt:row.verification_at,verificationStatus:row.verification_status,mailboxFailed:row.mailbox_project_status==='failed',
      mailboxWorkStatus:row.mailbox_project_status,
      notice:row.notice_id ? {notice_id:row.notice_id,session_id:row.notice_session,state:row.notice_state,reason:row.notice_reason} : null,
      attentionOwner:row.delivery_id??row.dispatch_id??row.assignment_id,preparedState:row.state_json,assignmentId:row.assignment_id,failedCreationWorkerSessionId:row.failed_worker_session_id,workerSessionId:row.target_worker_session_id??row.worker_session_id??row.failed_worker_session_id,sessionId:row.legacy_session_id,
      title:row.title || row.requested_title || JSON.parse(row.state_json || '{}')?.title || '准备子任务',
      ...(row.files_json && row.files_json !== '[]' ? {deliverables: JSON.parse(row.files_json)} : {}),
      phase:row.reclamation_phase==='purge'||row.delivery_phase==='cleanup' ? 'reclamation'
        : row.delivery_phase||row.reclamation_phase==='delivery' ? 'delivery'
        : row.error_code==='SHADOW_REVIEW_PENDING'||(!row.operation_id&&row.mailbox_purpose==='shadow_requirement')||(row.runtime_json&&JSON.parse(row.runtime_json).managementExecutorSessionId&&!row.operation_id) ? 'shadow'
        : !row.target_worker_session_id ? 'preparation' : !row.operation_id ? 'dispatch' : 'execution',
      previousExecutionStatus:row.latest_execution_status??null,
      deliveryOperationId:row.delivery_id,deliveryState:row.delivery_state,deliveryErrorCode:row.delivery_error_code,reclamationError:row.reclamation_error,
      dispatchState:row.dispatch_state??(row.lifecycle_state==='done'?'completed':normalizedExecutionStatus(row.session_status)),
      executionState:row.adopted_status??normalizedExecutionStatus(row.session_status),operationStatus:row.adopted_status??row.operation_status,waitingInput:Boolean(row.pending_input),
      continuationState:row.error_code==='WAITING_CHILD_DELIVERY'?'waiting_dependency':row.error_code===MANUAL_CHILD_STOP&&manualChildHold(this.store,row.target_worker_session_id??row.worker_session_id)?'paused_user':null,
      inconsistent:row.dispatch_state==='running' && ['complete','completed','failed','cancelled'].includes(row.adopted_status??row.session_status),
      deliveryVerified:Boolean(row.reclaimed_at)||row.delivery_state==='completed'||(row.deletion_status==='deleted' && row.files_json!=='[]' && !!row.files_json),acceptanceVerified:row.delivery_state==='completed'&&row.lifecycle_state==='done',
      summary:row.summary,reason:(row.mailbox_project_status==='failed' ? row.mailbox_error : null)??row.delivery_error??row.reclamation_error??(row.dispatch_state==='failed' && !row.target_worker_session_id && !row.operation_id
        ? preparationFailureReason(row)
        : ['completed','queued','running'].includes(row.dispatch_state)?'':row.error_message??''),
      reportMessageId:row.report_message_id,updatedAt:[row.verification_at,row.delivery_updated_at,row.reclamation_updated_at,row.mailbox_updated_at,row.updated_at,row.created_at].filter(Boolean).sort().at(-1)
    }));
  }
  removeBatchCard(sessionId,batch) {
    const id = `coordination-progress:${batch.batch_id}`;
    if (!this.store.removeItem(sessionId,id)) return false;
    const requestId = /^coordination:(request:[^:]+):\d+$/.exec(batch.source_turn_id)?.[1];
    const request = requestId && this.store.records.coordinationProgress.requestForMessage(sessionId, requestId, batch.source_session_id, id);
    if (request) repairDispatchResponse(this.store,sessionId,request,batch.batch_id,JSON.parse(request.dispatch_json));
    return true;
  }
  invalidateRequestMessage(sessionId, ownerId, requestId) {
    if (!requestId) return;
    // The session_items update trigger adds this exact message to the incremental
    // timeline feed. Its displayed handlers are projected on read.
    const changed = this.store.records.coordinationProgress.touchRequestMessage(sessionId, ownerId, requestId);
    if (changed) this.store.notifyTimelineDirty(sessionId);
  }
  replyAnchor(sessionId, ownerId, requestId, turnId, bindingId=null) {
    if (requestId) return this.store.records.coordinationProgress.requestTimelineItem(sessionId, requestId, ownerId);
    return this.store.records.coordinationProgress.sourceTimelineItem(sessionId, turnId, bindingId, bindingId);
  }
  groupedFacts(batch,facts) {
    const groups=new Set(),covered=new Set();
    const ids=facts.map(fact=>fact.dispatchId).filter(Boolean);
    if(ids.length && this.checklists) {
      for (const link of this.checklists.repository.assignments(batch.parent_worker_session_id,ids,
        {ownerId:batch.source_session_id,activeOnly:false})) {
        groups.add(link.planId);
        covered.add(link.step.assignment.dispatchId);
      }
    }
    return {groups,covered,remaining:covered.size?facts.filter(fact=>!covered.has(fact.dispatchId)):facts};
  }
  refresh(batchId){
    const batch=this.batch(batchId);if(!batch)return null;
    const route=this.store.getLogicalSession(batch.source_session_id),session=route&&this.store.getSession(route.legacySessionId);
    if(!session||session.archived||session.deletedAt||session.workerSessionId!==batch.parent_worker_session_id)return null;
    const facts=this.facts(batch);
    const updatedAt=facts.reduce((value,row)=>row.updatedAt>value?row.updatedAt:value,batch.created_at);
    const {groups,remaining}=this.groupedFacts(batch,facts);
    const grouped=groups.size>0 && !remaining.length;
    const projected = new Map();
    for (const fact of facts) projected.set(fact, projectCoordinationAssignment(fact));
    const snapshot=projectCoordinationProgress({batchId,parentSessionId:batch.source_session_id,revision:batch.revision,updatedAt,
      assignments:grouped?facts:remaining,focus:batch.focus,decision:batch.decision}, fact => projected.get(fact));
    if(this.publishAttention) {
      for (const [fact, item] of projected) {
        const owner=fact.attentionOwner;
        const old=fact.notice;
        const needsAttention=item.state==='waiting_input' && fact.waitingInput;
        const reason='子任务有待答复的请求，请打开子会话。';
        if(needsAttention && old?.reason===reason && old.state===item.state)continue;
        if(old && (!needsAttention || old.reason!==reason || old.state!==item.state)){
          const now=new Date().toISOString();
          this.store.records.coordinationProgress.recordResolvedNotice(old.notice_id, old.session_id, now);
          this.store.records.coordinationProgress.pruneResolvedNotices();
          this.publishAttention(old.session_id,{id:old.notice_id,sessionId:old.session_id,resolved:true,occurredAt:now,title:"",body:""});
        }
        if (!needsAttention) {
          if(old)this.store.records.coordinationProgress.clearAttention(owner);
          continue;
        }
        const id='child-attention:'+randomUUID(),now=new Date().toISOString();
        const changed = this.store.records.coordinationProgress.recordAttention({
          ownerId: owner,
          sessionId: session.id,
          reason,
          state: item.state,
          noticeId: id,
          title: item.title,
          occurredAt: now
        });
        if(changed)this.publishAttention(session.id,{id,sessionId:session.id,title:item.title,body:reason,occurredAt:now});
      }
    }
    let preparedChanged=false;
    for (const [fact, prepared] of projected) {
      // Keep the receipt identity private to the cached assignment. A child can
      // be used again while its previous delivery is still in the inventory.
      const data = JSON.stringify(prepared.phase === 'delivery' && fact.deliveryOperationId && !fact.deliveryVerified
        ? { ...prepared, deliveryOperationId: fact.deliveryOperationId } : prepared);
      if (data === fact.preparedState) continue;
      this.store.records.coordinationProgress.updateAssignment(data, fact.failedCreationWorkerSessionId ? null : fact.workerSessionId, batchId, fact.assignmentId);
      preparedChanged = true;
    }
    for (const id of groups) this.refreshGroup(id, preparedChanged ? {} : { batchId, facts });
    const requestId = /^coordination:(request:[^:]+):\d+$/.exec(batch.source_turn_id)?.[1];
    const reply = !grouped && this.replyAnchor(session.id,batch.source_session_id,requestId,batch.source_turn_id);
    if (reply) snapshot.replyItemId=reply.id;
    if(batch.snapshot_json===JSON.stringify(snapshot)){
      if (grouped || !snapshot.total) this.removeBatchCard(session.id,batch);
      if (preparedChanged) {
        this.store.scheduleSave();
        this.onChanged?.(batch.parent_worker_session_id);
      }
      return snapshot;
    }
    snapshot.revision++;
    this.invalidateRequestMessage(session.id,batch.source_session_id,requestId);
    this.store.runInTransaction(()=>{
      this.store.records.coordinationProgress.updateSnapshot(snapshot.revision, JSON.stringify(snapshot), batchId);
      const text=['子任务进展',...snapshot.items.map(item=>`${item.title} · ${item.state}${item.summary?'：'+item.summary:''}`),snapshot.focus,snapshot.decision].filter(Boolean).join('\n');
      const item={id:`coordination-progress:${batchId}`,turnId:reply?.turn_id??`coordination-progress:${batchId}`,bindingId:reply?.binding_id,type:'coordinationProgress',title:'子任务进展',text,
        presentationRole:'system_event',status:'completed',turnStatus:'completed',createdAt:reply ? new Date(Date.parse(reply.created_at)+1).toISOString() : batch.created_at,coordinationProgress:snapshot};
      if(snapshot.total>0&&!grouped)this.store.upsertTimelineItemProjection(session.id,{...item,rawMetadataJSON:JSON.stringify(item)});
    });
    const stage=snapshot.total>0&&snapshot.counts.accepted===snapshot.total?'accepted'
      :snapshot.total>0&&snapshot.counts.delivered+snapshot.counts.accepted===snapshot.total?'delivered':null;
    if(stage && !grouped)this.milestone(batchId,stage,snapshot.reclamationRequested?'本批子任务已回收。':stage==='accepted'?'本批子任务已有验收依据；父任务整体状态以集成验收为准。':'本批子任务已交付，可以安排整体集成验证；交付不代表整体验收通过。');
    if(grouped||!snapshot.total)this.removeBatchCard(session.id,batch);
    this.store.touchSessionProjectionDependency?.(session.id);this.store.scheduleSave();this.onChanged?.(batch.parent_worker_session_id);return snapshot;
  }
  refreshGroup(planId,{readOnly=false,all=false,batchId=null,facts=null}={}){
    if(!this.checklists)return null;
    const repository=this.checklists.repository,row=this.store.records.coordinationProgress.planTask(planId);
    const plan=row&&this.checklists.read(row.worker_session_id,{planId});if(!plan)return null;
    const route=this.store.getLogicalSession(plan.logicalSessionId);if(!route?.legacySessionId)return null;
    const dispatchIds=[...new Set(plan.steps.map(s=>s.assignment?.dispatchId).filter(Boolean))];
    const batches=this.store.records.coordinationProgress.planBatches(planId, JSON.stringify(dispatchIds));
    const latest=new Map(),byDispatch=new Map();
    for(const batch of batches)for(const fact of batch.batch_id === batchId && facts ? facts : this.facts(batch)){
      if(fact.dispatchId)byDispatch.set(fact.dispatchId,fact);
      const key=fact.failedCreationWorkerSessionId ? fact.assignmentId : fact.workerSessionId??fact.assignmentId, previous=latest.get(key);
      if (!previous || (previous.dispatchedAt??'') <= (fact.dispatchedAt??'')) latest.set(key,fact);
    }
    const assignments=new Map(),waits=new Map(repository.waits(planId).map(w=>[w.stepId,w]));
    const childStates=new Map();
    const objectives=new Map();
    for(const step of plan.steps) {
      const id=step.assignment?.dispatchId;
      if(id) objectives.set(id,objectives.has(id)?null:step.text);
    }
    for(const step of plan.steps)if(step.assignment){
      const resolved=this.checklists.resolveAssignment(plan.workerSessionId,step.assignment);
      const id=resolved.workerSessionId??step.assignment.dispatchId??step.stepId;
      const fact=step.assignment.dispatchId?byDispatch.get(step.assignment.dispatchId):latest.get(id);
      const existing=assignments.get(id);
      if(existing && (existing.dispatchedAt??'')>(fact?.dispatchedAt??''))continue;
      const key=step.assignment.dispatchId??id;
      if (!childStates.has(key)) {
        const childRuntime=resolved.workerSessionId&&(!step.assignment.dispatchId||fact?.operationId)
          ?this.store.records.coordinationProgress.planRuntime(resolved.workerSessionId,fact?.operationId??null):null;
        const childOperation=childRuntime?.operation_id&&this.store.getAgentTask(childRuntime.operation_id);
        childStates.set(key,{childRuntime,childOperation});
      }
      const {childRuntime,childOperation}=childStates.get(key);
      const wait=waits.get(step.stepId);
      const held=step.status!=='completed'&&manualChildHold(this.store,resolved.workerSessionId);
      const liveOperation=childRuntime?.state==='running' && ['queued','running'].includes(childOperation?.status);
      let continuationState=childRuntime?.state ?? (wait && wait.kind!=='decision' ? 'waiting_dependency' : null);
      if (held) continuationState='paused_user';
      else if (liveOperation) continuationState=childOperation.status;
      else if (step.status==='blocked') continuationState='needs_attention';
      const fallback={assignmentId:step.stepId,workerSessionId:resolved.workerSessionId,sessionId:resolved.sessionId,title:resolved.title==='关联任务不可用'?step.text:resolved.title,
        dispatchState:step.status==='blocked'?'blocked':step.status==='completed'?'completed':normalizedExecutionStatus(resolved.status)??'queued',summary:step.reason??'',reason:step.reason??'',updatedAt:plan.updatedAt,
        deliveryVerified:false,acceptanceVerified:false};
      const objective=objectives.get(step.assignment.dispatchId);
      assignments.set(id,{...fallback,...fact,...(objective ? {title:objective.slice(0,1000)} : {}),...(liveOperation?{dispatchState:childOperation.status,executionState:childOperation.status,operationStatus:childOperation.status,inconsistent:false,reason:''}:{}),continuationState,...(held?{reason:MANUAL_CHILD_STOP_MESSAGE}:!liveOperation && step.status==='blocked' && step.reason?{reason:step.reason}:{}),assignmentId:assignments.get(id)?.assignmentId??step.stepId});
    }
    if(!assignments.size)return null;
    const runtime=repository.runtime(planId),report=this.store.records.coordinationProgress.summaryReport(plan.logicalSessionId, `summary-plan:${planId}`);
    const id=`coordination-progress:${planId}`,old=this.store.getSessionItem(route.legacySessionId,id)?.coordinationProgress;
    const nextStep=plan.steps.find(step=>(runtime?.nextStepIds??[]).includes(step.stepId));
    const snapshot={...projectCoordinationProgress({batchId:planId,parentSessionId:plan.logicalSessionId,revision:old?.revision??0,updatedAt:plan.updatedAt,
      assignments:[...assignments.values()],focus:nextStep?.text??(runtime?.state==='completed'?'全部事项已完成':'继续推进未完成事项'),decision:''}),
      groupId:planId,planId,overallState:runtime?.state??'idle',nextAction:nextStep?.text??runtime?.reason??'',finalized:runtime?.finalized===true,
      reportMessageId:report?.report_id??null,summary:report?.body?.slice(0,240)??'',pendingDecisionIds:this.decisions?.pending(plan.logicalSessionId,planId).map(d=>d.id)??[]};
    const reply = this.replyAnchor(route.legacySessionId, plan.logicalSessionId, plan.originRequestId, plan.anchorTurnId, plan.anchorBindingId);
    if (reply) snapshot.replyItemId=reply.id;
    if(readOnly)return all?{...snapshot,items:[...assignments.values()].map(projectCoordinationAssignment),hasMore:false}:snapshot;
    if(JSON.stringify({...old,updatedAt:null})===JSON.stringify({...snapshot,updatedAt:null}))return old;
    snapshot.revision=(old?.revision??0)+1;
    const item={id,turnId:reply?.turn_id??id,bindingId:reply?.binding_id,type:'coordinationProgress',title:'任务进展',text:`任务进展 ${plan.completedCount}/${plan.steps.length}`,status:'completed',turnStatus:'completed',createdAt:reply ? new Date(Date.parse(reply.created_at)+1).toISOString() : plan.createdAt,
      presentationRole:'system_event',coordinationProgress:snapshot};
    this.store.upsertTimelineItemProjection(route.legacySessionId,{...item,rawMetadataJSON:JSON.stringify(item)});
    this.store.touchSessionProjectionDependency?.(route.legacySessionId);this.store.scheduleSave();this.onChanged?.(plan.workerSessionId);return snapshot;
  }
  milestone(batchId,key,text){
    const planId=this.checklists?.repository.planForBatch(batchId);
    if(planId){this.refreshGroup(planId);return true;}
    const batch=this.batch(batchId),seen=JSON.parse(batch.milestones_json??'[]');if(seen.includes(key))return false;
    const route=this.store.getLogicalSession(batch.source_session_id);if(!route)return false;
    // Delivery is already represented by the batch card counts. Do not append
    // an assistant utterance or wake a Session for this presentation transition.
    if (key === 'delivered' || key === 'accepted') {
      this.store.records.coordinationProgress.updateMilestones(JSON.stringify([...seen, key]), batchId);
      this.store.scheduleSave();
      return true;
    }
    let item;
    this.store.runInTransaction(()=>{
      item={id:`coordination-summary:${batchId}:${seen.length}`,turnId:`coordination-summary:${batchId}:${seen.length}`,
        type:'agentMessage',presentationRole:'final_answer',title:'子任务阶段总结',text,status:'completed',turnStatus:'completed',createdAt:new Date().toISOString(),
        rawMetadataJSON:JSON.stringify({progressBatchId:batchId,coordinationEvent:{kind:key.startsWith('decision:')?'decision':'summary',batchId}})};
      this.store.upsertTimelineItemProjection(route.legacySessionId,item);
      this.store.records.coordinationProgress.updateMilestones(JSON.stringify([...new Set([...seen.filter(value=>value==='accepted'||value==='delivered'),...seen.filter(value=>value!=='accepted'&&value!=='delivered').slice(-97),key])]), batchId);
    });this.publishMilestone?.(route.legacySessionId,item);return true;
  }
  annotate(batchId,{updates=[],focus='',decision='',reportDispatchIds=null}={}){
    const batch=this.batch(batchId);if(!batch)fail();
    this.store.runInTransaction(()=>{
      const ids=reportDispatchIds ? JSON.stringify(reportDispatchIds) : null;
      for(const update of updates){
        this.store.records.coordinationProgress.setAssignmentSummary(String(update.summary).slice(0,240), batchId, update.workerSessionId, ids);
      }
      this.store.records.coordinationProgress.updateFocus(focus.slice(0,500), decision.slice(0,500), batchId);
    });return this.refresh(batchId);
  }
  correlateReports(dispatchId,reportMessageId){
    this.store.records.coordinationProgress.setReportMessage(reportMessageId, dispatchId);this.scheduleDispatch(dispatchId);
  }
  scheduleWorkerSession(workerSessionId){for(const row of this.store.records.coordinationProgress.relatedBatches(workerSessionId))this.schedule(row.batch_id);}
  adoptManualWorkerSession(workerSessionId){
    const task=this.store.getWorkerSession(workerSessionId);if(!task?.parent_logical_session_id)return;
    const origin=this.store.getWorkerSessionCreationOrigin?.(workerSessionId);
    if(origin?.operationId?.startsWith('coordination:dispatch:'))return;
    if(this.store.records.coordinationProgress.taskAssigned(workerSessionId))return;
    const parent=this.store.getWorkerSession(task.parent_logical_session_id),route=parent?.legacy_session_id&&this.store.getLogicalSessionByLegacySessionId(parent.legacy_session_id);
    const session=route&&this.store.getSession(route.legacySessionId);if(!session||session.archived||parent.project_id!==task.project_id)return;
    const sourceTurnId=origin?.creationContextMessageId??session.external?.activeTurnId??`manual:${workerSessionId}`;
    const batch=this.ensure({parent,logicalSessionId:route.logicalSessionId},sourceTurnId);
    this.store.records.coordinationProgress.attachWorkerSession(batch.batch_id, workerSessionId, workerSessionId, task.created_at);
    this.schedule(batch.batch_id);
  }
  reportDispatches(source){
    if(source?.type!=='mailbox_event'||!['parent_report','shadow_report'].includes(source.coordinationPurpose))return null;
    return source.mailboxMessageId
      ? this.store.records.coordinationProgress.dispatchesForReport(source.mailboxMessageId).map(row=>row.dispatch_id)
      : typeof source.coordinationDispatchId==='string'?[source.coordinationDispatchId]:[];
  }
  resolveHostBatch({ownerId, workerSessionId, source, request}) {
    const candidates = new Set();
    const reported = this.reportBatch(source, ownerId);
    const reportIds=this.reportDispatches(source);
    if(reportIds?.length) {
      for(const id of reportIds){const row=this.store.records.coordinationProgress.scopedBatch(id, workerSessionId);if(row?.progress_batch_id)candidates.add(row.progress_batch_id);}
    } else if (reported) candidates.add(reported);
    if (source?.coordinationPurpose === "shadow_requirement" && source.coordinationDispatchId) {
      const row=this.store.records.coordinationProgress.scopedBatch(source.coordinationDispatchId, workerSessionId);
      if(row?.progress_batch_id)candidates.add(row.progress_batch_id);
    }
    if (request?.related_request_id && request.relation === "supplement") {
      for(const row of this.store.records.coordinationProgress.ownerBatches(request.related_request_id, ownerId, workerSessionId))
        if(row.progress_batch_id)candidates.add(row.progress_batch_id);
    }
    const valid=[...candidates].filter(id=>{const b=this.batch(id);return b?.parent_worker_session_id===workerSessionId && b.source_session_id===ownerId;});
    // Multiple batches retain separate progress; never guess or block execution.
    return valid.length===1 ? valid[0] : null;
  }
  annotateHostReports(source,ownerId,workerSessionId,content) {
    const ids=this.reportDispatches(source);if(!ids?.length)return;
    const batches=new Set(ids.map(id=>this.store.records.coordinationProgress.scopedBatch(id, workerSessionId)?.progress_batch_id).filter(Boolean));
    for(const id of batches){const batch=this.batch(id);if(batch?.source_session_id===ownerId)this.annotate(id,{...content,reportDispatchIds:ids});}
  }
  reportBatch(source,parentSessionId){
    if(source?.type==='mailbox_event' && ['parent_report','shadow_report'].includes(source.coordinationPurpose) && typeof source.coordinationDispatchId==='string'){
      const row=this.store.records.coordinationProgress.dispatchSource(source.coordinationDispatchId);
      return row?.source_session_id===parentSessionId?row.progress_batch_id??null:null;
    }
    if(source?.type==='session_channel' && source.senderSessionId){
      const route=this.store.getLogicalSession(source.senderSessionId),sender=route&&this.store.getSession(route.legacySessionId);
      if(!sender?.workerSessionId)return null;
      const child=this.store.getWorkerSession(sender.workerSessionId);
      const row=this.store.records.coordinationProgress.batchForPlan(parentSessionId, child?.id??'');
      return row && row.parent_worker_session_id===child?.parent_logical_session_id ? row.batch_id:null;
    }
    return null;
  }
  report(sessionId,batchId,assignmentId,offset=0){
    if(!Number.isInteger(offset)||offset<0||offset>1000000)fail();
    const records=this.store.records.coordinationProgress;
    const route=this.store.getLogicalSession(sessionId)??this.store.getLogicalSessionByLegacySessionId(sessionId);
    if(!route || route.archived || route.deletedAt)fail();
    let message;
    if(this.checklists && records.knownPlan(batchId)){
      const plan=records.planOwner(batchId);
      if(plan?.owner_session_id!==route.logicalSessionId)fail();
      const snapshot=this.refreshGroup(batchId,{readOnly:true,all:true});
      const item=snapshot?.items.find(value=>value.assignmentId===assignmentId);
      if(!item)fail();
      if(!item.reportMessageId){
        const row=records.summaryBody(route.logicalSessionId, `summary-plan:${batchId}`);
        return {text:offset===0?row?.body??'暂无汇总报告':'',nextOffset:null};
      }
      message=records.storedReport(item.reportMessageId,item.workerSessionId);
    } else {
      this.assertBatchOwner(route,batchId);
      if(assignmentId?.startsWith('child-result:')){
        message=records.childResult(route.legacySessionId,batchId,assignmentId);
      } else {
        const row=records.reportMessages(batchId,assignmentId);
        if(!row?.report_message_id)fail();
        message=records.storedReport(row.report_message_id,row.worker_session_id);
      }
    }
    if(!message)fail();
    const chunk=this.store.readContextMessageChunk(message.session_id,message.id,offset,1600);if(!chunk)fail();
    const next=offset+Array.from(chunk.text).length;
    return {text:chunk.text,nextOffset:next<chunk.totalCharacters?next:null};
  }
  assertBatchOwner(route,batchId){
    const batch=this.batch(batchId);if(!batch||batch.source_session_id!==route?.logicalSessionId||route.archived)fail();
    const session=this.store.getSession(route.legacySessionId);if(!session||session.archived||session.deletedAt||session.workerSessionId!==batch.parent_worker_session_id)fail();
    return batch;
  }
  page(sessionId,batchId,offset=0){
    const route=this.store.getLogicalSession(sessionId)??this.store.getLogicalSessionByLegacySessionId(sessionId);
    const plan=this.checklists&&this.store.records.coordinationProgress.planOwner(batchId);
    if(plan){if(plan.owner_session_id!==route?.logicalSessionId||route.archived)fail();
      if(!Number.isInteger(offset)||offset<0)fail();
      const snapshot=this.refreshGroup(batchId,{readOnly:true,all:true});const items=snapshot?.items??[];
      return {items:items.slice(offset,offset+20),nextOffset:offset+20<items.length?offset+20:null};}
    const batch=this.assertBatchOwner(route,batchId);
    if(!Number.isInteger(offset)||offset<0||offset>10000)fail();
    // Bounded persisted authority rows, not conversation-history scans.
    let excluded=null;
    if(this.checklists){
      const ids=this.store.records.coordinationProgress.batchDispatches(batchId).map(d=>({dispatchId:d.dispatch_id}));
      const {covered,remaining}=this.groupedFacts(batch,ids);
      if (covered.size && remaining.length) excluded=JSON.stringify([...covered]);
    }
    const rows=this.facts(batch,offset,excluded).map(projectCoordinationAssignment);
    return {items:rows.slice(0,20),nextOffset:rows.length>20?offset+20:null};
  }
}
