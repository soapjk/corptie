import { automationEvidence, automationKey, automationPlans, currentAutomationScope } from "./projectSessionAutomation.mjs";
import { associateChecklistFailure } from "./storedTimelinePresentation.mjs";
import { verificationPauseForPlan } from "./verificationBudgetDatabaseService.mjs";
import { isMainThread } from "node:worker_threads";
import { selectChecklistWork, eligibleChecklistSteps } from "../domain/executionChecklistPolicy.mjs";
import { coordinationDelegation } from "../domain/coordinationDelegation.mjs";
import { manualChildHold, MANUAL_CHILD_STOP_MESSAGE } from "../application/manualChildStop.mjs";

const fault=(code,message)=>Object.assign(new Error(message),{code,statusCode:409});
// The summary Session executes unassigned work that depends on delegated items.
function isParentFollowUp(plan, step) {
  return !step.assignment && step.dependsOnStepIds?.length > 0
    && plan.steps.some(other => other.assignment && step.dependsOnStepIds.includes(other.stepId));
}

const progressKey=plan=>JSON.stringify(plan.steps.map(step=>[step.stepId,step.status,step.executionRevision??0,step.assignment??null]));
const NO_PROGRESS_REASON='连续执行未推进清单事项。请查看当前结果与阻塞；不会重复执行相同指令。';

export class ExecutionChecklistContinuationDatabaseService {
  constructor({store,checklists,mailbox,coordinator=null,budget=null,emitEvent=()=>{},readOnly=false}) {
    if(isMainThread)throw new Error("Checklist continuation requires the central database Worker.");
    Object.assign(this,{store,checklists,mailbox,coordinator,budget,emitEvent,readOnly});
    this.repository=checklists.repository;this.pending=new Map();this.scheduled=new Set();
  }
  changed(plan) {
    if(this.readOnly)return;
    for (const id of this.affectedPlans(plan)) this.schedule(id);
  }
  affectedPlans(plan) {
    const completed = plan.steps.filter(step => step.status === 'completed').map(step => step.stepId);
    const rows = completed.length ? this.store.selectAll(
      "SELECT DISTINCT w.plan_id FROM execution_checklist_waits w JOIN execution_checklist_plans p USING(plan_id) WHERE w.kind='step' AND w.resource_id IN (SELECT value FROM json_each(?))",
      [JSON.stringify(completed)]) : [];
    return [...new Set([...rows.map(row => row.plan_id), plan.planId])];
  }

