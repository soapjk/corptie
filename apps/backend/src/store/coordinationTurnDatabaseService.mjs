import { ordinaryWorker } from "./coordinationWorkerSession.mjs";
import { childCreationSource } from "./childCreationSource.mjs";
import { coordinationDelegation, requiresCoordinationReview } from "../domain/coordinationDelegation.mjs";
import {validateCoordinationPlan} from "../domain/coordinationPlanContract.mjs";
import { isMainThread } from "node:worker_threads";
import { checklistContinuationCovered, checklistStepCoverage, eligibleChecklistSteps, validateChecklistDependencies } from "../domain/executionChecklistPolicy.mjs";
import { RESTART_INTERRUPTION } from "./startupExecutionRepair.mjs";
const failure=(code,message)=>Object.assign(new Error(message),{code,statusCode:409,dispatchState:'not_sent'});
export class CoordinationTurnDatabaseService {
  constructor({store,dispatch,checklists=null,continuations=null,emitEvent=()=>{},resolveReference,effect,settleTerminal}) {
    if(isMainThread)throw new Error('Coordination turn decisions require the central database Worker.');
    Object.assign(this,{store,dispatch,checklists,continuations,emitEvent,resolveReference,effect,settleTerminal});
  }
  taskFor(reference) {
    const session = this.store.getSession(reference.sessionId);
    const task = session?.sessionKind === "worker" && session.workerSessionId ? this.store.getWorkerSession(session.workerSessionId) : null;
    if (!task || task.project_id !== session.projectId) return null;
    if (task.legacy_session_id === session.id) return task.id === reference.logicalSessionId ? task : null;
    const route = reference.logicalSessionId && this.store.getLogicalSession(reference.logicalSessionId);
    return route?.legacySessionId === session.id && coordinationDelegation(this.store,reference.logicalSessionId)?.workerSessionId === task.id ? task : null;
  }
  reportAssignments(task,ownerId,source) {
    if (!this.checklists || source?.type !== "mailbox_event") return [];
    const ids = this.dispatch.progress?.reportDispatches(source) ?? [];
    if (!ids.length && !source.mailboxMessageId && source.coordinationDispatchId) ids.push(source.coordinationDispatchId);
    if (!ids.length && source.mailboxMessageId && source.coordinationPurpose === "shadow_report") {
      const mail = this.store.selectOne("SELECT authorization_json FROM session_mailbox_messages WHERE message_id=?", [source.mailboxMessageId]);
      const auth = mail && JSON.parse(mail.authorization_json);
      if (auth?.observedOperationId && auth.mainSessionId === ownerId) {
        const root = this.checklists.instructionRoot(auth.observedOperationId);
        const dispatch = root && this.store.selectOne(`SELECT dispatch_id FROM session_coordination_dispatches
          WHERE parent_worker_session_id=? AND target_worker_session_id=? AND operation_id=?`,[task.id,auth.childWorkerSessionId,root.instructionId]);
        if (dispatch) ids.push(dispatch.dispatch_id);
      }
    }
    return this.checklists.repository.assignments(task.id, ids, {ownerId,activeOnly:false});
  }
  executionContext(task,ownerId,source,request) {
    if(!this.checklists)return null;
    const repository=this.checklists.repository;
    const explicitPlan = source?.checklistContinuation?.planId ?? source?.executionPlanId;
    if (source?.checklistContinuation?.planId && source.executionPlanId && source.executionPlanId!==explicitPlan)
      throw failure("CHECKLIST_DISPATCH_BINDING_INVALID","本次续执行的清单标识不一致。");
    // A channel sender or a Session's latest checklist is not an instruction identity.
    const links = !explicitPlan && !request ? this.reportAssignments(task,ownerId,source) : [];
    const plans = new Set(links.map(link => link.planId));
    const id = explicitPlan ?? (plans.size === 1 ? links[0].planId : null);
    const root = request?.operation_id && this.checklists.instructionRoot?.(request.operation_id);
    const instructionId = root?.instructionId ?? request?.message_id;
    const plan = id ? this.checklists.read(task.id,{planId:id})
      : instructionId ? this.checklists.read(task.id,{instructionId}) : null;
    if (!plan || plan.logicalSessionId !== ownerId) {
      if(explicitPlan)throw failure('CHECKLIST_CONTINUATION_RETIRED','原执行清单已失效或不属于当前任务会话。');
      return null;
    }
    const runtime=repository.runtime(plan.planId);
    const link=source?.checklistContinuation;
    if (runtime?.state === "cancelled" || link && (runtime?.pauseReason || link.generation!==runtime?.generation ||
        link.stepIds?.length && !plan.steps.some(s=>link.stepIds.includes(s.stepId) && s.status!=="completed"
          && (s.executionRevision??0)===(link.stepRevisions?.[s.stepId]??0)))) {
      if(explicitPlan)throw failure('CHECKLIST_CONTINUATION_RETIRED','原执行清单已暂停或已被替代。');
      return null;
    }
    const original=runtime?.sourceOperationId&&this.store.getAgentTask(runtime.sourceOperationId);
    return {plan:this.checklists.display(plan),runtime,originalInstruction:original?{operationId:original.operationId,text:original.text}:null,
      verification:this.dispatch.verificationBudget?.stateForOperation(runtime?.sourceOperationId)??null,
      manualChildWaits:this.continuations?.manualChildWaits?.(plan)??[],
      coverage:this.continuations?.coverage(plan,runtime??{})??[],waits:repository.waits(plan.planId)};
  }
  boundStepIds(output,current) {
    if (current && current.lifecycle !== "completed") {
      const bound = new Set();
      const eligible = new Set(eligibleChecklistSteps(current.steps,current.continuation?.mode==="fixed").map(step => step.stepId));
      const steps = output.items.map(item => {
        const binding = item.checklistBinding;
        if (item.action === "request_reclamation") return null;
        if (!binding && current.continuation?.mode === "fixed")
          throw failure("CHECKLIST_FIXED_SCOPE","固定清单的派发必须关联原事项。");
        if (!binding) return null;
        const step = current.steps.find(step => step.stepId === binding.stepId);
        if (binding.planId !== current.planId || !step || bound.has(step.stepId) || !eligible.has(step.stepId)) {
          throw failure("CHECKLIST_DISPATCH_BINDING_INVALID","派发指定的清单事项不属于本次请求或尚不可执行。");
        }
        bound.add(step.stepId);
        return step.stepId;
      });
      return steps;
    }
    if (output.items.some(item => item.action!=="request_reclamation" && item.checklistBinding))
      throw failure("CHECKLIST_DISPATCH_BINDING_INVALID","本次请求没有可继续的指定清单。");
    return null;
  }
  ensureDispatchPlan(task,reference,ownerId,source,request,turnId,output,current) {
    if(!this.checklists)return null;
    const work = output.items.filter(item => item.action !== "request_reclamation");
    if (!work.length) return null;
    if (current?.lifecycle==="completed" && current.continuation?.mode==="fixed")
      throw failure("CHECKLIST_FIXED_SCOPE","已完成的固定清单不能继续扩项。");
    const stepIds=this.boundStepIds(output,current);
    if(stepIds)return {plan:current,stepIds};
    if (!request && source?.type==="mailbox_event" && (source.coordinationPurpose || source.checklistContinuation)) return null;
    const owner=this.store.getLogicalSession(ownerId),latest=this.checklists.read(task.id);
    const steps=work.map(item=>({text:(item.title||this.store.getWorkerSession(item.workerSessionId)?.title||item.text).slice(0,120),condition:item.text.slice(0,2000),phase:'implementation'}));
    if(output.verificationRequired)steps.push({text:'集中集成验证与交付',condition:'全部开发完成后统一验证，复用仍有效的通过结果，并完成交付。',phase:'verification'});
    const sourceOperationId=request?.operation_id??this.store.getRunningAgentTaskForSession(reference.sessionId)?.operationId??null;
    const created = this.checklists.mutate(task.id,{action:'create',operationId:`${turnId}:execution-plan`,expectedRevision:latest?.revision??0,steps},
      {model:true,logicalSessionId:reference.logicalSessionId,ownerLogicalSessionId:ownerId,instructionId:request?.message_id??sourceOperationId??turnId,
        sourceOperationId,turnId,bindingId:owner.activeBinding.bindingId}).checklist;
    let index=0;
    return {plan:created,stepIds:output.items.map(item=>item.action==="request_reclamation"?null:created.steps[index++].stepId)};
  }
  continuationGaps(task,ownerId,source,output,targets=[],turnId,scope) {
    if (!this.checklists) return [];
    const context=this.executionContext(task,ownerId,source,null);
    let proposed;
    // Give the planner actionable feedback before any operation is admitted.
    // Admission repeats the same validation against the current database state.
    try {
      if (output.kind==="dispatch") this.boundStepIds(output,context?.plan);
      this.checkDecisionScope(output,context?.plan);
      proposed=this.checkedWaits(task,ownerId,context,output,turnId,scope);
    } catch(error) {
      if (!["CHECKLIST_INVALID_DEPENDENCY","CHECKLIST_DEPENDENCY_CYCLE","CHECKLIST_DISPATCH_BINDING_INVALID","CHECKLIST_DECISION_SCOPE_INVALID"].includes(error.code)) throw error;
      return [{code:error.code,reason:error.message,stepId:null,workerSessionId:task.id,...error.dependency}];
    }
    if (!context || context.runtime?.pauseReason) return [];
    const {plan,coverage,manualChildWaits,waits}=context;
    const facts=coverage.filter(f=>!turnId || f.turnId!==turnId);
    const held=new Set(manualChildWaits.map(wait=>wait.stepId));
    const existing=new Map(waits.map(wait=>[wait.stepId,wait]));
    const valid=new Set(proposed.writes.map(w=>w.stepId));
    const reviewed=new Map(targets.map(t=>[t.dispatchId,t]));
    const gaps=[];
    for (const step of eligibleChecklistSteps(plan.steps,plan.continuation?.mode==="fixed")) {
      const workerSessionId=step.assignment?.workerSessionId;
      if (held.has(step.stepId) || checklistStepCoverage(step,facts)) continue;
      const target=reviewed.get(step.assignment?.dispatchId);
      if (target && target.workerSessionId===workerSessionId && (output.progressUpdates.some(u=>u.workerSessionId===workerSessionId && u.outcome==='ready')
          || output.kind==='deliver' && output.items[0]?.workerSessionId===workerSessionId)) continue;
      if (output.kind==='dispatch' && output.items.some(item=>item.action==='request_reclamation'
          ? workerSessionId && item.workerSessionId===workerSessionId
          : item.checklistBinding?.planId===plan.planId && item.checklistBinding.stepId===step.stepId)) continue;
      const wait=existing.get(step.stepId);
      if (wait && this.continuations.waitState(wait)==='waiting') continue;
      if (valid.has(step.stepId)) continue;
      // A successful dependency is not proof of completion. Leave the next
      // action to drive() when this review can independently settle a result.
      if (proposed.resolved.has(step.stepId) && targets.some(t=>output.progressUpdates.some(u=>
          u.workerSessionId===t.workerSessionId && u.outcome) || output.kind==='deliver' && output.items[0]?.workerSessionId===t.workerSessionId)) continue;
      if (output.decisionRequest && output.decisionRequest.category!=='engineering' && output.decisionRequest.stepIds.includes(step.stepId)) continue;
      gaps.push({stepId:step.stepId,workerSessionId:workerSessionId??null,reason:'未完成事项没有有效执行、可恢复依赖或真实用户问题。请派发实际后续工作；不要只重复汇报。'});
    }
    return gaps;
  }
  checkDecisionScope(output,plan) {
    if (output.decisionRequest?.stepIds.some(id=>!plan?.steps.some(step=>step.stepId===id)))
      throw failure("CHECKLIST_DECISION_SCOPE_INVALID","决策关联的事项不属于本次请求。");
  }
  checkedWaits(task,ownerId,context,output,turnId,scope) {
    const writes=[],resolved=new Set();
    const proposed=output.continuationPlans.filter(p=>p.action==='wait');
    const decisionSteps=output.decisionRequest?.stepIds??[];
    if (!output.continuationPlans.length && !decisionSteps.length) return {writes,resolved};
    let current=output.continuationPlans[0];
    const invalid=(message,code='CHECKLIST_INVALID_DEPENDENCY')=>{
      const {stepId,resourceKind,resourceId}=current??{};
      throw Object.assign(failure(code,message),{dependency:{stepId,resourceKind,resourceId}});
    };
    const plan=context?.plan;
    if (!plan || scope && (scope.planId!==plan.planId || scope.generation!==context.runtime?.generation))
      invalid('当前请求没有可关联的有效执行清单。');
    const all=new Map(plan.steps.map(s=>[s.stepId,s]));
    const steps=new Map(eligibleChecklistSteps(plan.steps,plan.continuation?.mode==="fixed").map(s=>[s.stepId,s]));
    const sameStep=step=>{
      if (!step) return false;
      if (!scope) return true;
      const before=scope.steps?.[step.stepId];
      return before && before.revision===(step.executionRevision??0) &&
        before.dispatchId===step.assignment?.dispatchId && before.workerSessionId===step.assignment?.workerSessionId;
    };
    for (current of output.continuationPlans) {
      const step=all.get(current.stepId);
      if (!sameStep(step) || !steps.has(current.stepId) && step.status!=='completed' ||
          current.dependencyPlanId && current.dependencyPlanId!==plan.planId)
        invalid('续作事项不属于本次可执行范围，或定义、派发已经变化。');
    }
    const active=new Map(context.waits.filter(w=>this.continuations.waitState(w)==='waiting').map(w=>[w.stepId,w]));
    const used=new Set(output.items.filter(i=>i.action!=="request_reclamation").map(i=>i.checklistBinding?.stepId).filter(Boolean));
    for (const id of decisionSteps) {
      current={stepId:id,resourceKind:"decision"};
      if (!steps.has(id) || !sameStep(steps.get(id)) || used.has(id) || active.has(id) && active.get(id).kind!=='decision')
        invalid('待答复问题与当前事项或已有依赖冲突。');
      used.add(id);
    }
    const edges=new Map(active);
    for (current of proposed) {
      const {stepId,resourceId,resourceKind:kind,dependencyPlanId,workerSessionId}=current;
      const step=all.get(stepId);
      if (!step || !resourceId || used.has(stepId)) invalid('等待事项须为当前清单中可执行且未重复指定的事项。');
      if (workerSessionId && workerSessionId!==task.id && workerSessionId!==step.assignment?.workerSessionId || dependencyPlanId && dependencyPlanId!==plan.planId)
        invalid('等待的任务或清单与当前事项不匹配。');
      used.add(stepId);
      const assignment=step.assignment;
      const value={stepId,kind,resourceId,workerSessionId:task.id,dependencyPlanId};
      if (assignment && (assignment.executionRevision??0)!==(step.executionRevision??0) && ['operation','dispatch'].includes(kind))
        invalid('该派发属于修改前的清单事项。');
      if (kind==='operation') {
        const op=this.store.getAgentTask(resourceId);
        const session=op && this.store.getSession(op.sessionId);
        const dispatch=assignment?.dispatchId && this.dispatch.get(assignment.dispatchId);
        const owned=session?.workerSessionId===task.id && resourceId===context.runtime?.sourceOperationId;
        const assigned=dispatch && dispatch.parent_worker_session_id===task.id && session?.workerSessionId===dispatch.target_worker_session_id
          && (resourceId===dispatch.operation_id || this.checklists.instructionRoot?.(resourceId)?.instructionId===dispatch.operation_id);
        if (!session || !owned && !assigned || turnId && op.targetTurnId===turnId || resourceId===context.runtime?.operationId)
          invalid('等待的执行须属于当前事项，且不能等待本轮执行。');
      } else if (kind==='dispatch') {
        const dispatch=this.dispatch.get(resourceId);
        if (!dispatch || dispatch.parent_worker_session_id!==task.id || !(assignment?.dispatchId===resourceId ||
            assignment?.workerSessionId && assignment.workerSessionId===dispatch.target_worker_session_id && JSON.parse(dispatch.request_json).action==='request_reclamation'))
          invalid('等待的派发不属于当前清单事项。');
      } else if (kind==='step') {
        if (dependencyPlanId!==plan.planId || !sameStep(all.get(resourceId)))
          invalid('只能等待同一清单中的事项。');
      } else if (kind==='decision') {
        const d=this.dispatch.shadow?.decisions?.get(resourceId);
        if (!d || d.mainId!==ownerId || d.planId!==plan.planId || !d.stepIds?.includes(stepId))
          invalid('等待的问题不属于当前事项。');
      } else invalid('请选择明确的执行、派发、清单或待答复问题。');
      const previous=active.get(stepId);
      if (previous && (previous.kind!==kind || previous.resourceId!==resourceId)) invalid('该事项已有未结束的等待。');
      if (previous) continue;
      if (kind==='step') edges.set(stepId,value);
      const state=this.continuations.waitState(value,all);
      if (state==='succeeded' || step.status==='completed' && state==='waiting') {
        resolved.add(stepId);
        continue;
      }
      if (state!=='waiting') invalid(({failed:'等待的执行失败或被拒绝。',cancelled:'等待目标已取消或被替换。',missing:'等待目标已移除。'})[state]);
      writes.push(value);
    }
    if (proposed.some(w=>w.resourceKind==='step')) {
      try {
        validateChecklistDependencies(plan.steps.map(step=>{
          const wait=edges.get(step.stepId);
          return wait?.kind==='step' ? {...step,dependsOnStepIds:[...(step.dependsOnStepIds??[]),wait.resourceId]} : step;
        }));
      } catch(error) {
        current=proposed.find(p=>p.resourceKind==='step' && p.stepId===error.stepId)??proposed.find(p=>p.resourceKind==='step');
        invalid(error.message,error.code);
      }
    }
    return {writes,resolved};
  }
  enabled(reference, source = null) {
    if (this.requests?.forShadow(reference.logicalSessionId)) return false;
    // Only host-owned review/continuation operations need structured planner receipts.
    if (this.dispatch.shadow?.forShadow(reference.logicalSessionId)) {
      return requiresCoordinationReview(source);
    }
    return this.taskFor(reference)?.coordination_enabled === 1;
  }
  state(reference) {
    const shadow=this.dispatch.shadow?.summary(reference.logicalSessionId),requests=this.requests?.index(reference.logicalSessionId,null,{activeOnly:true,limit:100})??[];
    return {enabled:this.enabled(reference),shadow,requests,unsettled:this.store.listUnsettledSessionTurns(reference.sessionId)};
  }
  policyChanged(workerSessionId) {
    for(const row of this.store.selectAll("SELECT operation_id FROM agent_operations WHERE status='queued' AND json_extract(source_json,'$.coordinationContinuation.workerSessionId')=?",[workerSessionId])){
      const operation=this.store.getAgentTask(row.operation_id),logical=this.store.getLogicalSessionByLegacySessionId(operation.sessionId);
      if(this.dispatch.shadow?.forShadow(logical?.logicalSessionId))continue;
      this.store.updateAgentTask(operation.operationId,{status:'cancelled',lastError:'COORDINATION_POLICY_CHANGED'});
      this.store.db.run("UPDATE session_mailbox_messages SET disposition='ignored',updated_at=? WHERE operation_id=?",[new Date().toISOString(),operation.operationId]);
    }
  }
  continuationFor(reference, context) {
    const supplied = context.options?.agentTask;
    if (!supplied?.source?.coordinationContinuation) return null;
    // Resume only the server-owned queue record, never a cursor supplied in a
    // chat message or a stale copy of an operation from another Session.
    const operation = this.store.getAgentTask(supplied.operationId);
    const checkpoint = operation?.source?.coordinationContinuation;
    const task = this.taskFor(reference);
    if (!checkpoint || checkpoint.version !== 1 || operation.sessionId !== reference.sessionId
      || checkpoint.logicalSessionId !== reference.logicalSessionId || checkpoint.workerSessionId !== task?.id
      || checkpoint.projectId !== task?.project_id || (!this.dispatch.shadow?.forShadow(reference.logicalSessionId) && task?.coordination_enabled !== 1)
      || !["queued", "running"].includes(operation.status)
      || !this.store.getSessionTurn(reference.sessionId, checkpoint.rootBindingId, checkpoint.rootTurnId)) {
      throw failure("COORDINATION_CONTINUATION_RETIRED", "协调续作已取消、所属会话变化或原请求不存在；不会退回普通开发执行。");
    }
    return { operation, checkpoint };
  }
  queueContinuation(reference, checkpoint) {
    const operationId = `${checkpoint.rootTurnId}:continue:${checkpoint.segment + 1}`;
    const session = this.store.getSession(reference.sessionId);
    const next = { ...checkpoint, segment: checkpoint.segment + 1, phase: "reading" };
    const result = this.dispatch.mailbox.enqueueExternalOperation({ operationId,
      sessionId: reference.sessionId, agentId: session.agentId, kind: "user", priority: 10,
      localVisibility: "status_only", text: checkpoint.originalSource?.coordinationPurpose === "shadow_report"
        ? "继续核对子任务执行结果" : "继续处理已保存的协调查询", source: {
        type: "mailbox_event", coordinationContinuation: next
      } }, { sourceType: "system", authorization: {
        ownerLogicalSessionId: reference.logicalSessionId, sourceId: operationId, purpose: "coordination_continuation"
      } });
    // New messages are woken by attachPendingOperation after commit.
    // Only reuse an existing job if there is proof it was never dispatched.
    if(!result.inserted && result.task.status==='queued' && this.isUnsentContinuation(result.task))
      this.effect("queue.wake",{sessionId:result.task.sessionId,operationId:result.task.operationId});
    return result.task;
  }
  isUnsentContinuation(operation) {
    const { source, operationId } = operation;
    const saved = source.coordinationContinuation;
    if (source.type !== "mailbox_event" || saved?.version !== 1 || saved.phase !== "reading"
      || !Number.isInteger(saved.segment) || saved.segment < 1 || operationId !== `${saved.rootTurnId}:continue:${saved.segment}`
      || operation.startedAt || operation.targetTurnId || source.mailboxDispatchAttempted
      || source.deleted || source.withdrawnMessage || operation.executionEvidence?.cancellation) return false;
    return Boolean(this.store.selectOne(`SELECT 1 FROM session_mailbox_messages
      WHERE operation_id=? AND message_id=? AND recipient_session_id=? AND source_type='system' AND source_id=?
        AND disposition='pending' AND adopted_turn_id IS NULL AND json_extract(authorization_json,'$.purpose')='coordination_continuation'
        AND json_extract(authorization_json,'$.ownerLogicalSessionId')=recipient_session_id
        AND json_extract(authorization_json,'$.sourceId')=source_id`, [operationId, source.mailboxMessageId, saved.logicalSessionId, operationId]));
  }
  shadowReviewReference(operation, saved) {
    const root = this.store.getSessionTurn(operation.sessionId, saved.rootBindingId, saved.rootTurnId);
    const rootFailure = root?.failure_json && JSON.parse(root.failure_json);
    if (!root || (root.execution_status === "cancelled" && rootFailure?.code !== "COORDINATION_READ_INTERRUPTED")) return null;
    if (!this.dispatch.pendingShadowReview(saved.logicalSessionId, saved.originalSource?.mailboxMessageId,
      { requirementChanged: rootFailure?.code === "SHADOW_REQUIREMENT_CHANGED" })) return null;
    const reference = this.resolveReference(saved.logicalSessionId);
    const task = this.taskFor(reference);
    if (reference.sessionId !== operation.sessionId || reference.bindingId !== saved.rootBindingId
      || task?.id !== saved.workerSessionId || task.project_id !== saved.projectId) return null;
    return reference;
  }
  *recoverableShadowReviews(mainId = null, planId = null) {
    // Recover a still-current review through its original mailbox receipt.
    const rows = this.store.selectAll(`SELECT op.operation_id, t.failure_json
      FROM coordination_shadow_sessions sh CROSS JOIN logical_sessions l ON l.logical_session_id=sh.shadow_session_id
      CROSS JOIN agent_operations op ON op.session_id=l.legacy_session_id AND op.status='failed'
      CROSS JOIN session_turns t ON t.session_id=op.session_id AND t.turn_id=op.target_turn_id
        AND t.binding_id=json_extract(op.source_json,'$.coordinationContinuation.rootBindingId')
      WHERE sh.state='ready' ${mainId ? "AND sh.main_session_id=?" : ""}
        AND t.execution_status='failed' AND json_extract(t.failure_json,'$.code') IN ('COORDINATION_MODEL_TIMEOUT','COORDINATION_TOTAL_TIMEOUT','SHADOW_REQUIREMENT_CHANGED','CHECKLIST_INVALID_DEPENDENCY')
        AND json_extract(op.source_json,'$.coordinationContinuation.originalSource.coordinationPurpose') IN ('shadow_report','shadow_delivery_blocked')
        AND NOT EXISTS (SELECT 1 FROM agent_operations next
          WHERE next.operation_id=json_extract(op.source_json,'$.coordinationContinuation.rootTurnId') || ':continue:' ||
            (json_extract(op.source_json,'$.coordinationContinuation.segment')+1))`, mainId ? [mainId] : []);
    for (const row of rows) {
      const operation = this.store.getAgentTask(row.operation_id);
      const saved = operation.source.coordinationContinuation;
      if (planId && saved.failedWait?.planId!==planId) continue;
      if (saved.version !== 1 || operation.executionEvidence?.cancellation || (!mainId && saved.segment !== 0)) continue;
      // Older hosts stored only "failed", but stamped this precise diagnostic
      // themselves before any admission. A general failure gives no replay proof.
      const failure = JSON.parse(row.failure_json);
      const legacy = saved.phase === "failed" && saved.segment === 0 && saved.successfulReads === 0
        && /^第 1 轮模型规划超时[（。].*已成功完成 0 次只读查询。本轮尚未受理新的派发或清理操作。$/u.test(failure.message);
      const dependency = failure.code==="CHECKLIST_INVALID_DEPENDENCY";
      if (dependency) {
        if (!saved.failedWait || saved.originalSource.coordinationPurpose!=="shadow_report") continue;
        const plan=this.checklists.read(saved.workerSessionId,{planId:saved.failedWait.planId});
        const runtime=plan && this.checklists.repository.runtime(plan.planId);
        if (!plan || plan.revision<=saved.failedWait.revision || !runtime || runtime.pauseReason || runtime.state==="cancelled") continue;
        const failed=this.store.selectAll(`SELECT dispatch_id FROM session_coordination_dispatches
          WHERE parent_worker_session_id=? AND report_message_id=? AND status='blocked' AND error_code='CHILD_REVIEW_FAILED'`,
          [saved.workerSessionId,saved.originalSource.mailboxMessageId]);
        if (!failed.some(row=>this.dispatch.shadow.reviewTarget(row.dispatch_id,saved.workerSessionId,saved.originalSource.mailboxMessageId,true))) continue;
      }
      const revised = dependency || failure.code === "SHADOW_REQUIREMENT_CHANGED";
      if (revised) {
        if (saved.segment !== 0 || saved.phase !== "failed") continue;
      } else if (saved.phase !== "review_timeout" && !legacy) continue;
      const reference = this.shadowReviewReference(operation, saved);
      if (!reference) continue;
      yield { reference, saved:revised ? {...saved, readResults:[], pendingQueries:[], successfulReads:0} : saved, code:failure.code };
    }
    if (planId) return;
    // Older startup sweeps failed even untouched system mail. The root may
    // already be completed because it successfully handed off to this segment.
    const interrupted = this.store.selectAll(`SELECT op.operation_id
      FROM coordination_shadow_sessions sh CROSS JOIN logical_sessions l ON l.logical_session_id=sh.shadow_session_id
      CROSS JOIN agent_operations op ON op.session_id=l.legacy_session_id AND op.status='failed'
      WHERE sh.state='ready' ${mainId ? "AND sh.main_session_id=?" : ""}
        AND op.started_at IS NULL AND op.target_turn_id IS NULL
        AND json_extract(op.source_json,'$.coordinationContinuation.originalSource.coordinationPurpose') IN ('shadow_report','shadow_delivery_blocked')
        AND NOT EXISTS (SELECT 1 FROM agent_operations next
          WHERE next.operation_id=json_extract(op.source_json,'$.coordinationContinuation.rootTurnId') || ':continue:' ||
            (json_extract(op.source_json,'$.coordinationContinuation.segment')+1))`, mainId ? [mainId] : []);
    for (const row of interrupted) {
      const operation = this.store.getAgentTask(row.operation_id);
      if (!operation.lastError?.endsWith(RESTART_INTERRUPTION) || !this.isUnsentContinuation(operation)) continue;
      const saved = operation.source.coordinationContinuation;
      const reference = this.shadowReviewReference(operation, saved);
      if (reference) yield { reference, saved, operation, code: "PROCESS_RESTART_INTERRUPTED" };
    }
  }
  recoverPendingShadowReviews(mainId = null, onQueued = null, planId = null) {
    const register=(sessionId,operationId)=>{this.effect("queue.wake",{sessionId,operationId});onQueued?.(sessionId,operationId);};
    let count = 0;
    for (const {reference, saved, operation} of this.recoverableShadowReviews(mainId,planId)) {
      let next;
      if (!operation && saved.originalSource.coordinationPurpose==="shadow_report") {
        // Restore only a host inspection failure with the original result
        // receipt. An explicit needs_work verdict is never recoverable here.
        for (const row of this.store.selectAll(`SELECT dispatch_id FROM session_coordination_dispatches
            WHERE parent_worker_session_id=? AND report_message_id=? AND status='blocked' AND error_code='CHILD_REVIEW_FAILED'`,
            [saved.workerSessionId,saved.originalSource.mailboxMessageId])) {
          if (this.dispatch.shadow.reviewTarget(row.dispatch_id,saved.workerSessionId,saved.originalSource.mailboxMessageId,true))
            this.store.db.run("UPDATE session_coordination_dispatches SET status='completed',error_code=NULL,error_message=NULL WHERE dispatch_id=?",[row.dispatch_id]);
        }
      }
      if (operation) {
        const { dispatchBlock, ...source } = operation.source;
        next = this.store.updateAgentTask(operation.operationId, { status: "queued", source, lastError: null });
      } else {
        next = this.queueContinuation(reference, saved);
      }
      if (operation) register(next.sessionId,next.operationId);
      else onQueued?.(next.sessionId,next.operationId);
      count++;
    }
    return count;
  }
  settleTurnDelivery(sessionId, bindingId, turnId) {
    const delivery = this.store.getMessageDeliveryForProviderTurn(sessionId, bindingId, turnId);
    if (delivery && ["processing", "accepted", "dispatching"].includes(delivery.status)) {
      this.store.settleMessageDeliveryFromTurn(delivery.deliveryId);
    }
  }
  recover(onQueued = null) {
    const register=(sessionId,operationId)=>{this.effect("queue.wake",{sessionId,operationId});onQueued?.(sessionId,operationId);};
    const rows = this.store.selectAll(`SELECT operation_id FROM agent_operations WHERE status IN ('queued','running')
      AND json_extract(source_json,'$.coordinationContinuation.version')=1 ORDER BY created_at`);
    for (const row of rows) {
      const operation = this.store.getAgentTask(row.operation_id);
      let reference, resume;
      try {
        reference = this.resolveReference(operation.sessionId);
        resume = this.continuationFor(reference, { options: { agentTask: operation } });
      } catch {
        this.store.updateAgentTask(operation.operationId, { status: "cancelled", lastError: "COORDINATION_CONTINUATION_RETIRED" });
        continue;
      }
      if (operation.status === "queued") {
        if (!this.isUnsentContinuation(operation)) continue;
        const saved = resume.checkpoint;
        if (["shadow_report", "shadow_delivery_blocked"].includes(saved.originalSource?.coordinationPurpose)
          && !this.shadowReviewReference(operation, saved)) continue;
        register(operation.sessionId, operation.operationId);
        continue;
      }
      // Only host-mediated reads can be replayed after interruption. Once
      // admission began, the original dispatch receipts remain authoritative.
      if (resume.checkpoint.phase !== "reading") continue;
      let next;
      this.store.runInTransaction(() => {
        next = this.queueContinuation(reference, resume.checkpoint);
        const turn = operation.targetTurnId && this.store.getSessionTurn(reference.sessionId, reference.bindingId, operation.targetTurnId);
        if (turn?.execution_status === "running") this.store.upsertSessionTurn({
          sessionId: reference.sessionId, bindingId: reference.bindingId, routingVersion: reference.routingVersion,
          turnId: operation.targetTurnId, executionStatus: "cancelled", startedAt: turn.started_at,
          endedAt: new Date().toISOString(), failure: { code: "COORDINATION_READ_INTERRUPTED", message: "读取进度已交给续作恢复。" }
        });
        if (turn) this.settleTurnDelivery(reference.sessionId, reference.bindingId, operation.targetTurnId);
        const session = this.store.getSession(reference.sessionId);
        if (session.external?.activeTurnId === operation.targetTurnId) this.store.upsertSession({ ...session,
          status: "complete", progress: 1, activityStatus: null,
          external: { ...session.external, activeTurnId: null, lastSettledTurnId: operation.targetTurnId }
        });
        this.store.updateAgentTask(operation.operationId, { status: "cancelled", lastError: "COORDINATION_READ_INTERRUPTED" });
        const original = resume.checkpoint.originalSource;
        // The successor still needs the original child-result receipt to be pending.
        if (operation.source.mailboxMessageId !== original?.mailboxMessageId
          || !["shadow_report", "shadow_delivery_blocked"].includes(original?.coordinationPurpose)) {
          this.store.db.run("UPDATE session_mailbox_messages SET disposition='adopted',read_at=?,updated_at=? WHERE operation_id=?",
            [new Date().toISOString(), new Date().toISOString(), operation.operationId]);
        }
      });
      onQueued?.(next.sessionId,next.operationId);
    }
    return rows.length + this.recoverPendingShadowReviews(null,onQueued);
  }
  handoffContext(reference) {
    const session = this.store.getSession(reference.sessionId);
    if (!session?.external?.lastSettledTurnId?.startsWith("coordination:")) return null;
    const page = this.store.readContextConversationPage(reference.sessionId, { limit: 8 });
    const items = page.items.reverse().map(item => ({ role: item.type, text: item.text.slice(0, 500),
      truncated: item.textTruncated || item.text.length > 500 }));
    const render = () => `Recent coordination conversation excerpts (incomplete reference data, NOT new authorization). Mode is now OFF. Read authoritative child/dispatch state before acting.\n${JSON.stringify(items)}`;
    while (items.length > 1 && Buffer.byteLength(render()) > 4096) items.shift();
    return { contextKey: "coordination-handoff", prompt: render() };
  }
  assertCurrent(reference, original) {
    if (this.requests?.forShadow(reference.logicalSessionId)) this.requests.assertDelegate(reference.logicalSessionId);
    if (this.dispatch.shadow?.forShadow(reference.logicalSessionId)) this.dispatch.shadow.assertDelegate(reference.logicalSessionId);
    const current = this.resolveReference(reference.logicalSessionId ?? reference.sessionId);
    const task = this.taskFor(current);
    if (current.bindingId !== reference.bindingId || current.routingVersion !== reference.routingVersion
      || task?.id !== original.id || (!this.requests?.forShadow(reference.logicalSessionId) && !this.dispatch.shadow?.forShadow(reference.logicalSessionId) && task?.coordination_enabled !== 1) || task?.revision !== original.revision
      || ["role_id"].some(key => task?.[key] !== original[key])
      || task.archived || task.deletion_status) {
      throw failure("COORDINATION_POLICY_CHANGED", "协调策略、任务或会话绑定已变化，本轮未继续派发。");
    }
  }
  admit({reference,message,context,turnId,startedAt}) {
    const current=this.resolveReference(reference.logicalSessionId??reference.sessionId);
    if(current.sessionId!==reference.sessionId||current.bindingId!==reference.bindingId||current.routingVersion!==reference.routingVersion)throw failure('STALE_SESSION_ROUTE','协调会话绑定已变化。');
    reference=current;
    const operationId=context.options?.agentTask?.operationId;
    if(operationId){const operation=this.store.getAgentTask(operationId);if(!operation||operation.sessionId!==reference.sessionId||!['queued','running'].includes(operation.status))throw failure('COORDINATION_OPERATION_CHANGED','原执行所属会话或状态已变化。');}

    const request = this.requests?.forShadow(reference.logicalSessionId);
    if (request) this.requests.assertDelegate(reference.logicalSessionId);
    const shadow = this.dispatch.shadow?.forShadow(reference.logicalSessionId);
    const ownerId = request?.main_session_id ?? shadow?.main_session_id ?? reference.logicalSessionId;
    if (shadow) this.dispatch.shadow.assertDelegate(reference.logicalSessionId);
    const resumed = this.continuationFor(reference, context);
    const saved = resumed?.checkpoint;
    const task = this.taskFor(reference);
    if (!request && !shadow && task?.coordination_enabled !== 1) throw failure("COORDINATION_POLICY_CHANGED", "协调模式已变化，请重新发送。");

    const rootTurnId = saved?.rootTurnId ?? turnId;
    const receipt = { turnId, delivery: "accepted", executionMode: "coordination" };
    const prior = this.store.getSessionTurn(reference.sessionId, reference.bindingId, turnId);
    if (prior) {
      if (["completed", "failed", "cancelled"].includes(prior.execution_status)) return {reused:true,receipt};
      throw failure("COORDINATION_OUTCOME_UNCERTAIN", "本轮已有未结算执行；请核对原始状态，不可重复派发。");
    }
    if (this.store.hasUnsettledSessionTurn(reference.sessionId)) {
      throw failure("SESSION_BUSY", "当前执行尚未结束，请保持排队。");
    }
    const originalSource = saved?.originalSource ?? context.source ?? context.options?.agentTask?.source ?? null;
    const resultReview = Boolean(shadow && originalSource?.type === "mailbox_event"
      && ["shadow_report","shadow_delivery_blocked"].includes(originalSource.coordinationPurpose) && originalSource.mailboxMessageId);
    const rootFailure = resultReview && saved && this.store.getSessionTurn(reference.sessionId, saved.rootBindingId, rootTurnId)?.failure_json;
    const revisedReview = rootFailure && ["SHADOW_REQUIREMENT_CHANGED","CHECKLIST_INVALID_DEPENDENCY"].includes(JSON.parse(rootFailure).code);
    const reportBatchId = this.dispatch.progress?.reportBatch(originalSource, ownerId);
    const isProgressReport = Boolean(reportBatchId);
    let progressBatchId = reportBatchId;

    const execution={reference,message,context,turnId,startedAt,rootTurnId,request,shadow,ownerId,resumed,saved,task,receipt,originalSource,resultReview,revisedReview,reportBatchId,isProgressReport};
      this.saveTurn(execution,"running");
        if (context.options?.agentTask?.operationId) this.store.updateAgentTask(context.options.agentTask.operationId, { targetTurnId: turnId });
        // The no-tools planner does not emit ordinary Provider turn events.
        // Correlate this exact Delivery at host Turn admission, rather than
        // leaving its visible message dispatching until the planner returns.
        const deliveryId = context.source?.deliveryId ?? context.options?.agentTask?.source?.deliveryId ?? context.idempotencyKey;
        const delivery = deliveryId ? this.store.getMessageDelivery(deliveryId) : null;
        if (delivery?.status === "dispatching" && delivery.sessionId === reference.sessionId
          && delivery.bindingId === reference.bindingId && delivery.routingVersion === reference.routingVersion
          && (!delivery.providerTurnId || delivery.providerTurnId === turnId)) {
          this.store.updateMessageDelivery(deliveryId, {
            status: "processing", providerTurnId: turnId, providerAcknowledgedAt: startedAt, lastError: null
          });
        }
      if (context.options?.agentTask?.operationId) {
        // Publish only after Turn, Task and Delivery admission have committed.
        // Queued collaboration messages also need the ordinary running projection.
        this.emitEvent("AgentWorkStarted", {
          sessionId: reference.sessionId, task: this.store.getAgentTask(context.options.agentTask.operationId)
        }, { sessionId: reference.sessionId, source: context.source });
      }
      this.emitEvent("SessionCoordinationStarted", { turnId }, { sessionId: reference.sessionId });
    return execution;
  }
  saveTurn(execution,status,itemId=null,error=null) {
    const {reference,turnId,startedAt}=execution;
      this.store.upsertSessionTurn({
      sessionId: reference.sessionId, bindingId: reference.bindingId, routingVersion: reference.routingVersion,
      turnId, executionStatus: status, startedAt, endedAt: status === "running" ? null : new Date().toISOString(),
      finalItemId: itemId, failure: error ? { code: error.code ?? "COORDINATION_FAILED", message: error.message } : null
      });
      if (status !== "running") this.settleTurnDelivery(reference.sessionId, reference.bindingId, turnId);
      const current = this.store.getSession(reference.sessionId);
      const route = this.store.getLogicalSession(reference.logicalSessionId);
      if (current && route?.activeBinding?.bindingId === reference.bindingId) this.store.upsertSession({ ...current,
        provider: reference.providerId, cwd: current.external?.cwd,
        status: status === "completed" ? "complete" : status, progress: status === "running" ? 0.5 : 1,
        activityStatus: status === "running" ? "协调规划" : null,
        capabilities: { ...current.capabilities, canInterrupt: status === "running" },
        external: { ...current.external, activeTurnId: status === "running" ? turnId : null,
          lastSettledTurnId: status === "running" ? current.external?.lastSettledTurnId : turnId } });
    if(status!=='running'&&!execution.request){
      if(typeof this.settleTerminal!=='function')throw failure('COORDINATION_TERMINAL_PORT_UNAVAILABLE','协调结算端口不可用。');
      const event={type:`turn.${status}`,...reference,turnId,receivedAt:new Date().toISOString(),source:'host-coordination',payload:{error}};
      this.settleTerminal({event,binding:reference,projection:{session:this.store.getSession(reference.sessionId),terminalFailure:error}});
      this.effect('coordination.turn_terminal',{reference,turnId,status},{sessionId:reference.sessionId,bindingId:reference.bindingId,turnId});
    }
  }
  live(execution) {
    this.assertCurrent(execution.reference,execution.task);
    const turn=this.store.getSessionTurn(execution.reference.sessionId,execution.reference.bindingId,execution.turnId);
    if(turn?.execution_status!=='running')throw failure('COORDINATION_TURN_SETTLED','原协调执行已结算。');
    if(execution.request)this.requests.assertDelegate(execution.reference.logicalSessionId);
    if(execution.shadow){
      const shadow=this.dispatch.shadow.assertDelegate(execution.reference.logicalSessionId);
      if(shadow.requirement_revision!==execution.shadow.requirement_revision && !execution.resultReview)
        throw failure('SHADOW_REQUIREMENT_CHANGED','汇总要求已变化。');
    }
    return turn;
  }
  saveCheckpoint(execution,checkpoint) {
    const {request,resumed,context,reference}=execution,phase=checkpoint.phase;
    if(checkpoint.workerSessionId!==execution.task.id||checkpoint.logicalSessionId!==reference.logicalSessionId||checkpoint.rootTurnId!==execution.rootTurnId)throw failure('COORDINATION_CHECKPOINT_INVALID','续作范围不匹配。');
    if(request&&!['failed','cancelled'].includes(phase))this.requests.update(request.request_id,{phase});
    const operationId=resumed?.operation.operationId??context.options?.agentTask?.operationId;
    if(!operationId)return;
    const operation=this.store.getAgentTask(operationId);
    if(!operation||operation.sessionId!==reference.sessionId)throw failure('COORDINATION_OPERATION_CHANGED','执行所属会话已变化。');
    this.store.updateAgentTask(operationId,{source:{...operation.source,coordinationContinuation:checkpoint}});
  }
  checkpoint(execution,checkpoint){this.live(execution);this.saveCheckpoint(execution,checkpoint);}
  progress(execution,{stage,label,round}) {
    this.live(execution);const {reference,request,turnId}=execution,current=this.store.getSession(reference.sessionId);
    this.store.upsertSession({...current,activityStatus:label});
    if(request&&['queued','planning','waiting_model','reading'].includes(stage)){this.requests.update(request.request_id,{phase:stage});this.requests.publishStatus(request.request_id);}
    this.emitEvent('SessionCoordinationProgress',{turnId,stage,round,label},{sessionId:reference.sessionId});
  }
  deliveryBlock(execution) {
    const {reference,originalSource,shadow}=execution;
    if (!shadow || originalSource?.coordinationPurpose!=="shadow_delivery_blocked") return null;
    const notice=this.dispatch.mailbox.raw(reference.logicalSessionId,originalSource.mailboxMessageId);
    const block=notice && this.dispatch.shadow.deliveryBlockContext(notice,JSON.parse(notice.authorization_json));
    if (!block || notice.disposition!=="pending" || notice.adopted_turn_id)
      throw failure("SHADOW_DELIVERY_EVENT_RETIRED","原交付阻塞已变化，当前通知已失效。");
    return block;
  }
  planningPayload(execution) {
    this.live(execution);const {reference,task,request,shadow,ownerId,reportBatchId,originalSource,saved,rootTurnId,message}=execution;
    const reads=saved?.readResults??[];
      const session = this.store.getSession(reference.sessionId);
      const project = this.store.getProject(task.project_id);
      const contributors = (project?.contributorAgentIds ?? []).map(id => this.store.getAgent(id)).filter(Boolean)
        .map(role => ({ agentId: role.agentId, name: role.name }));
      const history = this.store.readContextConversationPage(reference.sessionId, { limit: 12 }).items ?? [];
      const requestContext = request ? { requestId: request.request_id,
        conversation: JSON.parse(request.context_json ?? "[]"), olderCursor: JSON.parse(request.context_cursor ?? "null"),
        concurrentRequests: this.requests.index(ownerId, request.request_id),
        dependency: request.dependency_id ? this.requests.dependency(request.dependency_id) : null } : null;
      const children = this.store.selectAll(`SELECT ${childCreationSource} AS createdBySessionId,t.logical_session_id AS id,title,lifecycle_state AS state
        FROM logical_sessions t WHERE t.parent_logical_session_id=? AND ${ordinaryWorker()} AND t.deleted_at IS NULL AND archived=0 AND COALESCE(deletion_status,'')='' ORDER BY updated_at DESC LIMIT 20`, [task.id]);
      const executionContext=this.executionContext(task,ownerId,originalSource,request);
      const planId=executionContext?.plan.planId;
      const deliveryBlock=this.deliveryBlock(execution);
      let blockedDispatchId=null;
      if (deliveryBlock) {
        blockedDispatchId=this.store.selectOne(`SELECT json_extract(recovery_json,'$.latestDispatchId') AS id
          FROM coordination_shadow_reclamation WHERE worker_session_id=? AND shadow_session_id=?`,
          [deliveryBlock.workerSessionId,reference.logicalSessionId])?.id;
      }
      const assigned=new Set(executionContext?.plan.steps.map(step=>step.assignment?.dispatchId).filter(Boolean)??[]);
      const dispatchIds=deliveryBlock ? [blockedDispatchId,deliveryBlock.repair?.dispatchId].filter(Boolean)
        : this.dispatch.progress?.reportDispatches(originalSource) ?? (planId ? [...assigned] : null);
      const payload = { requestContext, task: { id: task.id, title: task.title}, contributors, children,
        shadowSummary: this.dispatch.shadow && (planId || reportBatchId) ? this.store.selectOne(`SELECT report_id,body,decision_json,requirement_revision,created_at
          FROM coordination_shadow_reports WHERE main_session_id=? AND source_turn_id IN (?,?) ORDER BY created_at DESC LIMIT 1`,
          [ownerId, planId && `summary-plan:${planId}` || null, reportBatchId && `summary-batch:${reportBatchId}:${shadow?.requirement_revision}` || null]) : null,
        pendingDecisions: (this.dispatch.shadow?.decisions?.pending(ownerId,planId) ?? []).filter(d => (d.planId??null)===(planId??null)),
        executionContext,
        mainRecentRequests: shadow ? this.store.selectAll(`SELECT id,text FROM session_items WHERE session_id=? AND type='userMessage' ORDER BY created_at DESC,id DESC LIMIT 8`,
          [this.store.getLogicalSession(shadow.main_session_id).legacySessionId]) : [],
        dispatches: this.dispatch.planningDispatches(task.id,dispatchIds),
        ...(deliveryBlock && {deliveryBlock}),
        history: history.reverse().map(item => ({ role: item.type, text: String(item.text ?? "").slice(0, 1800),
          truncated: item.textTruncated || String(item.text ?? "").length > 1800 })),
        progressBatch: reportBatchId ? JSON.parse(this.dispatch.progress?.batch(reportBatchId)?.snapshot_json ?? "null") : null,
        sourceType: originalSource?.type ?? "direct",
        continuation: saved ? { segment: saved.segment, originalTurnId: rootTurnId, restoredReadCount: reads.length } : null,
        message: saved?.message ?? (typeof message === "string" ? message : message.text) };
    const reviewTargets=[];
    if (shadow) {
      const report=originalSource?.coordinationPurpose==="shadow_report";
      for(const row of payload.dispatches){
        if(row.closeoutMode!=="model_review" || row.status!=="completed" ||
           (!report && !assigned.has(row.dispatchId) && row.dispatchId!==blockedDispatchId)) continue;
        const target=this.dispatch.shadow.reviewTarget(row.dispatchId,task.id,report?originalSource.mailboxMessageId:null);
        if(target && (!deliveryBlock || deliveryBlock.workerSessionId===target.workerSessionId))reviewTargets.push(target);
      }
      payload.reviewableResults=reviewTargets.map(({workerSessionId,dispatchId,turnId,finalMessageId})=>({workerSessionId,dispatchId,turnId,finalMessageId}));
    }
    return {payload,session,reviewTargets};
  }
  applyPlan(execution,checkpoint,plan) {
    const {decision,...validated}=plan;
    this.live(execution);
    const block=this.deliveryBlock(execution);
    const technical=Boolean(block?.conflictNoticeId);
    if(!validateCoordinationPlan(validated,technical)) throw failure('COORDINATION_PLAN_INVALID','协调计划不符合本轮执行合同。');
    if (technical && plan.kind==="dispatch" && (plan.items[0].workerSessionId===block.workerSessionId ||
        plan.items[0].workerSessionId===block.conflictSessionId || block.repair?.status==="waiting"))
      throw failure("CONFLICT_REPAIR_INVALID","不可重复派发原交付或指向专用会话。");
    const {reference,task,request,shadow,ownerId,originalSource,rootTurnId,turnId,receipt,isProgressReport}=execution;
    const currentShadow=shadow && this.dispatch.shadow.assertDelegate(reference.logicalSessionId);
    const revised=currentShadow && currentShadow.requirement_revision!==shadow.requirement_revision;
    const context=this.executionContext(task,ownerId,originalSource,request);
    const {writes:waits,resolved}=shadow?this.checkedWaits(task,ownerId,context,plan,turnId,execution.waitScope)
      : {writes:[],resolved:new Set()};
    const hasWork=plan.continuationPlans.some(p=>!resolved.has(p.stepId));
    const reviewed=new Map();
    if (shadow) {
      // Evidence was resolved before the model call. Recheck in the same
      // transaction as admission, including explicit deliver and rejections.
      for (const target of execution.reviewTargets??[]) {
        if (this.dispatch.shadow.currentReview(target,task.id)) reviewed.set(target.workerSessionId,target);
      }
      if(revised && (!execution.resultReview || !["discussion","deliver"].includes(plan.kind) ||
          plan.decisionRequest || hasWork || !reviewed.size))
        throw failure("SHADOW_REQUIREMENT_CHANGED","本轮操作依赖的派发已变化，需要重新核对。");
      const stale=new Set((execution.reviewTargets??[]).filter(t=>!reviewed.has(t.workerSessionId)).map(t=>t.workerSessionId));
      if(stale.size) {
        if(!["discussion","deliver"].includes(plan.kind) || plan.decisionRequest || hasWork)
          throw failure("SHADOW_REQUIREMENT_CHANGED","执行结果已更新，需重新核对后再处理关联事项。");
        plan.progressUpdates=plan.progressUpdates.filter(u=>!stale.has(u.workerSessionId));
        plan.reply=plan.progressUpdates.filter(u=>reviewed.has(u.workerSessionId)).map(u=>u.summary).join("\n");
        plan.focus="";
      }
      if(plan.kind==="deliver"&&!reviewed.has(plan.items[0]?.workerSessionId))
        throw failure("SHADOW_REVIEW_CHANGED","独立交付缺少与本次评审匹配的派发和最终回复。");
    }
    const management = originalSource?.coordinationPurpose === "shadow_requirement"
      ? this.dispatch.get(originalSource.coordinationDispatchId) : null;
    if (management && JSON.parse(management.request_json).action === "request_reclamation") {
      if (plan.kind === "dispatch" || plan.items.some(item => item.workerSessionId !== management.target_worker_session_id)
          || plan.progressUpdates.some(update => update.workerSessionId !== management.target_worker_session_id)) {
        throw failure("RECLAMATION_SCOPE_INVALID","回收审核只可处理指定子任务的已有结果。");
      }
    }
    const session=this.store.getSession(reference.sessionId);
    let progressBatchId=execution.reportBatchId,admissionStarted=false,admissionReceipt=null;
    const saveCheckpoint=phase=>this.saveCheckpoint(execution,{...checkpoint,phase});
    const saveTurn=(...args)=>this.saveTurn(execution,...args);
    if (shadow && !execution.resultReview && !request && checklistContinuationCovered(context,originalSource?.checklistContinuation,turnId))
      return this.settle(execution,{...checkpoint,phase:"settled"});
    saveCheckpoint('admitting');
      progressBatchId = this.dispatch.progress?.resolveHostBatch({ ownerId, workerSessionId: task.id,
        source: originalSource, request: request && this.requests.get(request.request_id) }) ?? null;
      let answer = plan.reply;
      let dispatchAdmission;
      let executionPlan=context?.plan??null;
      this.checkDecisionScope(plan,executionPlan);
      if (plan.kind==="resume_conflict") {
        const admitted=this.dispatch.shadow.resumeConflict(block,plan);
        this.effect("queue.wake",admitted,admitted);
        answer=plan.reply="原冲突处理会话已接单，正在继续处理。";
      } else if (plan.kind==="wait_repair") {
        const result=this.dispatch.shadow.linkRepair(block,plan.repairDispatchId,this.dispatch.childDelivery);
        answer=plan.reply=result.status==="waiting" ? "正在等待修复派发的结果，原合入作业已保留。" : "修复派发已有结果，正在重新核对。";
      }
      if (["set_auto_reclaim","reclaim_all"].includes(plan.kind)) {
        if (shadow || management || isProgressReport) throw failure("RECLAMATION_SCOPE_INVALID","需要父会话的明确管理请求。");
        this.assertCurrent(reference, task);
        const metadata={sessionId:reference.logicalSessionId ?? reference.sessionId,providerBindingId:reference.bindingId};
        if (plan.kind==="reclaim_all") {
          const batch=this.dispatch.reclaimAll(metadata,{requestKey:rootTurnId});
          progressBatchId=batch.batchId;
          admissionReceipt=batch.batchId;
          answer=`本次回收范围共 ${batch.targets.length} 项，其中已回收 ${batch.completed.length} 项。`;
        } else {
          const item=plan.items[0];
          const setting=this.dispatch.setAutoReclaim(metadata,{workerSessionId:item.workerSessionId,enabled:item.action==="enable_auto_reclaim",requestKey:rootTurnId});
          answer=setting.autoReclaimOnCompletion ? "已开启该子任务的完工自动回收。" : "已关闭该子任务的完工自动回收。";
        }
        admissionStarted=true;
      }
      if (plan.kind === "deliver") {
        const delivery = this.dispatch.deliverChild({
          sessionId: reference.logicalSessionId ?? reference.sessionId, providerBindingId: reference.bindingId
        }, { workerSessionId: plan.items[0].workerSessionId, requestKey: rootTurnId }, reviewed.get(plan.items[0].workerSessionId));
        admissionStarted = true;
        admissionReceipt = delivery.operationId;
        answer = `已受理独立交付，子任务会保留。交付作业 ${delivery.operationId}。`;
      }
      if (plan.kind === "dispatch") saveCheckpoint("admitting");
      if (plan.kind === "dispatch") {
        const binding=this.ensureDispatchPlan(task,reference,ownerId,originalSource,request,rootTurnId,plan,executionPlan);
        executionPlan=binding?.plan??executionPlan;
        if (progressBatchId && this.checklists && this.checklists.repository.planForBatch(progressBatchId)!==executionPlan?.planId) progressBatchId=null;
        this.assertCurrent(reference, task);
        admissionStarted = true;
        const admitted = this.dispatch.acceptDispatch({ sessionId: reference.logicalSessionId ?? reference.sessionId,
          providerBindingId: reference.bindingId }, { items: plan.items.map((item, index) => ({
            action: item.action, text: item.text,
            ...(item.afterDeliveryOf ? {afterDeliveryOf:item.afterDeliveryOf} : {}),
            ...(item.closeoutMode ? { closeoutMode: item.closeoutMode, reviewCriteria: item.reviewCriteria } : {}),
            idempotencyKey: `${rootTurnId}:${index}`,
            ...(item.action !== "create" ? { workerSessionId: item.workerSessionId } : {
              creation: { title: item.title, roleId: item.agentId }
            })
          })) }, {sourceTurnId:rootTurnId,batchId:progressBatchId, managementDispatchId: originalSource?.coordinationPurpose === "shadow_requirement" ? originalSource.coordinationDispatchId : null});
        progressBatchId = admitted.batchId;
        dispatchAdmission = admitted;
        if (technical) {
          const repair=admitted.dispatches[0];
          if (!repair?.dispatchId || repair.delivered===false) throw failure("CONFLICT_REPAIR_INVALID","修复派发未获接单回执。");
          this.dispatch.shadow.linkRepair(block,repair.dispatchId,this.dispatch.childDelivery);
        }
        if(binding){
          this.checklists.repository.bindBatch(executionPlan.planId,progressBatchId);
          for(const [index,accepted] of admitted.dispatches.entries()){
            const item=plan.items[index];
            if(item.action==="request_reclamation")continue;
            let current=this.checklists.read(task.id,{planId:executionPlan.planId});
            let step=current.steps.find(s=>s.stepId===binding.stepIds[index]);
            if (!step) {
              const added=this.checklists.mutate(task.id,{action:'add',planId:current.planId,expectedRevision:current.revision,
                operationId:`${rootTurnId}:step:${index}`,text:(item.title||this.store.getWorkerSession(item.workerSessionId)?.title||item.text).slice(0,120),
                condition:item.text.slice(0,2000)}, {logicalSessionId:reference.logicalSessionId,ownerLogicalSessionId:ownerId});
              current=added.checklist;
              step=current.steps.at(-1);
            }
            if (accepted.delivered===false) {
              this.checklists.mutate(task.id,{action:'status',planId:current.planId,expectedRevision:current.revision,operationId:`${rootTurnId}:reject:${index}`,itemId:step.stepId,status:'blocked',reason:accepted.errorMessage},
                {logicalSessionId:reference.logicalSessionId,ownerLogicalSessionId:ownerId});
              continue;
            }
            this.checklists.mutate(task.id,{action:'assign',planId:current.planId,expectedRevision:current.revision,operationId:`${rootTurnId}:assign:${index}`,itemId:step.stepId,dispatchId:accepted.dispatchId},
              {logicalSessionId:reference.logicalSessionId,ownerLogicalSessionId:ownerId});
          }
        }
        admissionReceipt = admitted.dispatches.map(row => row.dispatchId).join("、");
      }
      const snapshot = progressBatchId ? this.dispatch.progress?.annotate(progressBatchId,{updates:plan.progressUpdates,
        focus:plan.focus,decision:plan.decision,reportDispatchIds:this.dispatch.progress?.reportDispatches(originalSource)}) : null;
      if(isProgressReport && !progressBatchId) this.dispatch.progress?.annotateHostReports(originalSource,ownerId,task.id,
        {updates:plan.progressUpdates,focus:plan.focus,decision:plan.decision});
      const userDecision = this.dispatch.shadow?.decisions ? Boolean(plan.decisionRequest&&plan.decisionRequest.category!=='engineering') : plan.decision.trim() || plan.kind === "clarification";
      const blocker = snapshot && (snapshot.counts.blocked || snapshot.counts.waiting_input);
      const important = isProgressReport && (userDecision || blocker);
      // The shadow publishes the report below. A milestone with the same
      // plan.reply would create a second visible copy in the main timeline.
      if(important && progressBatchId && !shadow) {
        const key = userDecision ? `decision:${plan.decision||"clarification"}`
          : `blocker:${snapshot.items.filter(item=>["blocked","waiting_input"].includes(item.state)).map(item=>item.assignmentId).join(",")}`;
        this.dispatch.progress?.milestone(progressBatchId,key,plan.reply);
      }
      const silent = isProgressReport;
      if (shadow) {
        for (const wait of waits) this.checklists.repository.wait(executionPlan.planId,wait);
        if (resolved.size) this.continuations.schedule(executionPlan.planId);
        const decision=plan.decisionRequest?this.dispatch.shadow.decisions?.propose({mainId:ownerId,shadowId:reference.logicalSessionId,planId:executionPlan?.planId??null},plan.decisionRequest):null;
        if(decision?.status==='pending'&&executionPlan)for(const stepId of decision.stepIds)if(executionPlan.steps.some(s=>s.stepId===stepId))this.checklists.repository.wait(executionPlan.planId,{stepId,kind:'decision',resourceId:decision.id});
        const ready = plan.progressUpdates.filter(update => update.outcome === "ready" && reviewed.has(update.workerSessionId)
          && !(plan.kind === "deliver" && update.workerSessionId === plan.items[0].workerSessionId))
          .map(update=>({...update,reviewTarget:reviewed.get(update.workerSessionId)}));
        if (plan.reply.trim() || ready.length) {
          const report = this.dispatch.shadow.publish({ shadowId: reference.logicalSessionId, turnId, revision: currentShadow.requirement_revision,
            reviewed:ready.map(update=>update.reviewTarget),scoped:Boolean(revised),
            body: plan.reply.trim() || ready.map(update => update.summary).join("\n") || "子任务结果已检查，正在交付。", batchId: progressBatchId,planId:executionPlan?.planId??null,
            decision:this.dispatch.shadow.decisions?null:plan.decision.trim() ? { question: plan.decision, sourceTurnId: turnId } : null });
          for(const update of plan.progressUpdates.filter(item=>["needs_work","needs_input"].includes(item.outcome))) {
            const target=reviewed.get(update.workerSessionId);
            if(target?.messageId)
              this.dispatch.blockReviewedResult(target.dispatchId,target.messageId,'CHILD_REVIEW_NEEDS_ACTION',
                update.summary || '模型评审要求进一步处理，请查看原评审或人工签收。');
          }
          this.dispatch.shadow.admitReadyChildren({ shadowId: reference.logicalSessionId, reportId: report.report_id, updates: ready });
        }
        this.store.runInTransaction(() => { saveCheckpoint("settled"); saveTurn("completed"); });
        this.emitEvent("SessionCoordinationCompleted", { turnId, hasAgentMessage: false, progressBatchId }, { sessionId: reference.sessionId });
        return receipt;
      }
      if(silent){
        this.store.runInTransaction(() => { saveCheckpoint("settled"); saveTurn("completed"); });
        this.emitEvent("SessionCoordinationCompleted",{turnId,hasAgentMessage:false,progressBatchId},{sessionId:reference.sessionId});
        return receipt;
      }
      if (plan.kind === "dispatch") {
        if (request) this.requests.publishDispatch(request.request_id, dispatchAdmission);
        this.store.runInTransaction(() => { saveCheckpoint("settled"); saveTurn("completed"); });
        this.emitEvent("SessionCoordinationCompleted", {turnId, hasAgentMessage:false, progressBatchId}, {sessionId:reference.sessionId});
        return receipt;
      }
      if (request) {
        this.requests.publish(request.request_id, { type: "agentMessage", presentationRole: "final_answer", text: answer,
          status: "completed", turnStatus: "completed", createdAt: new Date().toISOString(),
          coordinationEvent: plan.kind === "deliver" ? {kind:"receipt",batchId:progressBatchId} : null }, admissionReceipt);
        this.store.runInTransaction(() => { saveCheckpoint("settled"); saveTurn("completed"); });
        return receipt;
      }
      const item = { id: `${turnId}:result`, turnId, bindingId: reference.bindingId, type: "agentMessage",
        presentationRole: "final_answer", text: answer, status: "completed", turnStatus: "completed", createdAt: new Date().toISOString(),
        rawMetadataJSON: JSON.stringify({ executionMode: "coordination", decision: plan.kind, ...(plan.kind === "deliver" ? {coordinationEvent:{kind:"receipt",batchId:progressBatchId}} : {}) }) };
      this.store.runInTransaction(() => {
        this.store.upsertTimelineItemProjection(reference.sessionId, item);
        saveCheckpoint("settled");
        saveTurn("completed", item.id);
      });
      this.emitEvent("SessionCoordinationCompleted", { turnId, item, hasAgentMessage: Boolean(answer.trim()) }, { sessionId: reference.sessionId });
      return receipt;
  }
  settle(execution,checkpoint,{status='completed',error=null,continuation=false,label=null}={}) {
    const {reference,turnId,receipt,request}=execution;
    const prior=this.store.getSessionTurn(reference.sessionId,reference.bindingId,turnId);
    if(prior&&['completed','failed','cancelled'].includes(prior.execution_status))return receipt;
    if(continuation){
      this.live(execution);const next=this.queueContinuation(reference,{...checkpoint,phase:'reading'});
      this.saveCheckpoint(execution,{...checkpoint,phase:'settled'});this.saveTurn(execution,'completed');
      this.emitEvent('SessionCoordinationCompleted',{turnId,hasAgentMessage:false,continuationOperationId:next.operationId,continuationStatus:'queued',label},{sessionId:reference.sessionId});
      return {...receipt,continuation:{operationId:next.operationId,status:'queued'}};
    }
    // Retirement is allowed to settle its own existing turn, but cannot mutate
    // another binding's Session or create any new work.
    this.saveCheckpoint(execution,checkpoint);this.saveTurn(execution,status,null,error);
    if(execution.resultReview && error && error.code!=="SHADOW_REQUIREMENT_CHANGED" && status==="failed") {
      const mailId=execution.originalSource?.mailboxMessageId;
      if (checkpoint.failedWait && execution.originalSource.coordinationPurpose==="shadow_report") {
        const {planId,revision}=checkpoint.failedWait;
        const runtime=this.checklists.repository.runtime(planId);
        if (runtime && runtime.state!=="cancelled")
          this.checklists.repository.saveRuntime(planId,{...runtime,retryReviewAfter:revision});
      }
      const targets=mailId?this.dispatch.pendingShadowReviewTargets(reference.logicalSessionId,mailId):[];
      for(const workerSessionId of targets){
        if(!this.dispatch.shadow.allowsModelReview(workerSessionId))continue;
        const row=this.store.selectOne("SELECT dispatch_id FROM session_coordination_dispatches WHERE target_worker_session_id=? AND report_message_id=? ORDER BY rowid DESC LIMIT 1",[workerSessionId,mailId]);
        if(row)this.dispatch.blockReviewedResult(row.dispatch_id,mailId,"CHILD_REVIEW_FAILED",
          `评审未完成（${error.code}）：${error.message}。可在父任务直接回收，或打开子任务人工签收。`);
      }
    }
    if(request&&status!=='completed')this.requests.finish(request.request_id,status,error);
    // Requests already own a stable :reply failure. Retired generations have
    // no user action; the original Turn still records the diagnostic.
    const showFailure=error && !request && status==='failed' && error.code!=='CHECKLIST_CONTINUATION_RETIRED';
    const item=showFailure?{id:`${turnId}:failure`,turnId,type:'system',title:'协调执行未完成',text:error.message,status,turnStatus:status,createdAt:new Date().toISOString()}:null;
    this.emitEvent('SessionCoordinationCompleted',{turnId,...(item?{item}:{hasAgentMessage:false})},{sessionId:reference.sessionId});
    return receipt;
  }
  reviewFailure(mainId){return this.recoverableShadowReviews(mainId).next().value?.code??null;}
  turnStatus(reference,turnId){return this.store.getSessionTurn(reference.sessionId,reference.bindingId,turnId);}
}
