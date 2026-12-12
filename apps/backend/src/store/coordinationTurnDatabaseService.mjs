import { childCreationSource } from "./childCreationSource.mjs";
import { requiresCoordinationReview } from "../domain/coordinationDelegation.mjs";
import {validateCoordinationPlan} from "../domain/coordinationPlanContract.mjs";
import { isMainThread } from "node:worker_threads";
import { checklistStepCoverage } from "../domain/executionChecklistPolicy.mjs";
import { RESTART_INTERRUPTION } from "./startupExecutionRepair.mjs";
const failure=(code,message)=>Object.assign(new Error(message),{code,statusCode:409,dispatchState:'not_sent'});
export class CoordinationTurnDatabaseService {
  constructor({store,dispatch,checklists=null,continuations=null,emitEvent=()=>{},resolveReference,effect,settleTerminal}) {
    if(isMainThread)throw new Error('Coordination turn decisions require the central database Worker.');
    Object.assign(this,{store,dispatch,checklists,continuations,emitEvent,resolveReference,effect,settleTerminal});
  }
  taskFor(reference) {
    const session = this.store.getSession(reference.sessionId);
    const task = session?.sessionKind === "worker" && session.taskId ? this.store.getTask(session.taskId) : null;
    return task ?? null;
  }
  executionContext(task,ownerId,source,request) {
    if(!this.checklists)return null;
    const repository=this.checklists.repository;
    const explicitPlan = source?.checklistContinuation?.planId ?? source?.executionPlanId;
    // A channel sender or a Session's latest checklist is not an instruction identity.
    const batch = !request && source?.type === "mailbox_event"
      ? this.dispatch.progress?.resolveHostBatch({ownerId,taskId:task.id,source}) : null;
    const id = explicitPlan ?? repository.planForBatch(batch);
    const root = request?.operation_id && this.checklists.instructionRoot?.(request.operation_id);
    const instructionId = root?.instructionId ?? request?.message_id;
    const plan = id ? this.checklists.read(task.id,{planId:id})
      : instructionId ? this.checklists.read(task.id,{instructionId}) : null;
    if (!plan || plan.logicalSessionId !== ownerId) return null;
    const runtime=repository.runtime(plan.planId);
    const original=runtime?.sourceOperationId&&this.store.getAgentTask(runtime.sourceOperationId);
    return {plan:this.checklists.display(plan),runtime,originalInstruction:original?{operationId:original.taskId,text:original.text}:null,
      verification:this.dispatch.verificationBudget?.stateForOperation(runtime?.sourceOperationId)??null,
      manualChildWaits:this.continuations?.manualChildWaits?.(plan)??[],
      coverage:this.continuations?.coverage(plan,runtime??{})??[],waits:repository.waits(plan.planId)};
  }
  ensureDispatchPlan(task,reference,ownerId,source,request,turnId,output) {
    if(!this.checklists)return null;
    const current=this.executionContext(task,ownerId,source,request)?.plan;
    if (current && current.lifecycle !== "completed") {
      const bound = new Set();
      const steps = output.items.map(item => {
        const binding = item.checklistBinding;
        if (!binding) return null;
        const step = current.steps.find(step => step.stepId === binding.stepId);
        if (binding.planId !== current.planId || !step || bound.has(step.stepId) || step.status === "completed" ||
            (step.dependsOnStepIds ?? []).some(id => !current.steps.some(s => s.stepId === id && s.status === "completed")) ||
            (step.phase === "verification" && current.steps.some(s => s.phase === "implementation" && s.status !== "completed"))) {
          throw failure("CHECKLIST_DISPATCH_BINDING_INVALID","派发指定的清单事项不属于本次请求或尚不可执行。");
        }
        bound.add(step.stepId);
        return step.stepId;
      });
      return {plan:current,stepIds:steps};
    }
    if (output.items.some(item => item.checklistBinding)) throw failure("CHECKLIST_DISPATCH_BINDING_INVALID","本次请求没有可继续的指定清单。");
    const owner=this.store.getLogicalSession(ownerId),latest=this.checklists.read(task.id);
    const steps=output.items.map(item=>({text:(item.title||this.store.getTask(item.taskId)?.title||item.text).slice(0,120),condition:item.text.slice(0,2000),phase:'implementation'}));
    if(output.verificationRequired)steps.push({text:'集中集成验证与交付',condition:'全部开发完成后统一验证，复用仍有效的通过结果，并完成交付。',phase:'verification'});
    const sourceOperationId=request?.operation_id??this.store.getRunningAgentTaskForSession(reference.sessionId)?.taskId??null;
    const created = this.checklists.mutate(task.id,{action:'create',operationId:`${turnId}:execution-plan`,expectedRevision:latest?.revision??0,steps},
      {model:true,logicalSessionId:reference.logicalSessionId,ownerLogicalSessionId:ownerId,instructionId:request?.message_id??sourceOperationId??turnId,
        sourceOperationId,turnId,bindingId:owner.activeBinding.bindingId}).checklist;
    return {plan:created,stepIds:created.steps.slice(0,output.items.length).map(step=>step.stepId)};
  }
  continuationGaps(task,ownerId,source,output) {
    if(!this.checklists||!this.dispatch.shadow?.forShadow(ownerId)&&!this.dispatch.shadow?.forMain(ownerId))return [];
    const context=this.executionContext(task,ownerId,source,null),plan=context?.plan;
    if(!plan)return [];
    const facts=this.continuations.coverage(plan,this.checklists.repository.runtime(plan.planId));
    const gaps=[];
    for(const step of plan.steps.filter(s=>s.status!=='completed')) {
      if(context.manualChildWaits?.some(wait=>wait.stepId===step.stepId))continue;
      const update=output.progressUpdates.find(u=>u.taskId===step.assignment?.taskId);
      if(update?.outcome==='ready')continue;
      if(output.kind==='dispatch'&&output.items.some(item=>item.checklistBinding?.planId===plan.planId && item.checklistBinding.stepId===step.stepId))continue;
      if(checklistStepCoverage(step,facts))continue;
      if(this.checklists.repository.waits(plan.planId).some(w=>w.stepId===step.stepId&&!this.continuations.resolveWait(w)))continue;
      if(output.continuationPlans?.some(p=>p.stepId===step.stepId&&p.action==='wait'&&p.resourceId))continue;
      if(output.decisionRequest&&output.decisionRequest.category!=='engineering'&&output.decisionRequest.stepIds.includes(step.stepId))continue;
      // Verification is released only once all implementation is delivered.
      if(step.phase==='verification'&&plan.steps.some(s=>s.phase!=='verification'&&s.status!=='completed'))continue;
      gaps.push({stepId:step.stepId,taskId:step.assignment?.taskId??null,reason:'未完成事项没有有效执行、可恢复依赖或真实用户问题。请派发实际后续工作；不要只重复汇报。'});
    }
    return gaps;
  }
  saveContinuationWaits(task,ownerId,executionPlan,plans=[]){
    for(const wait of plans.filter(p=>p.action==='wait'&&p.resourceId)){
      const current=executionPlan&&this.checklists?.read(task.id,{planId:executionPlan.planId});
      if(!current?.steps.some(s=>s.stepId===wait.stepId))throw failure('CHECKLIST_INVALID_DEPENDENCY','等待事项不在当前清单中。');
      if(wait.resourceKind==='operation'){
        const op=this.store.getAgentTask(wait.resourceId),session=op&&this.store.getSession(op.sessionId);
        if(!session)throw failure('CHECKLIST_INVALID_DEPENDENCY','等待的执行不存在。');this.readOnly.task(task,session.taskId);
      }else if(wait.resourceKind==='dispatch'){
        if(!this.store.selectOne('SELECT 1 FROM task_coordination_dispatches WHERE dispatch_id=? AND parent_task_id=?',[wait.resourceId,task.id]))throw failure('CHECKLIST_INVALID_DEPENDENCY','等待的派发不属于当前任务。');
      }else if(wait.resourceKind==='step'){
        if(!this.checklists.read(task.id,{planId:wait.dependencyPlanId})?.steps.some(s=>s.stepId===wait.resourceId))throw failure('CHECKLIST_INVALID_DEPENDENCY','等待的清单事项不存在。');
      }else if(wait.resourceKind==='decision'){
        const decision=this.dispatch.shadow?.decisions?.get(wait.resourceId);
        if(!decision||decision.mainId!==ownerId||decision.status!=='pending'||decision.planId&&decision.planId!==current.planId)throw failure('CHECKLIST_INVALID_DEPENDENCY','等待的问题不属于当前会话或已不再待答复。');
      }else throw failure('CHECKLIST_INVALID_DEPENDENCY','请选择明确的执行、派发、清单或待答复问题。');
      this.checklists.repository.wait(current.planId,{stepId:wait.stepId,kind:wait.resourceKind,resourceId:wait.resourceId,taskId:task.id,dependencyPlanId:wait.dependencyPlanId});
    }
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
  policyChanged(taskId) {
    for(const row of this.store.selectAll("SELECT task_id FROM agent_operations WHERE status='queued' AND json_extract(source_json,'$.coordinationContinuation.taskId')=?",[taskId])){
      const operation=this.store.getAgentTask(row.task_id),logical=this.store.getLogicalSessionByLegacySessionId(operation.sessionId);
      if(this.dispatch.shadow?.forShadow(logical?.logicalSessionId))continue;
      this.store.updateAgentTask(operation.taskId,{status:'cancelled',lastError:'COORDINATION_POLICY_CHANGED'});
      this.store.db.run("UPDATE session_mailbox_messages SET disposition='ignored',updated_at=? WHERE operation_id=?",[new Date().toISOString(),operation.taskId]);
    }
  }
  continuationFor(reference, context) {
    const supplied = context.options?.agentTask;
    if (!supplied?.source?.coordinationContinuation) return null;
    // Resume only the server-owned queue record, never a cursor supplied in a
    // chat message or a stale copy of an operation from another Session.
    const operation = this.store.getAgentTask(supplied.taskId);
    const checkpoint = operation?.source?.coordinationContinuation;
    const task = this.taskFor(reference);
    if (!checkpoint || checkpoint.version !== 1 || operation.sessionId !== reference.sessionId
      || checkpoint.logicalSessionId !== reference.logicalSessionId || checkpoint.taskId !== task?.id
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
    const result = this.dispatch.mailbox.enqueueExternalOperation({ taskId: operationId,
      sessionId: reference.sessionId, agentId: session.agentId, kind: "user", priority: 10,
      localVisibility: "status_only", text: checkpoint.originalSource?.coordinationPurpose === "shadow_report"
        ? "继续核对子任务执行结果" : "继续处理已保存的协调查询", source: {
        type: "mailbox_event", coordinationContinuation: next
      } }, { sourceType: "system", authorization: {
        ownerLogicalSessionId: reference.logicalSessionId, sourceId: operationId, purpose: "coordination_continuation"
      } });
    return result.task;
  }
  isUnsentContinuation(operation) {
    const { source, taskId } = operation;
    const saved = source.coordinationContinuation;
    if (source.type !== "mailbox_event" || saved?.version !== 1 || saved.phase !== "reading"
      || !Number.isInteger(saved.segment) || saved.segment < 1 || taskId !== `${saved.rootTurnId}:continue:${saved.segment}`
      || operation.startedAt || operation.targetTurnId || source.mailboxDispatchAttempted
      || source.deleted || source.withdrawnMessage || operation.executionEvidence?.cancellation) return false;
    return Boolean(this.store.selectOne(`SELECT 1 FROM session_mailbox_messages
      WHERE operation_id=? AND message_id=? AND recipient_session_id=? AND source_type='system' AND source_id=?
        AND disposition='pending' AND adopted_turn_id IS NULL AND json_extract(authorization_json,'$.purpose')='coordination_continuation'
        AND json_extract(authorization_json,'$.ownerLogicalSessionId')=recipient_session_id
        AND json_extract(authorization_json,'$.sourceId')=source_id`, [taskId, source.mailboxMessageId, saved.logicalSessionId, taskId]));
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
      || task?.id !== saved.taskId || task.project_id !== saved.projectId) return null;
    return reference;
  }
  *recoverableShadowReviews(mainId = null) {
    // Recover a still-current review through its original mailbox receipt.
    const rows = this.store.selectAll(`SELECT op.task_id, t.failure_json
      FROM coordination_shadow_sessions sh CROSS JOIN logical_sessions l ON l.logical_session_id=sh.shadow_session_id
      CROSS JOIN agent_operations op ON op.session_id=l.legacy_session_id AND op.status='failed'
      CROSS JOIN session_turns t ON t.session_id=op.session_id AND t.turn_id=op.target_turn_id
        AND t.binding_id=json_extract(op.source_json,'$.coordinationContinuation.rootBindingId')
      WHERE sh.state='ready' ${mainId ? "AND sh.main_session_id=?" : ""}
        AND t.execution_status='failed' AND json_extract(t.failure_json,'$.code') IN ('COORDINATION_MODEL_TIMEOUT','COORDINATION_TOTAL_TIMEOUT','SHADOW_REQUIREMENT_CHANGED')
        AND json_extract(op.source_json,'$.coordinationContinuation.originalSource.coordinationPurpose') IN ('shadow_report','shadow_delivery_blocked')
        AND NOT EXISTS (SELECT 1 FROM agent_operations next
          WHERE next.task_id=json_extract(op.source_json,'$.coordinationContinuation.rootTurnId') || ':continue:' ||
            (json_extract(op.source_json,'$.coordinationContinuation.segment')+1))`, mainId ? [mainId] : []);
    for (const row of rows) {
      const operation = this.store.getAgentTask(row.task_id);
      const saved = operation.source.coordinationContinuation;
      if (saved.version !== 1 || operation.executionEvidence?.cancellation || (!mainId && saved.segment !== 0)) continue;
      // Older hosts stored only "failed", but stamped this precise diagnostic
      // themselves before any admission. A general failure gives no replay proof.
      const failure = JSON.parse(row.failure_json);
      const legacy = saved.phase === "failed" && saved.segment === 0 && saved.successfulReads === 0
        && /^第 1 轮模型规划超时[（。].*已成功完成 0 次只读查询。本轮尚未受理新的派发或清理操作。$/u.test(failure.message);
      const revised = failure.code === "SHADOW_REQUIREMENT_CHANGED";
      if (revised) {
        if (saved.segment !== 0 || saved.phase !== "failed") continue;
      } else if (saved.phase !== "review_timeout" && !legacy) continue;
      const reference = this.shadowReviewReference(operation, saved);
      if (!reference) continue;
      yield { reference, saved:revised ? {...saved, readResults:[], pendingQueries:[], successfulReads:0} : saved, code:failure.code };
    }
    // Older startup sweeps failed even untouched system mail. The root may
    // already be completed because it successfully handed off to this segment.
    const interrupted = this.store.selectAll(`SELECT op.task_id
      FROM coordination_shadow_sessions sh CROSS JOIN logical_sessions l ON l.logical_session_id=sh.shadow_session_id
      CROSS JOIN agent_operations op ON op.session_id=l.legacy_session_id AND op.status='failed'
      WHERE sh.state='ready' ${mainId ? "AND sh.main_session_id=?" : ""}
        AND op.started_at IS NULL AND op.target_turn_id IS NULL
        AND json_extract(op.source_json,'$.coordinationContinuation.originalSource.coordinationPurpose') IN ('shadow_report','shadow_delivery_blocked')
        AND NOT EXISTS (SELECT 1 FROM agent_operations next
          WHERE next.task_id=json_extract(op.source_json,'$.coordinationContinuation.rootTurnId') || ':continue:' ||
            (json_extract(op.source_json,'$.coordinationContinuation.segment')+1))`, mainId ? [mainId] : []);
    for (const row of interrupted) {
      const operation = this.store.getAgentTask(row.task_id);
      if (!operation.lastError?.endsWith(RESTART_INTERRUPTION) || !this.isUnsentContinuation(operation)) continue;
      const saved = operation.source.coordinationContinuation;
      const reference = this.shadowReviewReference(operation, saved);
      if (reference) yield { reference, saved, operation, code: "PROCESS_RESTART_INTERRUPTED" };
    }
  }
  recoverPendingShadowReviews(mainId = null, onQueued = null) {
    const register=(sessionId,operationId)=>{this.effect("queue.wake",{sessionId,operationId});onQueued?.(sessionId,operationId);};
    let count = 0;
    for (const {reference, saved, operation} of this.recoverableShadowReviews(mainId)) {
      let next;
      if (operation) {
        const { dispatchBlock, ...source } = operation.source;
        next = this.store.updateAgentTask(operation.taskId, { status: "queued", source, lastError: null });
      } else {
        next = this.queueContinuation(reference, saved);
      }
      register(next.sessionId, next.taskId);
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
    const rows = this.store.selectAll(`SELECT task_id FROM agent_operations WHERE status IN ('queued','running')
      AND json_extract(source_json,'$.coordinationContinuation.version')=1 ORDER BY created_at`);
    for (const row of rows) {
      const operation = this.store.getAgentTask(row.task_id);
      let reference, resume;
      try {
        reference = this.resolveReference(operation.sessionId);
        resume = this.continuationFor(reference, { options: { agentTask: operation } });
      } catch {
        this.store.updateAgentTask(operation.taskId, { status: "cancelled", lastError: "COORDINATION_CONTINUATION_RETIRED" });
        continue;
      }
      if (operation.status === "queued") {
        if (!this.isUnsentContinuation(operation)) continue;
        const saved = resume.checkpoint;
        if (["shadow_report", "shadow_delivery_blocked"].includes(saved.originalSource?.coordinationPurpose)
          && !this.shadowReviewReference(operation, saved)) continue;
        register(operation.sessionId, operation.taskId);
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
        this.store.updateAgentTask(operation.taskId, { status: "cancelled", lastError: "COORDINATION_READ_INTERRUPTED" });
        const original = resume.checkpoint.originalSource;
        // The successor still needs the original child-result receipt to be pending.
        if (operation.source.mailboxMessageId !== original?.mailboxMessageId
          || !["shadow_report", "shadow_delivery_blocked"].includes(original?.coordinationPurpose)) {
          this.store.db.run("UPDATE session_mailbox_messages SET disposition='adopted',read_at=?,updated_at=? WHERE operation_id=?",
            [new Date().toISOString(), new Date().toISOString(), operation.taskId]);
        }
      });
      register(next.sessionId, next.taskId);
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
      || ["main_agent_id"].some(key => task?.[key] !== original[key])
      || task.archived || task.deletion_status) {
      throw failure("COORDINATION_POLICY_CHANGED", "协调策略、任务或会话绑定已变化，本轮未继续派发。");
    }
  }
  admit({reference,message,context,turnId,startedAt}) {
    const current=this.resolveReference(reference.logicalSessionId??reference.sessionId);
    if(current.sessionId!==reference.sessionId||current.bindingId!==reference.bindingId||current.routingVersion!==reference.routingVersion)throw failure('STALE_SESSION_ROUTE','协调会话绑定已变化。');
    reference=current;
    const operationId=context.options?.agentTask?.taskId;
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
    const revisedReview = rootFailure && JSON.parse(rootFailure).code === "SHADOW_REQUIREMENT_CHANGED";
    const reportBatchId = this.dispatch.progress?.reportBatch(originalSource, ownerId);
    const isProgressReport = Boolean(reportBatchId);
    let progressBatchId = reportBatchId;

    const execution={reference,message,context,turnId,startedAt,rootTurnId,request,shadow,ownerId,resumed,saved,task,receipt,originalSource,resultReview,revisedReview,reportBatchId,isProgressReport};
      this.saveTurn(execution,"running");
        if (context.options?.agentTask?.taskId) this.store.updateAgentTask(context.options.agentTask.taskId, { targetTurnId: turnId });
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
      if (context.options?.agentTask?.taskId) {
        // Publish only after Turn, Task and Delivery admission have committed.
        // Queued collaboration messages also need the ordinary running projection.
        this.emitEvent("AgentWorkStarted", {
          sessionId: reference.sessionId, task: this.store.getAgentTask(context.options.agentTask.taskId)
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
    if(execution.shadow){const shadow=this.dispatch.shadow.assertDelegate(execution.reference.logicalSessionId);if(shadow.requirement_revision!==execution.shadow.requirement_revision)throw failure('SHADOW_REQUIREMENT_CHANGED','汇总要求已变化。');}
    return turn;
  }
  saveCheckpoint(execution,checkpoint) {
    const {request,resumed,context,reference}=execution,phase=checkpoint.phase;
    if(checkpoint.taskId!==execution.task.id||checkpoint.logicalSessionId!==reference.logicalSessionId||checkpoint.rootTurnId!==execution.rootTurnId)throw failure('COORDINATION_CHECKPOINT_INVALID','续作范围不匹配。');
    if(request&&!['failed','cancelled'].includes(phase))this.requests.update(request.request_id,{phase});
    const operationId=resumed?.operation.taskId??context.options?.agentTask?.taskId;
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
      const children = this.store.selectAll(`SELECT ${childCreationSource} AS createdBySessionId,id,title,lifecycle_state AS state FROM task_presentation AS tasks WHERE parent_task_id=? AND archived=0 AND COALESCE(deletion_status,'')='' ORDER BY updated_at DESC LIMIT 20`, [task.id]);
      const executionContext=this.executionContext(task,ownerId,originalSource,request);
      const planId=executionContext?.plan.planId;
      const payload = { requestContext, task: { id: task.id, title: task.title}, contributors, children,
        shadowSummary: this.dispatch.shadow && (planId || reportBatchId) ? this.store.selectOne(`SELECT report_id,body,decision_json,requirement_revision,created_at
          FROM coordination_shadow_reports WHERE main_session_id=? AND source_turn_id IN (?,?) ORDER BY created_at DESC LIMIT 1`,
          [ownerId, planId && `summary-plan:${planId}` || null, reportBatchId && `summary-batch:${reportBatchId}:${shadow?.requirement_revision}` || null]) : null,
        pendingDecisions: (this.dispatch.shadow?.decisions?.pending(ownerId,planId) ?? []).filter(d => (d.planId??null)===(planId??null)),
        executionContext,
        mainRecentRequests: shadow ? this.store.selectAll(`SELECT id,text FROM session_items WHERE session_id=? AND type='userMessage' ORDER BY created_at DESC,id DESC LIMIT 8`,
          [this.store.getLogicalSession(shadow.main_session_id).legacySessionId]) : [],
        dispatches: this.dispatch.listForParent(task.id).map(row=>{
          const request = JSON.parse(this.dispatch.get(row.dispatchId)?.request_json ?? "{}");
          return {...row, action:request.action, title:request.creation?.title ?? null,closeoutMode:request.closeoutMode??null,reviewCriteria:request.reviewCriteria??null,
            errorMessage:String(row.errorMessage??"").slice(0,300)};
        }),
        history: history.reverse().map(item => ({ role: item.type, text: String(item.text ?? "").slice(0, 1800),
          truncated: item.textTruncated || String(item.text ?? "").length > 1800 })),
        progressBatch: reportBatchId ? JSON.parse(this.dispatch.progress?.batch(reportBatchId)?.snapshot_json ?? "null") : null,
        sourceType: originalSource?.type ?? "unknown",
        continuation: saved ? { segment: saved.segment, originalTurnId: rootTurnId, restoredReadCount: reads.length } : null,
        message: saved?.message ?? (typeof message === "string" ? message : message.text) };
      if (shadow && originalSource?.coordinationPurpose === "shadow_delivery_blocked") {
        const notice = this.dispatch.mailbox.raw(reference.logicalSessionId, originalSource.mailboxMessageId);
        payload.deliveryBlock = this.dispatch.shadow.deliveryBlockContext(notice, JSON.parse(notice.authorization_json));
        if (!payload.deliveryBlock) throw failure("SHADOW_DELIVERY_EVENT_RETIRED", "原交付阻塞已变化，当前通知已失效。");
      }
    return {payload,session};
  }
  applyPlan(execution,checkpoint,plan) {
    const {decision,...validated}=plan;
    if(!validateCoordinationPlan(validated))throw failure('COORDINATION_PLAN_INVALID','协调计划不符合执行合同。');
    this.live(execution);
    const {reference,task,request,shadow,ownerId,originalSource,rootTurnId,turnId,receipt,isProgressReport}=execution;
    const management = originalSource?.coordinationPurpose === "shadow_requirement"
      ? this.dispatch.get(originalSource.coordinationDispatchId) : null;
    if (management && JSON.parse(management.request_json).action === "request_reclamation") {
      if (plan.kind === "dispatch" || plan.items.some(item => item.taskId !== management.target_task_id)
          || plan.progressUpdates.some(update => update.taskId !== management.target_task_id)) {
        throw failure("RECLAMATION_SCOPE_INVALID","回收审核只可处理指定子任务的已有结果。");
      }
    }
    const session=this.store.getSession(reference.sessionId);
    let progressBatchId=execution.reportBatchId,admissionStarted=false,admissionReceipt=null;
    const saveCheckpoint=phase=>this.saveCheckpoint(execution,{...checkpoint,phase});
    const saveTurn=(...args)=>this.saveTurn(execution,...args);
    saveCheckpoint('admitting');
      progressBatchId = this.dispatch.progress?.resolveHostBatch({ ownerId, taskId: task.id,
        source: originalSource, request: request && this.requests.get(request.request_id) }) ?? null;
      let answer = plan.reply;
      let dispatchAdmission;
      let executionPlan=this.executionContext(task,ownerId,originalSource,request)?.plan??null;
      if (plan.decisionRequest?.stepIds.some(id=>!executionPlan?.steps.some(step=>step.stepId===id)))
        throw failure("CHECKLIST_DECISION_SCOPE_INVALID","决策关联的事项不属于本次请求。");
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
          const setting=this.dispatch.setAutoReclaim(metadata,{taskId:item.taskId,enabled:item.action==="enable_auto_reclaim",requestKey:rootTurnId});
          answer=setting.autoReclaimOnCompletion ? "已开启该子任务的完工自动回收。" : "已关闭该子任务的完工自动回收。";
        }
        admissionStarted=true;
      }
      if (plan.kind === "deliver") {
        const delivery = this.dispatch.deliverChild({
          sessionId: reference.logicalSessionId ?? reference.sessionId, providerBindingId: reference.bindingId
        }, { taskId: plan.items[0].taskId, requestKey: rootTurnId });
        admissionStarted = true;
        admissionReceipt = delivery.operationId;
        answer = `已受理独立交付，子任务会保留。交付作业 ${delivery.operationId}。`;
      }
      if (plan.kind === "dispatch") saveCheckpoint("admitting");
      if (plan.kind === "dispatch") {
        const binding=this.ensureDispatchPlan(task,reference,ownerId,originalSource,request,rootTurnId,plan);
        executionPlan=binding?.plan??null;
        if (progressBatchId && this.checklists && this.checklists.repository.planForBatch(progressBatchId)!==executionPlan?.planId) progressBatchId=null;
        this.assertCurrent(reference, task);
        admissionStarted = true;
        const admitted = this.dispatch.acceptDispatch({ sessionId: reference.logicalSessionId ?? reference.sessionId,
          providerBindingId: reference.bindingId }, { items: plan.items.map((item, index) => ({
            action: item.action, text: item.text,
            ...(item.closeoutMode ? { closeoutMode: item.closeoutMode, reviewCriteria: item.reviewCriteria } : {}),
            idempotencyKey: `${rootTurnId}:${index}`,
            ...(item.action !== "create" ? { taskId: item.taskId } : {
              creation: { title: item.title, roleId: item.agentId }
            })
          })) }, {sourceTurnId:rootTurnId,batchId:progressBatchId, managementDispatchId: originalSource?.coordinationPurpose === "shadow_requirement" ? originalSource.coordinationDispatchId : null});
        progressBatchId = admitted.batchId;
        dispatchAdmission = admitted;
        if(executionPlan){
          this.checklists.repository.bindBatch(executionPlan.planId,progressBatchId);
          for(const [index,accepted] of admitted.dispatches.entries()){
            let current=this.checklists.read(task.id,{planId:executionPlan.planId});
            const item=plan.items[index];
            let step=current.steps.find(s=>s.stepId===binding.stepIds[index]);
            if (!step) {
              const added=this.checklists.mutate(task.id,{action:'add',planId:current.planId,expectedRevision:current.revision,
                operationId:`${rootTurnId}:step:${index}`,text:(item.title||this.store.getTask(item.taskId)?.title||item.text).slice(0,120),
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
        this.saveContinuationWaits(task,ownerId,executionPlan,plan.continuationPlans);
        const decision=plan.decisionRequest?this.dispatch.shadow.decisions?.propose({mainId:ownerId,shadowId:reference.logicalSessionId,planId:executionPlan?.planId??null},plan.decisionRequest):null;
        if(decision?.status==='pending'&&executionPlan)for(const stepId of decision.stepIds)if(executionPlan.steps.some(s=>s.stepId===stepId))this.checklists.repository.wait(executionPlan.planId,{stepId,kind:'decision',resourceId:decision.id});
        const ready = plan.progressUpdates.filter(update => update.outcome === "ready" && !(plan.kind === "deliver" && update.taskId === plan.items[0].taskId));
        if (plan.reply.trim() || ready.length) {
          const report = this.dispatch.shadow.publish({ shadowId: reference.logicalSessionId, turnId, revision: shadow.requirement_revision,
            body: plan.reply.trim() || ready.map(update => update.summary).join("\n") || "子任务结果已检查，正在交付。", batchId: progressBatchId,planId:executionPlan?.planId??null,
            decision:this.dispatch.shadow.decisions?null:plan.decision.trim() ? { question: plan.decision, sourceTurnId: turnId } : null });
          for(const update of plan.progressUpdates.filter(item=>["needs_work","needs_input"].includes(item.outcome))) {
            if(!this.dispatch.shadow.allowsModelReview(update.taskId))continue;
            const row=this.store.selectOne(`SELECT dispatch_id,report_message_id FROM task_coordination_dispatches
              WHERE parent_task_id=? AND target_task_id=? ORDER BY rowid DESC LIMIT 1`,[task.id,update.taskId]);
            if(row?.report_message_id && row.report_message_id===originalSource?.mailboxMessageId)
              this.dispatch.blockReviewedResult(row.dispatch_id,row.report_message_id,'CHILD_REVIEW_NEEDS_ACTION',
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
      this.emitEvent('SessionCoordinationCompleted',{turnId,hasAgentMessage:false,continuationOperationId:next.taskId,continuationStatus:'queued',label},{sessionId:reference.sessionId});
      this.effect('queue.wake',{sessionId:reference.sessionId,operationId:next.taskId});
      return {...receipt,continuation:{operationId:next.taskId,status:'queued'}};
    }
    // Retirement is allowed to settle its own existing turn, but cannot mutate
    // another binding's Session or create any new work.
    this.saveCheckpoint(execution,checkpoint);this.saveTurn(execution,status,null,error);
    if(execution.resultReview && error && error.code!=="SHADOW_REQUIREMENT_CHANGED" && status==="failed") {
      const mailId=execution.originalSource?.mailboxMessageId;
      const targets=mailId?this.dispatch.pendingShadowReviewTargets(reference.logicalSessionId,mailId):[];
      for(const taskId of targets){
        if(!this.dispatch.shadow.allowsModelReview(taskId))continue;
        const row=this.store.selectOne("SELECT dispatch_id FROM task_coordination_dispatches WHERE target_task_id=? AND report_message_id=? ORDER BY rowid DESC LIMIT 1",[taskId,mailId]);
        if(row)this.dispatch.blockReviewedResult(row.dispatch_id,mailId,"CHILD_REVIEW_FAILED",
          `评审未完成（${error.code}）：${error.message}。可在父任务直接回收，或打开子任务人工签收。`);
      }
    }
    if(request&&status!=='completed')this.requests.finish(request.request_id,status,error);
    const item=error?{id:`${turnId}:failure`,turnId,type:'system',title:'协调执行未完成',text:error.message,status,turnStatus:status,createdAt:new Date().toISOString()}:null;
    this.emitEvent('SessionCoordinationCompleted',{turnId,...(item?{item}:{hasAgentMessage:false})},{sessionId:reference.sessionId});
    return receipt;
  }
  reviewFailure(mainId){return this.recoverableShadowReviews(mainId).next().value?.code??null;}
  turnStatus(reference,turnId){return this.store.getSessionTurn(reference.sessionId,reference.bindingId,turnId);}
}