  schedule(planId){return this.scheduleContinuation?.(planId);}
  owner(plan) {
    const route=this.store.getLogicalSession(plan.logicalSessionId),session=route?.legacySessionId&&this.store.getSession(route.legacySessionId),task=this.store.getWorkerSession(plan.workerSessionId);
    if (!route || route.logicalSessionId !== plan.workerSessionId || route.activeBinding?.state !== 'active'
        || route.archived || route.deletedAt || session?.sessionKind !== 'worker'
        || session.workerSessionId !== plan.workerSessionId || session.archived || session.deletedAt
        || !task || task.archived || task.deletion_status || task.legacy_session_id !== session.id)
      throw fault('CHECKLIST_OWNER_UNAVAILABLE','清单所属会话当前不可执行，恢复会话后可继续。');
    return {route,session,task};
  }
  operationFact(operation,stepIds,revision=0) {
    let status=operation?.status;
    if(operation?.targetTurnId) {
      const turn=this.store.selectOne('SELECT execution_status FROM session_turns WHERE session_id=? AND turn_id=? ORDER BY started_at DESC LIMIT 1',[operation.sessionId,operation.targetTurnId]);
      if(turn&&['completed','failed','cancelled'].includes(turn.execution_status))status=turn.execution_status;
    }
    return operation?{operationId:operation.operationId,turnId:operation.targetTurnId??null,status,stepIds,authorized:true,executionRevision:revision}:null;
  }
  coverage(plan,runtime) {
    const result=[], unfinished=plan.steps.filter(s=>s.status!=='completed');
    const original=!runtime.operationId&&runtime.sourceOperationId&&this.store.getAgentTask(runtime.sourceOperationId);
    if(original)result.push(this.operationFact(original,unfinished.map(s=>s.stepId)));
    const own=runtime.operationId&&this.store.getAgentTask(runtime.operationId);
    const link=own?.source?.checklistContinuation;
    if(link && link.planId===plan.planId && link.generation===runtime.generation) {
      const fact=this.operationFact(own,link.stepIds);
      for(const id of link.stepIds) result.push({...fact,stepIds:[id],executionRevision:link.stepRevisions?.[id]??0});
    }
    const cache=new Map();
    for (const step of unfinished) {
      const a=step.assignment;
      if (!a || (a.executionRevision??0)!==(step.executionRevision??0)) continue;
      const key=a.dispatchId??a.workerSessionId;
      if (!cache.has(key)) {
        const d=a.dispatchId?this.store.selectOne('SELECT * FROM session_coordination_dispatches WHERE dispatch_id=? AND parent_worker_session_id=?',[a.dispatchId,plan.workerSessionId])
          :this.store.selectOne(`SELECT * FROM session_coordination_dispatches WHERE target_worker_session_id=? AND parent_worker_session_id=?
             AND json_extract(request_json,'$.action') IN ('send','create') ORDER BY rowid DESC LIMIT 1`,[a.workerSessionId,plan.workerSessionId]);
        let fact=null;
        if (d && (!a.workerSessionId || d.target_worker_session_id===a.workerSessionId)) {
          const childResume=d.operation_id && this.store.selectOne(`SELECT r.operation_id FROM execution_checklist_runtime r JOIN execution_checklist_plans p USING(plan_id)
            WHERE p.worker_session_id=? AND r.enabled=1 AND r.state IN ('queued','running') AND json_extract(r.body_json,'$.sourceOperationId')=? LIMIT 1`,[d.target_worker_session_id,d.operation_id]);
          const opId=childResume?.operation_id??d.operation_id;
          const op=opId && this.store.getAgentTask(opId);
          fact=op?this.operationFact(op,[]):{dispatchId:d.dispatch_id,status:d.status,authorized:true};
          if (d.status==='completed' && !childResume) {
            const active=this.store.selectOne(`SELECT operation_id,state FROM child_session_delivery_operations
              WHERE parent_worker_session_id=? AND child_worker_session_id=? AND created_at>=? AND state IN ('queued','running','waiting') LIMIT 1`,
              [plan.workerSessionId,d.target_worker_session_id,d.created_at]);
            if (active) fact={dispatchId:d.dispatch_id,deliveryOperationId:active.operation_id,status:active.state,authorized:true};
          }
        }
        cache.set(key,fact);
      }
      const fact=cache.get(key);
      if(fact)result.push({...fact,stepIds:[step.stepId],executionRevision:a.executionRevision??0});
    }
    return result;
  }
  waitState(wait,steps) {
    const id=wait.resourceId;
    let status;
    if(wait.kind==='decision')status=this.store.selectOne('SELECT status FROM coordination_decisions WHERE decision_id=?',[id])?.status;
    if(wait.kind==='operation')status=this.operationFact(this.store.getAgentTask(id),[])?.status;
    if(wait.kind==='dispatch') {
      // A completed reclamation dispatch only acknowledges handoff. The receipt
      // follows the job when deliver-only switches to a separate purge operation.
      const row=this.store.selectOne(`SELECT d.status,json_extract(d.request_json,'$.action') AS action,
        c.completed_at,c.operation_id,c.phase,op.state FROM session_coordination_dispatches d
        LEFT JOIN child_reclamation_receipts c ON c.worker_session_id=d.target_worker_session_id AND c.parent_worker_session_id=d.parent_worker_session_id
        LEFT JOIN child_session_delivery_operations op ON op.operation_id=c.operation_id WHERE d.dispatch_id=?`,[id]);
      status=row?.status;
      if (row?.action==='request_reclamation' && status==='completed') {
        if(row.completed_at && row.phase==='completed') return 'succeeded';
        if(!row.operation_id)return 'missing';
        return ['failed','cancelled'].includes(row.state)?row.state:'waiting';
      }
    }
    if(wait.kind==='step') status=steps?steps.get(id)?.status:this.checklists.read(wait.workerSessionId,{planId:wait.dependencyPlanId})?.steps.find(s=>s.stepId===id)?.status;
    if (!status) return 'missing';
    if (['completed','answered'].includes(status)) return 'succeeded';
    if (['failed','rejected'].includes(status)) return 'failed';
    if (['cancelled','superseded'].includes(status)) return 'cancelled';
    return 'waiting';
  }
  resolveWait(wait) { return this.waitState(wait)==='succeeded'; }
  manualChildWaits(plan) {
    const holds=new Map();
    return plan.steps.flatMap(step => {
      if (step.status === "completed" || !step.assignment) return [];
      const workerSessionId = step.assignment.workerSessionId ?? this.store.selectOne(
        "SELECT target_worker_session_id FROM session_coordination_dispatches WHERE dispatch_id=? AND parent_worker_session_id=?",
        [step.assignment.dispatchId,plan.workerSessionId])?.target_worker_session_id;
      if (!holds.has(workerSessionId)) holds.set(workerSessionId,manualChildHold(this.store,workerSessionId));
      const hold = holds.get(workerSessionId);
      return hold ? [{kind:"manual_child_stop",stepId:step.stepId,workerSessionId,resourceId:hold.operationId}] : [];
    });
  }
  reconcile(planId) {
    if(this.readOnly)return null;
    try{return this.drive(planId);}catch(error){
      const runtime=this.repository.runtime(planId);
      const row=this.store.selectOne('SELECT worker_session_id FROM execution_checklist_plans WHERE plan_id=?',[planId]);
      const plan=row&&this.checklists.read(row.worker_session_id,{planId});
      if(runtime&&plan&&runtime.pauseReason!=='user'&&runtime.state!=='cancelled')this.update(plan,{...runtime,state:'needs_attention',reason:error.message});
      return {coordinationOutcome:'refused',error:{code:error.code??'CHECKLIST_CONTINUATION_FAILED',message:error.message,statusCode:error.statusCode??409}};
    }
  }
  advanceProjectTaskSession(id) {
    return this.store.runInTransaction(() => {
      const evidence = automationEvidence(this.store,id,"advance");
      if (!evidence || this.budget.read(id)?.admission.canStart === false) return { state:"skipped" };
      const { pending, ...scope } = evidence;
      delete scope.stamp;
      let step;
      if (pending) {
        const { plan, runtime } = pending;
        if (plan.closed || !runtime.enabled || runtime.responsibleSessionId !== id || plan.logicalSessionId !== id
            || plan.steps.some(s=>s.assignment) || this.repository.waits(plan.planId).length
            || !(runtime.state==="idle" || runtime.state==="needs_attention" && runtime.reason===NO_PROGRESS_REASON)) {
          return { state:"skipped" };
        }
        const next=selectChecklistWork({plan,runtime:{...runtime,state:"idle"},operations:this.coverage(plan,runtime)});
        if (next.kind!=="execute") return { state:"skipped" };
        step=plan.steps.find(s=>s.stepId===next.stepIds[0]);
      }
      // A mailbox row outlives dispatch and process restarts, including failed sends.
      const operationId = "project-advance:" + automationKey([id,scope.userId,pending?.plan.planId,step?.stepId,step?.executionRevision??0]);
      if (this.store.selectOne("SELECT 1 FROM session_mailbox_messages WHERE message_id=?",["mailbox:"+operationId])
          || this.store.getAgentTask(operationId)) return { state:"skipped" };
      const permit = { scope, operationId, stepId:step?.stepId, planRevision:pending?.plan.revision };
      if (pending) {
        this.drive(pending.plan.planId,permit);
        if (this.repository.runtime(pending.plan.planId).operationId!==operationId) return { state:"skipped" };
      } else {
        const receipt = this.mailbox.enqueueExternalOperation({
          operationId,sessionId:id,kind:"user",priority:5,localVisibility:"status_only",
          text:"项目已开启自动推进。只继续原用户已授权且明确未完成的下一步。遵守原范围、暂停、确认和验证预算。不得重发消息、重复已完成的操作或自行批准请求。没有可执行的下一步就停止。",
          source:{type:"mailbox_event",coordinationPurpose:"project_auto_advance",projectAdvance:permit}
        }, {sourceType:"system",authorization:{sourceId:operationId,purpose:"project_auto_advance",ownerLogicalSessionId:id}});
        if (!receipt.inserted) return { state:"skipped" };
      }
      return { state:"queued",operationId };
    });
  }

  validateProjectAdvance(row, authorization) {
    const operation=this.store.getAgentTask(row.operation_id);
    const permit=operation?.source?.projectAdvance;
    const id=row.recipient_session_id;
    if (!permit || permit.operationId!==row.operation_id || authorization.sourceId!==row.operation_id
        || authorization.ownerLogicalSessionId!==id || operation.sessionId!==permit.scope.sessionId
        || automationKey(permit.scope)!==automationKey(currentAutomationScope(this.store,id,"advance",row.operation_id))
        || this.budget.read(id)?.admission.canStart===false) {
      throw fault("PROJECT_ADVANCE_RETIRED","项目设置、授权、预算或任务会话已变化。");
    }
    const link=operation.source.checklistContinuation;
    const plans=automationPlans(this.store,id);
    if (plans.some(({plan,runtime})=>runtime.pauseReason || (plan.planId===link?.planId
        ? plan.revision!==permit.planRevision || plan.closed || this.repository.waits(plan.planId).length>0
        : plan.steps.some(step=>step.status!=="completed")))) {
      throw fault("PROJECT_ADVANCE_RETIRED","执行清单已变化。");
    }
  }

