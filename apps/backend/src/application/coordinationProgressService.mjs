import { randomUUID } from 'node:crypto';
import { projectCoordinationAssignment, projectCoordinationProgress } from './coordinationProgressProjection.mjs';
import { manualChildHold, MANUAL_CHILD_STOP, MANUAL_CHILD_STOP_MESSAGE } from './manualChildStop.mjs';
import { repairDispatchResponse } from './coordinationDispatchResponse.mjs';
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
  batch(id){return this.store.selectOne('SELECT * FROM coordination_progress_batches WHERE batch_id=?',[id]);}
  latest(parentTaskId){
    const current=this.checklists?.read(parentTaskId);
    const grouped=current&&this.refreshGroup(current.planId,{readOnly:true});
    if(grouped)return grouped;
    const row=this.store.selectOne('SELECT snapshot_json FROM coordination_progress_batches WHERE parent_task_id=? AND snapshot_json IS NOT NULL ORDER BY created_at DESC,batch_id DESC LIMIT 1',[parentTaskId]);const snapshot=row?JSON.parse(row.snapshot_json):null;return snapshot?.total>0?snapshot:null;}
  ensure(scope,sourceTurnId,batchId=null){
    if(batchId){const old=this.batch(batchId);if(!old||old.parent_task_id!==scope.parent.id||old.source_session_id!==scope.logicalSessionId)fail();return old;}
    const old=this.store.selectOne('SELECT * FROM coordination_progress_batches WHERE source_session_id=? AND source_turn_id=?',[scope.logicalSessionId,sourceTurnId]);
    if(old)return old;
    const id=`progress:${randomUUID()}`,now=new Date().toISOString();
    this.store.db.run('INSERT INTO coordination_progress_batches(batch_id,parent_task_id,source_session_id,source_turn_id,created_at) VALUES(?,?,?,?,?)',[id,scope.parent.id,scope.logicalSessionId,sourceTurnId,now]);
    return this.batch(id);
  }
  attach(batch,row){
    // One assignment per child in a batch; pending creations use their durable dispatch identity.
    const assignmentId=row.target_task_id ?? row.dispatch_id;
    const old=row.target_task_id && this.store.selectOne('SELECT a.assignment_id FROM coordination_progress_assignments a LEFT JOIN task_coordination_dispatches d ON d.dispatch_id=a.dispatch_id WHERE a.batch_id=? AND (a.task_id=? OR d.target_task_id=?)',[batch.batch_id,row.target_task_id,row.target_task_id]);
    this.store.db.run(`INSERT INTO coordination_progress_assignments(batch_id,assignment_id,dispatch_id,task_id,created_at)
      VALUES(?,?,?,?,?) ON CONFLICT(batch_id,assignment_id) DO UPDATE SET
      summary=CASE WHEN dispatch_id<>excluded.dispatch_id THEN '' ELSE summary END,
      report_message_id=CASE WHEN dispatch_id<>excluded.dispatch_id THEN NULL ELSE report_message_id END,dispatch_id=excluded.dispatch_id`,[batch.batch_id,old?.assignment_id??assignmentId,row.dispatch_id,row.target_task_id,batch.created_at]);
    this.store.db.run('UPDATE task_coordination_dispatches SET progress_batch_id=COALESCE(progress_batch_id,?),source_turn_id=COALESCE(source_turn_id,?) WHERE dispatch_id=?',[batch.batch_id,batch.source_turn_id,row.dispatch_id]);
    this.schedule(batch.batch_id);
  }
  scheduleDispatch(id){for(const row of this.store.selectAll('SELECT batch_id FROM coordination_progress_assignments WHERE dispatch_id=?',[id]))this.schedule(row.batch_id);}
  schedule(batchId){if(this.pending.has(batchId))return;this.pending.add(batchId);setImmediate(()=>{this.pending.delete(batchId);if(!this.store.db)return;try{this.refresh(batchId);}catch(error){console.warn('[coordination-progress]',error.code??error.message);}});}
  facts(batch,offset=null){
    return this.store.selectAll(`SELECT a.*,charge.status AS verification_status,charge.created_at AS verification_at,json_extract(d.request_json,'$.action') AS request_action,cr.completed_at AS reclaimed_at,cr.dispatch_id AS reclaimed_dispatch,op.status AS mailbox_project_status,
      json_extract(d.request_json,'$.closeoutMode') AS review_mode,
      json_extract(report.authorization_json,'$.purpose') AS report_purpose,report.disposition AS report_disposition,
      review_turn.execution_status AS review_status,op.updated_at AS mailbox_updated_at,op.last_error AS mailbox_error,failed_task.id AS failed_task_id,cleanup.state AS cleanup_state,cleanup.error_message AS cleanup_error,d.status AS dispatch_state,d.created_at AS dispatched_at,d.target_task_id,d.error_message,d.error_code,d.operation_id,d.updated_at,d.runtime_json,
      t.title,t.current_session_id,t.lifecycle_state,t.deletion_status,s.status AS session_status,
      CASE WHEN t.deletion_status='deleted' OR delivery.state='completed' THEN (
        SELECT json_group_array(json_object('artifactId',p.artifact_id,'title',file.title,'version',p.version,'contentHash',p.content_hash))
        FROM artifact_consumer_pins p JOIN artifacts file ON file.artifact_id=p.artifact_id AND file.status!='revoked'
        WHERE p.kind='delivery' AND p.source_part=t.id AND p.source_id=t.parent_task_id) END AS files_json,
      json_extract(d.request_json,'$.creation.title') AS requested_title,
      delivery.operation_id AS delivery_id,delivery.state AS delivery_state,delivery.phase AS delivery_phase,delivery.error_code AS delivery_error_code,delivery.error_message AS delivery_error,delivery.updated_at AS delivery_updated_at,
      json_extract(mm.authorization_json,'$.purpose') AS mailbox_purpose,
      r.updated_at AS reclamation_updated_at,CASE WHEN cr.phase='completed' THEN NULL WHEN cr.phase='purge' THEN 'purge' WHEN cr.task_id IS NOT NULL THEN 'delivery' ELSE r.phase END AS reclamation_phase,
      CASE WHEN cr.task_id IS NOT NULL THEN cr.error_message ELSE r.last_error END AS reclamation_error,
      CASE WHEN d.operation_id IS NULL AND (json_extract(mm.authorization_json,'$.purpose')='shadow_requirement'
        OR json_extract(d.runtime_json,'$.managementExecutorSessionId') IS NOT NULL OR d.error_code='SHADOW_REVIEW_PENDING')
        THEN (SELECT op.status FROM agent_operations op WHERE op.session_id=t.current_session_id ORDER BY op.created_at DESC,op.rowid DESC LIMIT 1) ELSE NULL END AS latest_execution_status
      FROM coordination_progress_assignments a LEFT JOIN task_coordination_dispatches d ON d.dispatch_id=a.dispatch_id
      LEFT JOIN tasks failed_task ON failed_task.rowid=(SELECT ft.rowid FROM tasks ft
        WHERE d.status='failed' AND d.target_task_id IS NULL AND ft.created_by_session_id=d.source_session_id
        AND ft.parent_task_id=d.parent_task_id AND ft.creation_state='failed'
        AND ft.idempotency_key IN ('coordination:'||d.dispatch_id,'coordination:'||d.dispatch_id||':'||json_extract(d.request_json,'$.retryStartupOperationId'),
          (SELECT prev.idempotency_key FROM project_session_startup_operations so JOIN tasks prev ON prev.id=so.task_id
           WHERE so.startup_operation_id=json_extract(d.request_json,'$.retryStartupOperationId')))
        ORDER BY ft.rowid DESC LIMIT 1)
      LEFT JOIN task_deletion_operations cleanup ON cleanup.rowid=(SELECT cd.rowid FROM task_deletion_operations cd
        WHERE cd.task_id=failed_task.id ORDER BY cd.rowid DESC LIMIT 1)
      LEFT JOIN verification_budget_charges charge ON charge.rowid=(
        SELECT c.rowid FROM verification_budget_charges c WHERE c.operation_id IN (
          SELECT d.operation_id UNION ALL
          SELECT continuation.task_id FROM agent_operations continuation
          -- Operation IDs in JSON are strings. Remove the column affinity so SQLite
          -- can seek the existing JSON expression index for each assignment.
          WHERE COALESCE(json_extract(continuation.source_json,'$.checklistContinuation.sourceOperationId'),
                         json_extract(continuation.source_json,'$.verificationContinuation.sourceOperationId'))=+d.operation_id
        ) AND (c.executor_task_id IS NULL OR c.executor_task_id=d.target_task_id)
        ORDER BY c.created_at DESC,c.rowid DESC LIMIT 1)
      LEFT JOIN task_presentation t ON t.id=COALESCE(d.target_task_id,a.task_id) LEFT JOIN sessions s ON s.id=t.current_session_id LEFT JOIN coordination_shadow_reclamation r ON r.task_id=t.id
      LEFT JOIN child_reclamation_receipts cr ON cr.task_id=t.id
      LEFT JOIN session_mailbox_messages mm ON mm.message_id=d.mailbox_message_id AND cr.task_id IS NULL
      LEFT JOIN session_mailbox_messages report ON report.message_id=d.report_message_id
      LEFT JOIN session_turns review_turn ON review_turn.session_id=report.adopted_provider_session_id
        AND review_turn.binding_id=report.adopted_binding_id AND review_turn.turn_id=report.adopted_turn_id
      LEFT JOIN agent_operations op ON op.task_id=mm.operation_id
      LEFT JOIN child_task_delivery_operations delivery ON delivery.rowid=(SELECT recent.rowid FROM child_task_delivery_operations recent
        WHERE recent.child_task_id=COALESCE(d.target_task_id,a.task_id) AND (recent.created_at>=COALESCE(d.created_at,a.created_at) OR json_extract(d.request_json,'$.action')='request_reclamation'
          OR recent.operation_id=cr.operation_id)
        ORDER BY recent.created_at DESC,recent.rowid DESC LIMIT 1)
      WHERE a.batch_id=? AND (cr.completed_at IS NOT NULL OR json_extract(d.request_json,'$.action')='request_reclamation' OR json_extract(a.state_json,'$.reclamationRequested')=1 OR COALESCE(d.target_task_id,a.task_id) IS NULL OR (t.id IS NOT NULL AND t.lifecycle_state<>'done' AND COALESCE(t.archived,0)=0) OR ((t.deletion_status='deleted' OR delivery.state='completed') AND EXISTS (SELECT 1 FROM artifact_consumer_pins p WHERE p.kind='delivery' AND p.source_part=t.id AND p.source_id=t.parent_task_id))) ORDER BY a.assignment_id LIMIT ? OFFSET ?`,[batch.batch_id,offset===null?10001:21,offset??0]).map(row=>({
      reclamationRequested:Boolean(row.reclaimed_dispatch && row.reclaimed_dispatch===row.dispatch_id)||row.request_action==='request_reclamation'||JSON.parse(row.state_json||'{}')?.reclamationRequested===true,
      reviewStatus:row.review_mode==='model_review' && row.report_purpose==='shadow_report'
        ? row.report_disposition==='pending' ? 'queued' : row.review_status==='running' ? 'reviewing' : null : null,
      reclaimed:row.deletion_status==='deleted' && !row.reclamation_phase,
      dispatchId:row.dispatch_id,dispatchedAt:row.dispatched_at,verificationAt:row.verification_at,verificationStatus:row.verification_status,mailboxFailed:row.mailbox_project_status==='failed',
      mailboxWorkStatus:row.mailbox_project_status,
      attentionOwner:row.delivery_id??row.dispatch_id??row.assignment_id,preparedState:row.state_json,assignmentId:row.assignment_id,failedCreationTaskId:row.failed_task_id,taskId:row.target_task_id??row.task_id??row.failed_task_id,sessionId:row.current_session_id,
      title:row.title || row.requested_title || JSON.parse(row.state_json || '{}')?.title || '准备子任务',
      ...(row.files_json && row.files_json !== '[]' ? {deliverables: JSON.parse(row.files_json)} : {}),
      phase:row.reclamation_phase==='purge'||row.delivery_phase==='cleanup' ? 'reclamation'
        : row.delivery_phase||row.reclamation_phase==='delivery' ? 'delivery'
        : row.error_code==='SHADOW_REVIEW_PENDING'||(!row.operation_id&&row.mailbox_purpose==='shadow_requirement')||(row.runtime_json&&JSON.parse(row.runtime_json).managementExecutorSessionId&&!row.operation_id) ? 'shadow'
        : !row.target_task_id ? 'preparation' : !row.operation_id ? 'dispatch' : 'execution',
      previousExecutionStatus:row.latest_execution_status??null,
      deliveryState:row.delivery_state,deliveryErrorCode:row.delivery_error_code,reclamationError:row.reclamation_error,
      dispatchState:row.dispatch_state??(row.lifecycle_state==='done'?'completed':row.session_status),
      executionState:row.session_status,waitingInput:row.session_status==='blocked' && (!row.dispatch_state || row.dispatch_state==='running'),
      continuationState:row.error_code===MANUAL_CHILD_STOP&&manualChildHold(this.store,row.target_task_id??row.task_id)?'paused_user':null,
      inconsistent:row.dispatch_state==='running' && ['complete','completed','failed','cancelled'].includes(row.session_status),
      deliveryVerified:Boolean(row.reclaimed_at)||row.delivery_state==='completed'||(row.deletion_status==='deleted' && row.files_json!=='[]' && !!row.files_json),acceptanceVerified:row.delivery_state==='completed'&&row.lifecycle_state==='done',
      summary:row.summary,reason:(row.mailbox_project_status==='failed' ? row.mailbox_error : null)??row.delivery_error??row.reclamation_error??(row.dispatch_state==='failed' && !row.target_task_id && !row.operation_id
        ? preparationFailureReason(row)
        : ['completed','queued','running'].includes(row.dispatch_state)?'':row.error_message??''),
      reportMessageId:row.report_message_id,updatedAt:[row.verification_at,row.delivery_updated_at,row.reclamation_updated_at,row.mailbox_updated_at,row.updated_at,row.created_at].filter(Boolean).sort().at(-1)
    }));
  }
  removeBatchCard(sessionId,batch) {
    const id = `coordination-progress:${batch.batch_id}`;
    if (!this.store.removeItem(sessionId,id)) return false;
    const requestId = /^coordination:(request:[^:]+):\d+$/.exec(batch.source_turn_id)?.[1];
    const request = requestId && this.store.selectOne(`SELECT r.* FROM coordination_requests r
      JOIN session_items i ON i.session_id=? AND i.id=r.message_id AND i.type='userMessage'
      WHERE r.request_id=? AND r.main_session_id=? AND r.response_item_id=? AND r.status='completed'`,
    [sessionId,requestId,batch.source_session_id,id]);
    if (request) repairDispatchResponse(this.store,sessionId,request,batch.batch_id,JSON.parse(request.dispatch_json));
    return true;
  }
  invalidateRequestMessage(sessionId, ownerId, requestId) {
    if (!requestId) return;
    // The session_items update trigger adds this exact message to the incremental
    // timeline feed. Its displayed handlers are projected on read.
    this.store.db.run(`UPDATE session_items SET status=status WHERE session_id=? AND type='userMessage'
      AND id=(SELECT message_id FROM coordination_requests WHERE main_session_id=? AND request_id=?)`,
    [sessionId, ownerId, requestId]);
    if (this.store.db.getRowsModified()) this.store.notifyTimelineDirty(sessionId);
  }
  replyAnchor(sessionId, ownerId, requestId, turnId, bindingId=null) {
    if (requestId) return this.store.selectOne(`SELECT i.id,i.turn_id,i.created_at,i.binding_id
      FROM coordination_requests r JOIN session_items i ON i.session_id=? AND i.id=r.response_item_id
      WHERE r.request_id=? AND r.main_session_id=? AND i.type='agentMessage'`,[sessionId,requestId,ownerId]);
    return this.store.selectOne(`SELECT id,turn_id,created_at,binding_id FROM session_items
      WHERE session_id=? AND turn_id=? AND (? IS NULL OR binding_id=?) AND type='agentMessage' AND presentation_role='final_answer'
      ORDER BY created_at DESC LIMIT 1`,[sessionId,turnId,bindingId,bindingId]);
  }
  refresh(batchId){
    const batch=this.batch(batchId);if(!batch)return null;
    const route=this.store.getLogicalSession(batch.source_session_id),session=route&&this.store.getSession(route.legacySessionId);
    if(!session||session.archived||session.deletedAt||session.taskId!==batch.parent_task_id)return null;
    const facts=this.facts(batch);
    const updatedAt=facts.reduce((value,row)=>row.updatedAt>value?row.updatedAt:value,batch.created_at);
    const snapshot=projectCoordinationProgress({batchId,parentSessionId:batch.source_session_id,revision:batch.revision,updatedAt,assignments:facts,focus:batch.focus,decision:batch.decision});
    if(this.publishAttention) {
      for(const fact of facts) {
        const item=projectCoordinationAssignment(fact);
        const previous=JSON.parse(fact.preparedState||'{}');
        if(previous.state===item.state && previous.reason===item.reason)continue;
        const owner=fact.attentionOwner;
        const old=this.store.selectOne('SELECT notice_id,session_id,reason,state FROM child_progress_attention WHERE owner_id=?',[owner]);
        const needsAttention=['blocked','needs_attention','waiting_input'].includes(item.state);
        const reason=item.reason || (item.state==='waiting_input'?'子会话等待补充输入。':'请打开子任务查看当前阻塞。');
        if(old && (!needsAttention || old.reason!==reason || old.state!==item.state)){
          const now=new Date().toISOString();
          this.store.db.run('INSERT OR IGNORE INTO child_progress_resolved_notices VALUES(?,?,?)',[old.notice_id,old.session_id,now]);
          this.store.db.run("DELETE FROM child_progress_resolved_notices WHERE resolved_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-30 days')");
          this.publishAttention(old.session_id,{id:old.notice_id,sessionId:old.session_id,resolved:true,occurredAt:now,title:"",body:""});
        }
        if (!needsAttention) {
          if(old)this.store.db.run('DELETE FROM child_progress_attention WHERE owner_id=?',[owner]);
          continue;
        }
        const id='child-attention:'+randomUUID(),now=new Date().toISOString();
        this.store.db.run(`INSERT INTO child_progress_attention(owner_id,session_id,reason,state,notice_id,title,occurred_at)
          VALUES(?,?,?,?,?,?,?) ON CONFLICT(owner_id) DO UPDATE SET session_id=excluded.session_id,reason=excluded.reason,
          state=excluded.state,notice_id=excluded.notice_id,title=excluded.title,occurred_at=excluded.occurred_at
          WHERE reason<>excluded.reason OR state<>excluded.state`,[owner,session.id,reason,item.state,id,item.title,now]);
        if(this.store.db.getRowsModified())this.publishAttention(session.id,{id,sessionId:session.id,title:item.title,body:reason,occurredAt:now});
      }
    }
    let preparedChanged=false;
    for(const fact of facts){const data=JSON.stringify(projectCoordinationAssignment(fact));if(data!==fact.preparedState){
      this.store.db.run('UPDATE coordination_progress_assignments SET state_json=?,task_id=COALESCE(task_id,?) WHERE batch_id=? AND assignment_id=?',[data,fact.failedCreationTaskId ? null : fact.taskId,batchId,fact.assignmentId]);preparedChanged=true;}}
    const planId=facts.some(fact=>fact.reclamationRequested) ? null : this.checklists?.repository.planForBatch(batchId);
    const requestId = /^coordination:(request:[^:]+):\d+$/.exec(batch.source_turn_id)?.[1];
    const reply = !planId && this.replyAnchor(session.id,batch.source_session_id,requestId,batch.source_turn_id);
    if (reply) snapshot.replyItemId=reply.id;
    if(batch.snapshot_json===JSON.stringify(snapshot)){
      if ((planId || !snapshot.total) && this.removeBatchCard(session.id,batch) && planId) this.refreshGroup(planId);
      if (preparedChanged) {
        this.store.scheduleSave();
        this.onChanged?.(batch.parent_task_id);
      }
      return snapshot;
    }
    snapshot.revision++;
    this.invalidateRequestMessage(session.id,batch.source_session_id,requestId);
    this.store.runInTransaction(()=>{
      this.store.db.run('UPDATE coordination_progress_batches SET revision=?,snapshot_json=? WHERE batch_id=?',[snapshot.revision,JSON.stringify(snapshot),batchId]);
      const text=['子任务进展',...snapshot.items.map(item=>`${item.title} · ${item.state}${item.summary?'：'+item.summary:''}`),snapshot.focus,snapshot.decision].filter(Boolean).join('\n');
      const item={id:`coordination-progress:${batchId}`,turnId:reply?.turn_id??`coordination-progress:${batchId}`,bindingId:reply?.binding_id,type:'coordinationProgress',title:'子任务进展',text,
        presentationRole:'system_event',status:'completed',turnStatus:'completed',createdAt:reply ? new Date(Date.parse(reply.created_at)+1).toISOString() : batch.created_at,coordinationProgress:snapshot};
      if(snapshot.total>0&&!planId)this.store.upsertTimelineItemProjection(session.id,{...item,rawMetadataJSON:JSON.stringify(item)});
    });
    const stage=snapshot.total>0&&snapshot.counts.accepted===snapshot.total?'accepted'
      :snapshot.total>0&&snapshot.counts.delivered+snapshot.counts.accepted===snapshot.total?'delivered':null;
    if(stage)this.milestone(batchId,stage,snapshot.reclamationRequested?'本批子任务已回收。':stage==='accepted'?'本批子任务已有验收依据；父任务整体状态以集成验收为准。':'本批子任务已交付，可以安排整体集成验证；交付不代表整体验收通过。');
    if(planId)this.refreshGroup(planId);
    if(planId||!snapshot.total)this.removeBatchCard(session.id,batch);
    this.store.touchSessionProjectionDependency?.(session.id);this.store.scheduleSave();this.onChanged?.(batch.parent_task_id);return snapshot;
  }
  refreshGroup(planId,{readOnly=false,all=false}={}){
    if(!this.checklists)return null;
    const repository=this.checklists.repository,row=this.store.selectOne('SELECT task_id FROM execution_checklist_plans WHERE plan_id=?',[planId]);
    const plan=row&&this.checklists.read(row.task_id,{planId});if(!plan)return null;
    const route=this.store.getLogicalSession(plan.logicalSessionId);if(!route?.legacySessionId)return null;
    const dispatchIds=[...new Set(plan.steps.map(s=>s.assignment?.dispatchId).filter(Boolean))];
    const batches=this.store.selectAll(`SELECT b.* FROM coordination_progress_batches b JOIN execution_plan_batches p ON p.batch_id=b.batch_id WHERE p.plan_id=? AND EXISTS(SELECT 1 FROM coordination_progress_assignments a WHERE a.batch_id=b.batch_id AND a.dispatch_id IN (SELECT value FROM json_each(?))) ORDER BY b.created_at,b.rowid`,[planId,JSON.stringify(dispatchIds)]);
    const latest=new Map();for(const batch of batches)for(const fact of this.facts(batch)){
      const key=fact.failedCreationTaskId ? fact.assignmentId : fact.taskId??fact.assignmentId, previous=latest.get(key);
      if (!previous || (previous.dispatchedAt??'') <= (fact.dispatchedAt??'')) latest.set(key,fact);
    }
    const assignments=new Map(),waits=repository.waits(planId);
    for(const step of plan.steps)if(step.assignment){
      const resolved=this.checklists.resolveAssignment(plan.taskId,step.assignment);
      const id=resolved.taskId??step.stepId,fact=latest.get(id)??latest.get(step.assignment.dispatchId);
      if (fact?.dispatchId && step.assignment.dispatchId && fact.dispatchId!==step.assignment.dispatchId) continue;
      const childRuntime=resolved.taskId&&this.store.selectOne(`SELECT r.* FROM execution_checklist_runtime r JOIN execution_checklist_plans p USING(plan_id)
        WHERE p.task_id=? AND r.enabled=1 AND r.state NOT IN ('completed','cancelled') ORDER BY r.updated_at DESC LIMIT 1`,[resolved.taskId]);
      const childOperation=childRuntime?.operation_id&&this.store.getAgentTask(childRuntime.operation_id);
      const wait=waits.find(w=>w.stepId===step.stepId);
      const held=step.status!=='completed'&&manualChildHold(this.store,resolved.taskId);
      const continuationState=held?'paused_user':step.status==='blocked'?'needs_attention':childRuntime?.state==='running'&&childOperation?.status==='queued'?'queued':childRuntime?.state??(wait&&wait.kind!=='decision'?'waiting_dependency':null);
      const fallback={assignmentId:step.stepId,taskId:resolved.taskId,sessionId:resolved.sessionId,title:resolved.title==='关联任务不可用'?step.text:resolved.title,
        dispatchState:step.status==='blocked'?'blocked':step.status==='completed'?'completed':resolved.status??'queued',summary:step.reason??'',reason:step.reason??'',updatedAt:plan.updatedAt,
        deliveryVerified:false,acceptanceVerified:false};
      assignments.set(id,{...fallback,...fact,...(childOperation&&['queued','running'].includes(childOperation.status)?{dispatchState:childOperation.status,executionState:childOperation.status}:{}),continuationState,...(held?{reason:MANUAL_CHILD_STOP_MESSAGE}:step.status==='blocked' && step.reason?{reason:step.reason}:{}),assignmentId:assignments.get(id)?.assignmentId??step.stepId});
    }
    if(!assignments.size)return null;
    const runtime=repository.runtime(planId),report=this.store.selectOne("SELECT report_id,body FROM coordination_shadow_reports WHERE main_session_id=? AND source_turn_id=?",[plan.logicalSessionId,`summary-plan:${planId}`]);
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
    this.store.touchSessionProjectionDependency?.(route.legacySessionId);this.store.scheduleSave();this.onChanged?.(plan.taskId);return snapshot;
  }
  milestone(batchId,key,text){
    const planId=this.checklists?.repository.planForBatch(batchId);
    if(planId){this.refreshGroup(planId);return true;}
    const batch=this.batch(batchId),seen=JSON.parse(batch.milestones_json??'[]');if(seen.includes(key))return false;
    const route=this.store.getLogicalSession(batch.source_session_id);if(!route)return false;
    // Delivery is already represented by the batch card counts. Do not append
    // an assistant utterance or wake a Session for this presentation transition.
    if (key === 'delivered' || key === 'accepted') {
      this.store.db.run('UPDATE coordination_progress_batches SET milestones_json=? WHERE batch_id=?', [JSON.stringify([...seen, key]), batchId]);
      this.store.scheduleSave();
      return true;
    }
    let item;
    this.store.runInTransaction(()=>{
      item={id:`coordination-summary:${batchId}:${seen.length}`,turnId:`coordination-summary:${batchId}:${seen.length}`,
        type:'agentMessage',presentationRole:'final_answer',title:'子任务阶段总结',text,status:'completed',turnStatus:'completed',createdAt:new Date().toISOString(),
        rawMetadataJSON:JSON.stringify({progressBatchId:batchId,coordinationEvent:{kind:key.startsWith('decision:')?'decision':'summary',batchId}})};
      this.store.upsertTimelineItemProjection(route.legacySessionId,item);
      this.store.db.run('UPDATE coordination_progress_batches SET milestones_json=? WHERE batch_id=?',[JSON.stringify([...new Set([...seen.filter(value=>value==='accepted'||value==='delivered'),...seen.filter(value=>value!=='accepted'&&value!=='delivered').slice(-97),key])]),batchId]);
    });this.publishMilestone?.(route.legacySessionId,item);return true;
  }
  annotate(batchId,{updates=[],focus='',decision='',reportDispatchIds=null}={}){
    const batch=this.batch(batchId);if(!batch)fail();
    this.store.runInTransaction(()=>{
      for(const update of updates){
        if(reportDispatchIds && !this.store.selectOne(`SELECT 1 FROM coordination_progress_assignments a
          JOIN task_coordination_dispatches d ON d.dispatch_id=a.dispatch_id
          WHERE a.batch_id=? AND COALESCE(d.target_task_id,a.task_id)=? AND a.dispatch_id IN (SELECT value FROM json_each(?))`,
          [batchId,update.taskId,JSON.stringify(reportDispatchIds)]))continue;
        this.store.db.run(`UPDATE coordination_progress_assignments SET summary=? WHERE batch_id=?
          AND (task_id=? OR dispatch_id IN (SELECT dispatch_id FROM task_coordination_dispatches WHERE target_task_id=?))`,[String(update.summary).slice(0,240),batchId,update.taskId,update.taskId]);
      }
      this.store.db.run('UPDATE coordination_progress_batches SET focus=?,decision=? WHERE batch_id=?',[focus.slice(0,500),decision.slice(0,500),batchId]);
    });return this.refresh(batchId);
  }
  correlateReports(dispatchId,reportMessageId){
    this.store.db.run('UPDATE coordination_progress_assignments SET report_message_id=? WHERE dispatch_id=?',[reportMessageId,dispatchId]);this.scheduleDispatch(dispatchId);
  }
  scheduleTask(taskId){for(const row of this.store.selectAll('SELECT DISTINCT a.batch_id FROM coordination_progress_assignments a LEFT JOIN task_coordination_dispatches d ON d.dispatch_id=a.dispatch_id WHERE COALESCE(d.target_task_id,a.task_id)=?',[taskId]))this.schedule(row.batch_id);}
  adoptManualTask(taskId){
    const task=this.store.getTask(taskId);if(!task?.parent_task_id)return;
    const origin=this.store.getTaskCreationOrigin?.(taskId);
    if(origin?.operationId?.startsWith('coordination:dispatch:'))return;
    if(this.store.selectOne('SELECT 1 FROM coordination_progress_assignments WHERE task_id=?',[taskId]))return;
    const parent=this.store.getTask(task.parent_task_id),route=parent?.current_session_id&&this.store.getLogicalSessionByLegacySessionId(parent.current_session_id);
    const session=route&&this.store.getSession(route.legacySessionId);if(!session||session.archived||parent.project_id!==task.project_id)return;
    const sourceTurnId=origin?.creationContextMessageId??session.external?.activeTurnId??`manual:${taskId}`;
    const batch=this.ensure({parent,logicalSessionId:route.logicalSessionId},sourceTurnId);
    this.store.db.run('INSERT OR IGNORE INTO coordination_progress_assignments(batch_id,assignment_id,task_id,created_at) VALUES(?,?,?,?)',[batch.batch_id,taskId,taskId,task.created_at]);
    this.schedule(batch.batch_id);
  }
  reportDispatches(source){
    if(source?.type!=='mailbox_event'||!['parent_report','shadow_report'].includes(source.coordinationPurpose))return null;
    return source.mailboxMessageId
      ? this.store.selectAll('SELECT dispatch_id FROM task_coordination_dispatches WHERE report_message_id=?',[source.mailboxMessageId]).map(row=>row.dispatch_id)
      : typeof source.coordinationDispatchId==='string'?[source.coordinationDispatchId]:[];
  }
  resolveHostBatch({ownerId, taskId, source, request}) {
    const candidates = new Set();
    const reported = this.reportBatch(source, ownerId);
    const reportIds=this.reportDispatches(source);
    if(reportIds?.length) {
      for(const id of reportIds){const row=this.store.selectOne("SELECT progress_batch_id FROM task_coordination_dispatches WHERE dispatch_id=? AND parent_task_id=?",[id,taskId]);if(row?.progress_batch_id)candidates.add(row.progress_batch_id);}
    } else if (reported) candidates.add(reported);
    if (source?.coordinationPurpose === "shadow_requirement" && source.coordinationDispatchId) {
      const row=this.store.selectOne("SELECT progress_batch_id FROM task_coordination_dispatches WHERE dispatch_id=? AND parent_task_id=?",[source.coordinationDispatchId,taskId]);
      if(row?.progress_batch_id)candidates.add(row.progress_batch_id);
    }
    if (request?.related_request_id && request.relation === "supplement") {
      for(const row of this.store.selectAll(`SELECT DISTINCT d.progress_batch_id FROM task_coordination_dispatches d
        JOIN coordination_requests r ON r.shadow_session_id=d.executor_session_id
        WHERE r.request_id=? AND r.main_session_id=? AND d.parent_task_id=?`,[request.related_request_id,ownerId,taskId]))
        if(row.progress_batch_id)candidates.add(row.progress_batch_id);
    }
    const valid=[...candidates].filter(id=>{const b=this.batch(id);return b?.parent_task_id===taskId && b.source_session_id===ownerId;});
    // Multiple batches retain separate progress; never guess or block execution.
    return valid.length===1 ? valid[0] : null;
  }
  annotateHostReports(source,ownerId,taskId,content) {
    const ids=this.reportDispatches(source);if(!ids?.length)return;
    const batches=new Set(ids.map(id=>this.store.selectOne("SELECT progress_batch_id FROM task_coordination_dispatches WHERE dispatch_id=? AND parent_task_id=?",[id,taskId])?.progress_batch_id).filter(Boolean));
    for(const id of batches){const batch=this.batch(id);if(batch?.source_session_id===ownerId)this.annotate(id,{...content,reportDispatchIds:ids});}
  }
  reportBatch(source,parentSessionId){
    if(source?.type==='mailbox_event' && ['parent_report','shadow_report'].includes(source.coordinationPurpose) && typeof source.coordinationDispatchId==='string'){
      const row=this.store.selectOne('SELECT progress_batch_id,source_session_id FROM task_coordination_dispatches WHERE dispatch_id=?',[source.coordinationDispatchId]);
      return row?.source_session_id===parentSessionId?row.progress_batch_id??null:null;
    }
    if(source?.type==='session_channel' && source.senderSessionId){
      const route=this.store.getLogicalSession(source.senderSessionId),sender=route&&this.store.getSession(route.legacySessionId);
      if(!sender?.taskId)return null;
      const child=this.store.getTask(sender.taskId);
      const row=this.store.selectOne(`SELECT b.batch_id,b.parent_task_id FROM coordination_progress_batches b
        JOIN coordination_progress_assignments a ON a.batch_id=b.batch_id WHERE b.source_session_id=? AND a.task_id=?
        ORDER BY b.created_at DESC,b.batch_id DESC LIMIT 1`,[parentSessionId,child?.id??'']);
      return row && row.parent_task_id===child?.parent_task_id ? row.batch_id:null;
    }
    return null;
  }
  report(sessionId,batchId,assignmentId,offset=0){
    this.page(sessionId,batchId,0); // Reuse the exact parent Session scope check.
    if(this.checklists&&this.store.selectOne('SELECT plan_id FROM execution_checklist_plans WHERE plan_id=?',[batchId])){
      const route=this.store.getLogicalSession(sessionId)??this.store.getLogicalSessionByLegacySessionId(sessionId);
      const row=this.store.selectOne('SELECT body FROM coordination_shadow_reports WHERE main_session_id=? AND source_turn_id=?',[route.logicalSessionId,`summary-plan:${batchId}`]);
      return {text:offset===0?row?.body??'暂无汇总报告':'',nextOffset:null};
    }
    if(!Number.isInteger(offset)||offset<0||offset>1000000)fail();
    const row=this.store.selectOne(`SELECT a.report_message_id,COALESCE(d.target_task_id,a.task_id) AS task_id
      FROM coordination_progress_assignments a LEFT JOIN task_coordination_dispatches d ON d.dispatch_id=a.dispatch_id
      WHERE a.batch_id=? AND a.assignment_id=?`,[batchId,assignmentId]);
    if(!row?.report_message_id)fail();
    const message=this.store.selectOne(`SELECT i.session_id,i.id FROM session_items i JOIN sessions s ON s.id=i.session_id
      WHERE i.id=? AND s.task_id=? AND i.type='agentMessage' AND COALESCE(i.presentation_role,'') NOT IN ('commentary','reasoning') LIMIT 1`,[row.report_message_id,row.task_id]);
    if(!message)fail();
    const chunk=this.store.readContextMessageChunk(message.session_id,message.id,offset,1600);if(!chunk)fail();
    const next=offset+Array.from(chunk.text).length;
    return {text:chunk.text,nextOffset:next<chunk.totalCharacters?next:null};
  }
  page(sessionId,batchId,offset=0){
    const route=this.store.getLogicalSession(sessionId)??this.store.getLogicalSessionByLegacySessionId(sessionId);
    const plan=this.checklists&&this.store.selectOne('SELECT owner_session_id FROM execution_checklist_plans WHERE plan_id=?',[batchId]);
    if(plan){if(plan.owner_session_id!==route?.logicalSessionId||route.archived)fail();
      if(!Number.isInteger(offset)||offset<0)fail();
      const snapshot=this.refreshGroup(batchId,{readOnly:true,all:true});const items=snapshot?.items??[];
      return {items:items.slice(offset,offset+20),nextOffset:offset+20<items.length?offset+20:null};}
    const batch=this.batch(batchId);if(!batch||batch.source_session_id!==route?.logicalSessionId||route.archived)fail();
    const session=this.store.getSession(route.legacySessionId);if(!session||session.archived||session.deletedAt||session.taskId!==batch.parent_task_id)fail();
    if(!Number.isInteger(offset)||offset<0||offset>10000)fail();
    // Bounded persisted authority rows, not conversation-history scans.
    const rows=this.facts(batch,offset).map(projectCoordinationAssignment);
    return {items:rows.slice(0,20),nextOffset:rows.length>20?offset+20:null};
  }
}