  drive(planId, projectAdvance = null) {
    let runtime=this.repository.runtime(planId);
    if(!runtime?.enabled)return null;
    const row=this.store.selectOne('SELECT worker_session_id FROM execution_checklist_plans WHERE plan_id=?',[planId]);
    const plan=row&&this.checklists.read(row.worker_session_id,{planId});if(!plan)return null;
    const owner=this.owner(plan);
    if (runtime.pauseReason==='user' || runtime.state==='cancelled') return null;
    if (manualChildHold(this.store, plan.workerSessionId) && runtime.pauseReason !== "user") {
      return this.update(plan,{...runtime,state:"paused_user",reason:MANUAL_CHILD_STOP_MESSAGE});
    }
    const verificationPause = verificationPauseForPlan(this.store, plan, runtime);
    if (verificationPause === 'VERIFICATION_STOPPED_BY_USER') {
      return this.update(plan,{...runtime,state:'paused_user',pauseReason:'user',generation:runtime.generation+1});
    }
    const budgetPaused = Boolean(verificationPause);
    if (runtime.pauseReason==='budget' && budgetPaused) return null;
    const previousRuntime=runtime;
    if (!budgetPaused && runtime.goal && runtime.goal.bindingId!==owner.route.activeBinding.bindingId)
      return this.update(plan,{...runtime,state:"needs_attention",reason:"Goal 的执行绑定已经变化。确认原执行已停止后，可恢复原目标。"});
    if (!budgetPaused && runtime.retryReviewAfter!=null && plan.revision>runtime.retryReviewAfter) {
      delete runtime.retryReviewAfter;
      this.repository.saveRuntime(planId,runtime);
      if (this.retryReview(plan)) return;
    }
    if (runtime.state==="needs_attention" && runtime.blockedStepId &&
        !plan.steps.some(s=>s.stepId===runtime.blockedStepId && s.status==="blocked"))
      runtime={...runtime,state:"idle",reason:null,blockedStepId:null};
    if (runtime.state === "paused_user" && runtime.reason === MANUAL_CHILD_STOP_MESSAGE) {
      runtime={...runtime,state:"idle",reason:null,lastNoProgress:null,lastCompletedKey:null};
    }
    this.coordinator?.shadow?.decisions?.reconcilePlan(plan);
    const manualWaits=this.manualChildWaits(plan);
    const heldSteps=new Set(manualWaits.map(wait=>wait.stepId));
    const waits=this.repository.waits(planId);
    if (runtime.blockedStepId && runtime.state==="needs_attention" && waits.some(w=>w.stepId===runtime.blockedStepId))
      runtime={...runtime,state:"idle",reason:null,blockedStepId:null};
    const stalled=runtime.state==='needs_attention' && runtime.reason===NO_PROGRESS_REASON &&
      runtime.lastNoProgress===progressKey(plan) && !runtime.pauseReason;
    let delivered=false;
    if (runtime.state!=='needs_attention' || stalled || runtime.blockedStepId) {
      const decisions=new Set(waits.filter(w=>w.kind==='decision').map(w=>w.stepId));
      for (const step of eligibleChecklistSteps(plan.steps, runtime.fixed)) {
        if (heldSteps.has(step.stepId) || decisions.has(step.stepId)) continue;
        if (this.applyDelivery(plan,step)) delivered=true;
      }
    }
    if(delivered){
      plan.revision++;
      this.checklists.save(plan);
      // A matching receipt advanced the plan. Never clear an execution error,
      // user hold or uncertain outcome just because another child delivered.
      if(stalled)runtime={...runtime,state:'idle',reason:null,lastNoProgress:null,lastCompletedKey:null};
    }
    if(runtime.pauseReason==='budget'&&!budgetPaused)runtime={...runtime,state:'idle',pauseReason:null,lastNoProgress:null,lastCompletedKey:null};
    if(runtime!==previousRuntime)this.repository.saveRuntime(planId,runtime);
    for(const wait of waits)wait.outcome=this.waitState(wait);
    const resolvedWaits = waits.filter(wait => wait.outcome!=='waiting');
    if (resolvedWaits.length) this.store.runInTransaction(() => {
      let unblocked = false;
      for (const wait of resolvedWaits) {
        this.repository.clearWait(planId, wait.stepId);
        const step = plan.steps.find(item => item.stepId === wait.stepId);
        if (!step || step.status==="completed") continue;
        if (wait.outcome !== "succeeded") {
          const label={missing:"已失效",failed:"失败",cancelled:"已取消"}[wait.outcome];
          step.status="blocked";
          step.reason=`依赖 ${wait.resourceId} ${label}，需处理后继续。`;
          delete step.requiresUser;
          unblocked=true;
        } else if (step.status === "blocked") {
          step.status = "pending";
          step.reason = null;
          delete step.requiresUser;
          unblocked = true;
        }
      }
      if (unblocked) { plan.revision++; this.checklists.save(plan); }
      if (stalled && resolvedWaits.some(wait=>wait.outcome==='succeeded'))
        runtime={...runtime,state:'idle',reason:null};
      runtime = {...runtime, lastNoProgress:null, lastCompletedKey:null};
      this.repository.saveRuntime(planId, runtime);
    });
    const coverage=this.coverage(plan,runtime).filter(fact=>!fact.stepIds?.some(id=>heldSteps.has(id)));
    const selection=selectChecklistWork({plan,runtime:projectAdvance && stalled ? {...runtime,state:'idle'} : runtime,operations:coverage,waits:[...waits.filter(w=>w.outcome==='waiting'),...manualWaits],budgetPaused});
    if(selection.kind==='progress_only')return selection;
    if(selection.kind==='execute') {
      const next=plan.steps.find(s=>s.stepId===selection.stepIds[0]);
      if (projectAdvance && (next.stepId!==projectAdvance.stepId || plan.revision!==projectAdvance.planRevision)) return null;
      const direct = next.stepId === runtime.goal?.acceptanceStepId || isParentFollowUp(plan, next);
      const source=this.store.getLogicalSession(runtime.responsibleSessionId);
      let target=owner.route;
      if(owner.task.coordination_enabled===1||plan.steps.some(step=>step.assignment)) {
        const recipient=this.coordinator?.shadow?.mailboxRecipient(plan.logicalSessionId);
        if(!recipient?.sessionId)return {kind:'waiting_dependency',stepIds:selection.stepIds,reason:recipient?.reason??'SHADOW_SESSION_PREPARING'};
        target=this.store.getLogicalSession(recipient.sessionId);
      } else if (source && source.logicalSessionId !== plan.logicalSessionId) {
        const delegation = coordinationDelegation(this.store,source.logicalSessionId);
        if (delegation?.kind !== 'summary-shadow' || delegation.mainSessionId !== plan.logicalSessionId)
          throw fault('CHECKLIST_OWNER_UNAVAILABLE','清单续作的会话委托已失效。');
        target = source;
      }
      const fresh=this.repository.runtime(planId);
      if(fresh.generation!==runtime.generation||fresh.pauseReason==='user')return null;
      const latest=this.checklists.read(plan.workerSessionId,{planId});if(latest.revision!==plan.revision){this.changed(latest);return null;}
      if (manualChildHold(this.store, plan.workerSessionId)
        || this.manualChildWaits(latest).some(wait=>selection.stepIds.includes(wait.stepId))) {
        this.changed(latest);return null;
      }
      // Idempotence: a reconcile can be scheduled by a stale failure event, a
      // checklist publish, or a dependency callback while the current
      // continuation is still queued/running. Never enqueue sequence+1 on top
      // of an in-flight operation — that retires the current one on arrival and
      // is what turns a single failed turn into an unbounded retry loop.
      const inFlight=runtime.operationId&&this.store.getAgentTask(runtime.operationId);
      if(inFlight&&inFlight.source?.checklistContinuation?.generation===runtime.generation
        &&['accepted','preparing','queued','waiting_dispatch','waiting_workspace','running'].includes(inFlight.status))return selection;
      const signature=progressKey(plan);
      if(!projectAdvance&&runtime.lastNoProgress===signature&&runtime.lastCompletedKey===signature) {
        return this.update(plan,{...runtime,state:'needs_attention',reason:NO_PROGRESS_REASON,nextStepIds:selection.stepIds});
      }
      const sequence=(runtime.sequence??0)+1,id=projectAdvance?.operationId ?? `checklist-run:${planId}:${runtime.generation}:${sequence}`;
      this.store.runInTransaction(()=>{
        const live=this.repository.runtime(planId);if(live.generation!==runtime.generation||live.pauseReason==='user')return;
        const instruction=[
          runtime.goal && `用户明确指定的 Goal 为「${runtime.goal.objective}」。只补目标内的缺口，保留已通过的结果。对照原目标逐项列出依据，在验收项的 reason 中说明。不得调用原生 /goal。`,
          runtime.fixed && "按固定清单顺序执行，不增删、改序或修改验收条件。",
          direct && target.logicalSessionId !== plan.logicalSessionId && "如需集成验证，先取得父工作树的 integrationSnapshotId，验证后报告同一版本的验收依据。",
          `读取原清单 planId=${planId}，从事项 ${next.stepId} 继续。不要重建清单或重复已完成的工作、验证及 Git 操作。遵守用户暂停与验证预算。`
        ].filter(Boolean).join("\n");
        const result=this.mailbox.enqueueExternalOperation({operationId:id,sessionId:target.logicalSessionId,kind:'user',priority:5,localVisibility:'status_only',
          text:instruction,
          source:{type:'mailbox_event',...(projectAdvance && {projectAdvance}),coordinationPurpose:'checklist_continuation',executionPlanId:planId,checklistContinuation:{planId,generation:runtime.generation,...(direct && {executeStep:next.stepId}),
            ...(runtime.goal?.deviceGrant && {deviceGrant:runtime.goal.deviceGrant}),
            stepIds:selection.stepIds,stepRevisions:Object.fromEntries(plan.steps.map(s=>[s.stepId,s.executionRevision??0])),instructionId:runtime.instructionId,sourceOperationId:runtime.sourceOperationId}}},
          {sourceType:'system',authorization:{sourceId:id,purpose:'checklist_continuation',ownerLogicalSessionId:target.logicalSessionId,planId,generation:runtime.generation}});
        this.repository.saveRuntime(planId,{...runtime,state:'queued',operationId:result.task.operationId,responsibleSessionId:target.logicalSessionId,sequence,nextStepIds:selection.stepIds,queuedProgressKey:signature,reason:null});
      });
      return this.publish(plan);
    }
    const state={complete:'completed',covered:'running',waiting_user:'waiting_user',waiting_dependency:'waiting_dependency',paused_user:'paused_user',paused_budget:'paused_budget',needs_attention:'needs_attention'}[selection.kind]??runtime.state;
    const old=this.repository.runtime(planId);
    const blocked=state==="needs_attention" && selection.stepIds.find(id=>plan.steps.some(s=>s.stepId===id && s.status==="blocked" && !s.requiresUser));
    const updated={...old,state,reason:selection.reason??null,nextStepIds:selection.stepIds,
      ...((blocked || old.blockedStepId) && {blockedStepId:blocked || null}),
      ...(state==='paused_budget'?{pauseReason:'budget'}:{})};
    const finalizing=state==='completed'&&!old.finalized;if(finalizing)updated.finalized=true;
    let result,notice;
    this.store.runInTransaction(()=>{
      result=this.update(plan,updated);
      if(finalizing){
        const operation=updated.operationId&&this.store.getAgentTask(updated.operationId);
        const visible=operation?.sessionId===owner.session.id&&operation.targetTurnId&&this.store.selectOne("SELECT 1 FROM session_items WHERE session_id=? AND turn_id=? AND type='agentMessage' AND COALESCE(presentation_role,'') NOT IN ('commentary','reasoning') LIMIT 1",[owner.session.id,operation.targetTurnId]);
        if(!visible)notice=this.notice(plan,'delivery','本轮清单已全部完成。',updated.generation);
      }
    });
    if(notice)this.emitEvent('SessionCoordinationMilestone',{turnId:notice.id,item:notice,hasAgentMessage:true},{sessionId:owner.session.id});
    if(finalizing)this.emitEvent('ExecutionChecklistCompleted',{workerSessionId:plan.workerSessionId,planId},{sessionId:owner.session.id});
    return result;
  }
  update(plan,runtime) {
    const owner = this.store.getLogicalSession(plan.logicalSessionId);
    if (!owner?.legacySessionId || !this.store.getSession(owner.legacySessionId)) return null;
    const old=this.repository.runtime(plan.planId);
    if(JSON.stringify(old)===JSON.stringify(runtime))return null;
    this.repository.saveRuntime(plan.planId,runtime);
    if(runtime.state==='needs_attention'&&(old?.state!==runtime.state||old?.reason!==runtime.reason)){
      const item=this.notice(plan,'failure',runtime.reason??'当前执行需要处理，请查看执行清单。',runtime.generation);
      const route=this.store.getLogicalSession(plan.logicalSessionId);
      if(item)this.emitEvent('SessionCoordinationMilestone',{turnId:item.id,item,hasAgentMessage:false},{sessionId:route?.legacySessionId});
    }
    return this.publish(plan);
  }
  notice(plan,kind,text,generation){
    const route=this.store.getLogicalSession(plan.logicalSessionId);if(!route?.legacySessionId)return null;
    const id=`checklist-notice:${plan.planId}:${kind}:${generation}`;
    const createdAt=this.store.getSessionItem(route.legacySessionId,id)?.createdAt??new Date().toISOString();
    const item={id,turnId:id,type:'agentMessage',presentationRole:'final_answer',text,status:'completed',turnStatus:'completed',createdAt,
      rawMetadataJSON:JSON.stringify({coordinationEvent:{kind,batchId:plan.planId,instructionId:plan.instructionId}})};
    const visible = associateChecklistFailure(item, route.legacySessionId, (...args) => this.store.selectOne(...args));
    if (visible) this.store.upsertTimelineItemProjection(route.legacySessionId,item);
    return visible;
  }
  publish(plan) {
    this.checklists.save(plan);this.checklists.publish(plan);this.coordinator?.progress?.refreshGroup(plan.planId);return this.checklists.display(plan);
  }
  validate(row,authorization) {
    const operation=this.store.getAgentTask(row.operation_id),link=operation?.source?.checklistContinuation;
    if(operation?.source?.projectAdvance)this.validateProjectAdvance(row,authorization);
    const runtime=link&&this.repository.runtime(link.planId),plan=link&&this.store.selectOne('SELECT worker_session_id FROM execution_checklist_plans WHERE plan_id=?',[link.planId]);
    const logical=this.store.getLogicalSessionByLegacySessionId(operation?.sessionId);
    if(!runtime||!plan||!runtime.enabled||runtime.generation!==link.generation||runtime.pauseReason||runtime.operationId!==operation.operationId
      ||runtime.responsibleSessionId!==row.recipient_session_id
      ||authorization.planId!==link.planId||authorization.generation!==link.generation||logical?.logicalSessionId!==row.recipient_session_id)
      throw fault('CHECKLIST_CONTINUATION_RETIRED','原清单续作已暂停、被替换或会话发生变化。');
    const current=this.checklists.read(plan.worker_session_id,{planId:link.planId});
    const owner=this.owner(current);
    if (runtime.goal && (runtime.goal.bindingId!==owner.route.activeBinding.bindingId ||
        link.deviceGrant?.deviceId!==runtime.goal.deviceGrant?.deviceId ||
        link.deviceGrant?.messageGrantRevision!==runtime.goal.deviceGrant?.messageGrantRevision) ||
        link.executeStep && (!link.stepIds.includes(link.executeStep) || !eligibleChecklistSteps(current.steps,runtime.fixed).some(step=>
          step.stepId===link.executeStep && (step.stepId===runtime.goal?.acceptanceStepId || isParentFollowUp(current, step)))))
      throw fault("CHECKLIST_CONTINUATION_RETIRED","原执行绑定或验收范围已变化。");
    if (logical.logicalSessionId !== current.logicalSessionId &&
        coordinationDelegation(this.store,logical.logicalSessionId)?.mainSessionId !== current.logicalSessionId)
      throw fault('CHECKLIST_CONTINUATION_RETIRED','原清单的委托已失效。');
    if (verificationPauseForPlan(this.store,current,runtime)) throw fault('CHECKLIST_CONTINUATION_RETIRED','原清单的验证已暂停。');
    if(!link.stepIds.some(id=>current.steps.some(s=>s.stepId===id&&s.status!=='completed'&&(s.executionRevision??0)===(link.stepRevisions?.[id]??0))))throw fault('CHECKLIST_CONTINUATION_RETIRED','原续作事项已完成或定义已更新。');
  }
  collectSettledTurn({event,session}, changes) {
    if(this.readOnly)return;
    const route=this.store.getLogicalSessionByLegacySessionId(session.id);if(!route)return;
    for(const plan of this.repository.activeForSession(route.logicalSessionId)) {
      const runtime=this.repository.runtime(plan.planId),operation=runtime.operationId&&this.store.getAgentTask(runtime.operationId);
      const ownsTurn=operation?.targetTurnId===event.turnId || plan.anchorTurnId===event.turnId;
      if(event.type==='turn.cancelled' && !ownsTurn)continue;
      if(event.type==='turn.cancelled'&&event.payload?.reason==='user'&&runtime.pauseReason!=='user'&&!manualChildHold(this.store, plan.workerSessionId)) {
        changes.update(plan, runtime, {state:'paused_user',pauseReason:'user',generation:runtime.generation+1});
      }else if(!runtime.pauseReason&&operation&&operation.targetTurnId===event.turnId) {
        const key=progressKey(plan),noProgress=key===runtime.queuedProgressKey;
        changes.update(plan, runtime, {state:'idle',lastCompletedKey:key,lastNoProgress:noProgress?key:null,
          ...(event.type==='turn.failed'?{state:'needs_attention',reason:'执行失败，请查看原执行记录；不会盲目重放可能已发生的操作。'}:{})});
      }
      changes.changed(plan);
    }
    const operation=this.store.getAgentTaskForTurn(session.id,event.turnId);
    changes.dependency('operation',operation?.operationId);
    const task=session.workerSessionId&&this.store.getWorkerSession(session.workerSessionId);
    if(task?.parent_logical_session_id) {
      const source=operation?.source;
      const originalId=source?.checklistContinuation?.sourceOperationId ?? source?.verificationContinuation?.sourceOperationId;
      const dispatchId=source?.coordinationDispatchId ?? (originalId && this.store.getAgentTask(originalId)?.source?.coordinationDispatchId);
      changes.child(task.parent_logical_session_id,task.id,dispatchId);
    }
  }
  onDependencyChanged(kind,id) {
    if(this.readOnly||!id)return;
    for(const row of this.store.selectAll('SELECT DISTINCT plan_id FROM execution_checklist_waits WHERE kind=? AND resource_id=?',[kind,id]))this.schedule(row.plan_id);
  }
  bindInstructionResume(instructionId,operation){
    const session=this.store.getSession(operation.sessionId),target=this.store.getLogicalSessionByLegacySessionId(operation.sessionId);
    const continuation = operation.source?.verificationContinuation;
    if(!session?.workerSessionId || !target || !continuation?.sourceOperationId || continuation.instructionId!==instructionId)return;
    const source = this.store.getAgentTask(continuation.sourceOperationId)?.source;
    const planId = source?.checklistContinuation?.planId ?? source?.executionPlanId ?? null;
    const rows = this.store.selectAll(`SELECT p.plan_id
      FROM execution_checklist_plans p JOIN execution_checklist_runtime r USING(plan_id)
      WHERE p.worker_session_id=? AND r.enabled=1 AND r.state NOT IN ('completed','cancelled','paused_user')
        AND COALESCE(json_extract(r.body_json,'$.budgetSessionId'),p.owner_session_id)=?
        AND (p.plan_id=? OR (? IS NULL AND (r.operation_id=? OR
          (r.operation_id IS NULL AND json_extract(r.body_json,'$.sourceOperationId')=?))))
      LIMIT 2`, [session.workerSessionId, instructionId, planId, planId, continuation.sourceOperationId, continuation.sourceOperationId]);
    if (rows.length === 1)
      this.bindDecisionAnswer({planId:rows[0].plan_id},{operationId:operation.operationId},{sessionId:target.logicalSessionId});
  }
  retargetOperation(operationId,logicalId){
    for(const row of this.store.selectAll('SELECT plan_id FROM execution_checklist_runtime WHERE operation_id=?',[operationId])){
      const runtime=this.repository.runtime(row.plan_id);
      this.repository.saveRuntime(row.plan_id,{...runtime,responsibleSessionId:logicalId,
        ...(runtime.pauseReason!=='user'?{state:'queued',reason:null}:{})});
    }
  }
  bindDecisionAnswer(decision,message,target){
    if(!decision.planId)return;
    const runtime=this.repository.runtime(decision.planId),row=this.store.selectOne('SELECT worker_session_id FROM execution_checklist_plans WHERE plan_id=?',[decision.planId]);
    const plan=row&&this.checklists.read(row.worker_session_id,{planId:decision.planId});
    const mailbox=message.operationId?{operation_id:message.operationId}:this.store.selectOne('SELECT operation_id FROM session_mailbox_messages WHERE message_id=?',[message.messageId]);
    const operation=mailbox&&this.store.getAgentTask(mailbox.operation_id);
    if(!runtime?.enabled||!plan||!operation)return;
    const stepIds=(decision.stepIds?.length?decision.stepIds:plan.steps.filter(s=>s.status!=='completed').map(s=>s.stepId));
    this.store.updateAgentTask(operation.operationId,{localVisibility:'status_only',source:{...operation.source,executionPlanId:plan.planId,
      checklistContinuation:{planId:plan.planId,generation:runtime.generation,stepIds,stepRevisions:Object.fromEntries(plan.steps.map(s=>[s.stepId,s.executionRevision??0])),instructionId:runtime.instructionId,sourceOperationId:runtime.sourceOperationId}}});
    this.repository.saveRuntime(plan.planId,{...runtime,operationId:operation.operationId,responsibleSessionId:target.sessionId,
      ...(runtime.pauseReason==='budget' && !verificationPauseForPlan(this.store,plan,runtime) ? {pauseReason:null} : {}),
      state:runtime.pauseReason==='user'?'paused_user':'queued',queuedProgressKey:progressKey(plan),lastCompletedKey:null,lastNoProgress:null});
  }
  deliveryDispatch(parentId,childId,createdAt) {
    return this.store.selectOne(`SELECT dispatch_id,progress_batch_id,status FROM session_coordination_dispatches
      WHERE parent_worker_session_id=? AND target_worker_session_id=? AND created_at<=? AND status NOT IN ('failed','rejected','cancelled')
        AND json_extract(request_json,'$.action') IN ('send','create')
      ORDER BY created_at DESC,rowid DESC LIMIT 1`,[parentId,childId,createdAt]);
  }
  childPlanIds(parentId, childId, dispatchId, createdAt, pendingOnly = false) {
    const links=this.repository.assignments(parentId,dispatchId?[dispatchId]:[],{childId,pendingOnly});
    const plans=new Set();
    // assignments() matches by dispatch OR child. An event with a known
    // dispatch or delivery boundary cannot speak for another assignment.
    for (const {planId,step} of links) {
      const assignment=step.assignment;
      if (step.status==="completed" || (createdAt && assignment.assignedAt>createdAt)
          || (assignment.workerSessionId && assignment.workerSessionId!==childId)
          || ((dispatchId || createdAt) && assignment.dispatchId && assignment.dispatchId!==dispatchId)) continue;
      plans.add(planId);
    }
    return plans;
  }
  scheduleDeliveredChild({parentWorkerSessionId,workerSessionId,createdAt}) {
    // Resolve one dispatch at the receipt boundary, never every historical
    // progress batch of a reused child. Reconcile rechecks the live authority.
    const dispatch=this.deliveryDispatch(parentWorkerSessionId,workerSessionId,createdAt);
    // Manually created children have a cached card but no dispatch. The
    // partial progress_task_latest index only contains prepared assignments.
    const batchId=dispatch ? dispatch.progress_batch_id : this.store.selectOne(`SELECT a.batch_id
      FROM coordination_progress_assignments a JOIN coordination_progress_batches b USING(batch_id)
      WHERE a.worker_session_id=? AND a.state_json IS NOT NULL AND a.dispatch_id IS NULL
        AND a.created_at<=? AND b.parent_worker_session_id=?
      ORDER BY a.created_at DESC,a.rowid DESC LIMIT 1`,[workerSessionId,createdAt,parentWorkerSessionId])?.batch_id;
    if(batchId)this.coordinator.progress.schedule(batchId);
    const dispatchId=dispatch?.status==='completed' ? dispatch.dispatch_id : null;
    for(const id of this.childPlanIds(parentWorkerSessionId,workerSessionId,dispatchId,createdAt,true))this.schedule(id);
  }
  applyDelivery(plan,step,receipt=null) {
    const assignment=step.assignment;
    if (!assignment || step.status==="completed" || step.status==="blocked" ||
        (assignment.executionRevision??0)!==(step.executionRevision??0)) return false;
    const dispatch=assignment.dispatchId && this.store.selectOne(
      "SELECT target_worker_session_id,parent_worker_session_id,created_at,status,json_extract(request_json,'$.action') AS action FROM session_coordination_dispatches WHERE dispatch_id=?", [assignment.dispatchId]);
    if (assignment.dispatchId && (!dispatch || dispatch.parent_worker_session_id!==plan.workerSessionId ||
        !["create","send"].includes(dispatch.action) || dispatch.status!=="completed" ||
        (assignment.workerSessionId && dispatch.target_worker_session_id!==assignment.workerSessionId))) return false;
    const child=assignment.workerSessionId??dispatch?.target_worker_session_id;
    if (!child) return false;
    const since=assignment.assignedAt??plan.createdAt;
    const delivery=receipt??this.store.selectOne(`SELECT * FROM child_session_delivery_operations
      WHERE parent_worker_session_id=? AND child_worker_session_id=? AND state='completed' AND created_at>=? ORDER BY updated_at DESC LIMIT 1`,[plan.workerSessionId,child,since]);
    if (!delivery || delivery.child_worker_session_id!==child || delivery.parent_worker_session_id!==plan.workerSessionId || delivery.created_at<since) return false;
    // A later instruction for a reused child can produce a different delivery.
    if (dispatch) {
      const latest=this.deliveryDispatch(plan.workerSessionId,child,delivery.created_at);
      if(latest?.dispatch_id!==assignment.dispatchId)return false;
    } else {
      const links=this.repository.assignments(plan.workerSessionId,[],{childId:child});
      if(links.some(link=>link.planId!==plan.planId || link.step.assignment.dispatchId))return false;
    }
    step.status="completed";
    step.reason="已交付至父任务";
    step.completionEvidence={deliveryOperationId:delivery.operation_id,...(assignment.dispatchId && {dispatchId:assignment.dispatchId})};
    return true;
  }
  recordDeliveredChild(childId){
    if(this.readOnly)return;
    const delivery=this.store.selectOne("SELECT * FROM child_session_delivery_operations WHERE child_worker_session_id=? AND state='completed' ORDER BY updated_at DESC LIMIT 1",[childId]);
    if(!delivery)return;
    const ids=this.store.selectAll("SELECT dispatch_id FROM session_coordination_dispatches WHERE parent_worker_session_id=? AND target_worker_session_id=?",[delivery.parent_worker_session_id,childId]);
    const links=this.repository.assignments(delivery.parent_worker_session_id,ids.map(row=>row.dispatch_id),{childId});
    const relevant=new Set(links.map(link=>link.step.stepId));
    for(const planId of new Set(links.map(link=>link.planId))){
      const plan=this.checklists.read(delivery.parent_worker_session_id,{planId});let changed=false;
      const fixed = this.repository.runtime(planId)?.fixed;
      for (const step of eligibleChecklistSteps(plan.steps, fixed)) if (relevant.has(step.stepId)&&this.applyDelivery(plan,step,delivery)) changed=true;
      if(changed){plan.revision++;this.checklists.save(plan);this.checklists.publish(plan);this.coordinator?.progress?.refreshGroup(plan.planId);}
    }
  }
  pauseTurn(sessionId,turnId){
    const route=this.store.getLogicalSessionByLegacySessionId(sessionId);if(!route)return;
    for(const plan of this.repository.activeForSession(route.logicalSessionId)){
      const runtime=this.repository.runtime(plan.planId),operation=runtime.operationId&&this.store.getAgentTask(runtime.operationId);
      if(runtime.pauseReason==='user' || (plan.anchorTurnId!==turnId && operation?.targetTurnId!==turnId))continue;
      this.repository.saveRuntime(plan.planId,{...runtime,state:'paused_user',pauseReason:'user',generation:runtime.generation+1});this.publish(plan);
    }
  }
  repairMisassignedDelivery() {
    // Both identities were independently verified from the original production
    // receipts. Preserve subsequent edits and the child's own delivery history.
    const dispatchId="dispatch:0d9648ae-4bc0-43a2-a0dd-22e431655034";
    const deliveryId="child-delivery:f48eaeab-a237-4ce6-9519-7bb258deac1f";
    const dispatch=this.store.selectOne("SELECT parent_worker_session_id,progress_batch_id FROM session_coordination_dispatches WHERE dispatch_id=?",[dispatchId]);
    if (!dispatch) return;
    const prior=this.store.selectOne("SELECT request_json FROM execution_checklist_operations WHERE worker_session_id=? AND operation_id='child-git-final-1'",[dispatch.parent_worker_session_id]);
    if (!prior) return;
    const before=JSON.parse(prior.request_json);
    const plan=this.checklists.read(dispatch.parent_worker_session_id,{planId:before.planId});
    const step=plan?.steps.find(s=>s.stepId===before.itemId);
    if (before.status!=="blocked" || !before.reason || step?.status!=="completed" ||
        step.assignment?.dispatchId!==dispatchId || step.completionEvidence?.deliveryOperationId!==deliveryId) return;
    step.status=before.status;
    step.reason=before.reason;
    delete step.assignment;
    delete step.completionEvidence;
    plan.lifecycle="active";
    plan.revision++;
    const runtime=this.repository.runtime(plan.planId);
    if (runtime?.state==="completed") this.repository.saveRuntime(plan.planId,{...runtime,state:"needs_attention",
      finalized:false,reason:before.reason,nextStepIds:[step.stepId]});
    this.store.db.run("DELETE FROM execution_plan_batches WHERE batch_id=? AND plan_id=?",[dispatch.progress_batch_id,plan.planId]);
    this.checklists.save(plan);
    this.checklists.publish(plan);
    const session=this.store.getLogicalSession(plan.logicalSessionId);
    if (session && !plan.steps.some(s=>s.assignment)) this.store.removeItem(session.legacySessionId,`coordination-progress:${plan.planId}`);
    else this.coordinator?.progress?.refreshGroup(plan.planId);
  }
  recover(after='') {
    if(this.readOnly)return;
    if (!after) this.store.runDataMigrationOnce("restore-confirmed-misassigned-delivery-v1",()=>this.repairMisassignedDelivery());
    const page=this.repository.activePage(after);
    for(const plan of page){
      const runtime=this.repository.runtime(plan.planId),operation=runtime.operationId&&this.store.getAgentTask(runtime.operationId);
      const original=!runtime.operationId&&runtime.sourceOperationId&&this.store.getAgentTask(runtime.sourceOperationId);
      if(runtime.pauseReason==='user'||runtime.state==='cancelled'||runtime.pauseReason==='budget'&&verificationPauseForPlan(this.store,plan,runtime))continue;
      if(manualChildHold(this.store,plan.workerSessionId)||runtime.reason===MANUAL_CHILD_STOP_MESSAGE){this.changed(plan);continue;}
      if(['failed','cancelled'].includes(this.operationFact(operation||original,[])?.status))
        this.update(plan,{...runtime,state:'needs_attention',reason:'原执行已失败、中断或结果不确定。请先核对已有结果，再明确继续；不会自动重放。'});
      else this.changed(plan);
    }
    const nextCursor=page.length===100?page.at(-1).planId:null;
    if(nextCursor)this.scheduleRecovery?.(nextCursor);
    return {nextCursor};
  }
  prepareEvent(type, payload) {
    const updates = [], wake = new Set();
    const changes = {
      update: (plan, runtime, patch, publish = false) => {
        updates.push({ planId: plan.planId, workerSessionId: plan.workerSessionId, revision: plan.revision, runtime, patch, publish });
      },
      changed: plan => { for (const id of this.affectedPlans(plan)) wake.add(id); },
      child: (parentId, childId, dispatchId, createdAt) => {
        for(const id of this.childPlanIds(parentId,childId,dispatchId,createdAt))wake.add(id);
      },
      dependency: (kind, id) => {
        if (id) for (const row of this.store.selectAll(
          'SELECT DISTINCT plan_id FROM execution_checklist_waits WHERE kind=? AND resource_id=?', [kind, id])) wake.add(row.plan_id);
      }
    };
    if (type === 'turn.settled') this.collectSettledTurn(payload, changes);
    else this.collectRuntimeEvent(type, payload, changes);
    return { updates, wake: [...wake] };
  }

  applyEvent({ updates, wake }) {
    // The Store owns the write transaction. Check every target before the first
    // mutation so a concurrent edit cannot cause a partially applied event.
    const plans = [];
    for (const update of updates) {
      const plan = this.repository.get(update.workerSessionId, { planId: update.planId });
      if (plan?.revision !== update.revision ||
          JSON.stringify(this.repository.runtime(update.planId)) !== JSON.stringify(update.runtime)) return false;
      plans.push(plan);
    }
    updates.forEach((update, index) => {
      const runtime = { ...update.runtime, ...update.patch };
      if (update.publish) this.update(plans[index], runtime);
      else this.repository.saveRuntime(update.planId, runtime);
    });
    for (const id of wake) this.schedule(id);
    return true;
  }

  collectRuntimeEvent(type,payload,changes){
    if(type==='SessionCoordinationRequestChanged'&&payload.status==='cancelled'){
      const request=this.store.selectOne('SELECT operation_id FROM coordination_requests WHERE request_id=?',[payload.requestId]);
      if(request)for(const row of this.store.selectAll("SELECT p.body_json,r.body_json AS runtime_json FROM execution_checklist_plans p JOIN execution_checklist_runtime r USING(plan_id) WHERE r.enabled=1 AND json_extract(r.body_json,'$.sourceOperationId')=?",[request.operation_id])){
        const plan=JSON.parse(row.body_json),runtime=this.repository.runtime(plan.planId);
        changes.update(plan,runtime,{state:'paused_user',pauseReason:'user',generation:runtime.generation+1},true);
      }
    }
    if(type==='SessionCoordinationCompleted'||type==='AgentWorkFailed'||type==='AgentWorkCompleted'){
      if(payload.continuationOperationId)return;
      const sessionId=payload.sessionId??payload.task?.sessionId;
      const turnId=payload.turnId??payload.task?.targetTurnId;
      const session=sessionId&&this.store.getSession(sessionId);
      const terminal=session&&turnId&&this.store.selectOne('SELECT execution_status FROM session_turns WHERE session_id=? AND turn_id=? ORDER BY started_at DESC LIMIT 1',[session.id,turnId]);
      const operation=payload.task??(sessionId&&turnId&&this.store.getAgentTaskForTurn(sessionId,turnId));
      // A retired checklist continuation is an old generation that was already
      // replaced by a newer operationId. Its failed dispatch is an expected
      // side effect of that replacement, not a signal to drive the plan again.
      // Feeding it back would enqueue sequence+1, retire that one in turn, and
      // self-sustain an unbounded retry loop.
      const link=operation?.source?.checklistContinuation;
      if(link&&operation.status==='failed'&&operation.source?.dispatchBlock?.code==='CHECKLIST_CONTINUATION_RETIRED'){
        const liveRuntime=this.repository.runtime(link.planId);
        if(liveRuntime&&liveRuntime.operationId!==operation.operationId)return;
      }
      if(session&&turnId)this.collectSettledTurn({session,event:{type:terminal?.execution_status==='failed'||operation?.status==='failed'||payload.item?.status==='failed'?'turn.failed':terminal?.execution_status==='cancelled'||operation?.status==='cancelled'?'turn.cancelled':'turn.completed',turnId,payload}},changes);
      else if(operation?.operationId)changes.dependency('operation',operation.operationId);
    }
    if(type==='VerificationBudgetChanged' && payload.instructionId && payload.workerSessionId) {
      for(const row of this.store.selectAll(`SELECT p.body_json FROM execution_checklist_plans p JOIN execution_checklist_runtime r USING(plan_id)
        WHERE p.worker_session_id=? AND r.enabled=1 AND r.state NOT IN ('completed','cancelled','paused_user')
          AND (r.state='paused_budget' OR ?=1)
          AND COALESCE(json_extract(r.body_json,'$.budgetSessionId'),p.owner_session_id)=?`,
      [payload.workerSessionId,Number(payload.paused===true),payload.instructionId]))changes.changed(JSON.parse(row.body_json));
    }
    if(type==='WorkerSessionChanged' && payload.action==='coordination-state' && payload.workerSessionId){
      // Progress refresh following the purge carries the parent's ID. Only
      // wake plans that are actually waiting on a terminal dispatch.
      const rows=this.store.selectAll(`SELECT DISTINCT w.plan_id FROM session_coordination_dispatches d
        JOIN execution_checklist_waits w ON w.kind='dispatch' AND w.resource_id=d.dispatch_id
        JOIN execution_checklist_runtime r ON r.plan_id=w.plan_id
        WHERE d.parent_worker_session_id=? AND d.status IN ('completed','failed','cancelled')
          AND r.enabled=1 AND r.state='waiting_dependency'`,[payload.workerSessionId]);
      for(const row of rows)changes.changed({planId:row.plan_id,steps:[]});
    }
    if(type.startsWith('ChildTaskDelivery')||type==='WorkerSessionChanged'){
      const delivery=payload.delivery??payload.operation;
      const child=delivery?.workerSessionId??payload.entity?.id??payload.task?.workerSessionId??payload.workerSessionId??payload.task?.id;
      const parent=delivery?.parentWorkerSessionId??payload.task?.parentWorkerSessionId??payload.parentWorkerSessionId
        ??payload.entity?.parent_logical_session_id??payload.entity?.parentWorkerSessionId??this.store.getWorkerSession(child??'')?.parent_logical_session_id;
      if (parent && child) {
        const dispatch=delivery?.createdAt && this.deliveryDispatch(parent,child,delivery.createdAt);
        changes.child(parent,child,dispatch?.dispatch_id,delivery?.createdAt);
      }
    }
  }
}
