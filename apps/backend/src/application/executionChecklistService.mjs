import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { coordinationDelegation } from "../domain/coordinationDelegation.mjs";
import { validateChecklistDependencies } from "../domain/executionChecklistPolicy.mjs";
import { verificationPauseForPlan } from "../store/verificationBudgetDatabaseService.mjs";

const fail = (code, statusCode = 409) => { throw Object.assign(new Error(code), { code, statusCode }); };
const text = (value, max = 2000) => {
  if (typeof value !== "string" || !value.trim() || value.length > max) fail("CHECKLIST_INVALID_TEXT", 400);
  return value.trim();
};
const states = new Set(["pending", "inProgress", "completed", "blocked"]);

// Each plan tracks one instruction. Only explicitly enabled plans can continue the Session.
export class ExecutionChecklistService {
  constructor({ store, changed = () => {}, clock = () => new Date().toISOString() }) {
    Object.assign(this, { store, changed, clock });
    this.repository = store.records.executionChecklistPlans;
  }
  read(workerSessionId, options = {}) {
    const selected = this.repository.get(workerSessionId, options);
    if (selected) return selected;
    if (options.planId || options.instructionId) return null;
    const value = this.store.records.executionChecklist.currentPlan(workerSessionId);
    if (!value) return null;
    // Old execution leases are ignored; only item progress determines display.
    value.lifecycle = value.steps.length && value.steps.every(step => step.status === "completed") ? "completed" : "active";
    value.stopReason = null;
    return value;
  }
  workerSession(workerSessionId) {
    const task = this.store.getWorkerSession(workerSessionId);
    if (!task) fail("WORKER_SESSION_NOT_FOUND", 404);
    if (task.archived || task.deleted_at || task.deletion_status || ["canceled","cancelled"].includes(task.lifecycle_state)) fail("CHECKLIST_WORKER_SESSION_INACTIVE");
    return task;
  }
  authorizedSession(context) {
    const { metadata, binding } = context ?? {};
    const logical = metadata?.logicalSessionId && this.store.getLogicalSession(metadata.logicalSessionId);
    const session = logical?.legacySessionId && this.store.getSession(logical.legacySessionId);
    if (!binding || session?.sessionKind !== "worker" || !session.workerSessionId ||
        metadata.workerSessionId !== session.workerSessionId || metadata.sessionId !== session.id) fail("CHECKLIST_SESSION_SCOPE_REQUIRED", 403);
    if(logical.activeBinding?.state!=='active'||logical.archived||logical.deletedAt||session.archived||session.deletedAt
      ||metadata.providerBindingId&&metadata.providerBindingId!==logical.activeBinding.bindingId)fail('CHECKLIST_SESSION_LEASE_CHANGED',403);
    const delegation = coordinationDelegation(this.store,logical.logicalSessionId);
    if (binding.delegation?.mainSessionId !== delegation?.mainSessionId ||
        binding.delegation?.kind !== delegation?.kind) fail("CHECKLIST_SESSION_LEASE_CHANGED", 403);
    const ownerLogicalSessionId=delegation?.mainSessionId??logical.logicalSessionId;
    if (ownerLogicalSessionId !== session.workerSessionId) fail("CHECKLIST_SESSION_LEASE_CHANGED", 403);
    const task = this.workerSession(ownerLogicalSessionId);
    if (task.legacy_session_id !== (delegation?.ownerSessionId ?? session.id)) fail("CHECKLIST_SESSION_LEASE_CHANGED", 403);
    return { task, logical, session, ownerLogicalSessionId };
  }
  scope(context) {
    const authorized = this.authorizedSession(context);
    const { session } = authorized;
    const turnId = context.metadata.turnId ?? session.external?.activeTurnId ?? session.rawStatus?.activeTurnId;
    const candidate = this.store.getAgentTaskForTurn(session.id, turnId) ?? this.store.getRunningAgentTaskForSession(session.id);
    const operation = turnId && candidate?.targetTurnId && candidate.targetTurnId !== turnId ? null : candidate;
    const sourceOperationId = operation?.operationId ?? null;
    const link = operation?.source?.checklistContinuation;
    const instructionId = link?.instructionId ?? (sourceOperationId && this.instructionRoot?.(sourceOperationId))?.instructionId
      ?? sourceOperationId ?? turnId;
    const planId = link?.planId ?? operation?.source?.executionPlanId
      ?? (instructionId ? this.repository.planIdForInstruction(session.workerSessionId, instructionId) : null);
    return { ...authorized, sourceOperationId, instructionId, planId };
  }
  save(value, {initialRuntime = null} = {}) {
    value.completedCount = value.steps.filter(step => step.status === "completed").length;
    value.updatedAt = this.clock();
    this.repository.save(value);
    // Only creation selects a plan. Concurrent revisions always update their own history.
    if (initialRuntime) {
      this.repository.saveRuntime(value.planId, initialRuntime);
      this.store.records.executionChecklist.saveCurrentPlan(value);
    }
    // Stable timeline identity within a batch; a new batch retains the closed
    // predecessor as a historical item. Closing only changes presentation.
    const logical = this.store.getLogicalSession(value.logicalSessionId);
    if (logical?.legacySessionId) this.store.upsertTimelineItemProjection(logical.legacySessionId, {
      id: value.planId, type: "executionChecklist", title: "执行清单", text: `执行清单 ${value.completedCount}/${value.steps.length}`,
      turnId: value.anchorTurnId, turnStatus: "completed", status: "completed", bindingId: value.anchorBindingId,
      createdAt: value.createdAt, rawMetadataJSON: JSON.stringify({ executionPlan: this.display(value, false) })
    });
    this.store.scheduleSave();
  }
  resolveAssignment(parentWorkerSessionId, assignment, strict = false) {
    if (!assignment) return null;
    const dispatch = assignment.dispatchId && this.store.records.executionChecklist.dispatch(assignment.dispatchId);
    if (strict && dispatch && JSON.parse(dispatch.request_json).action==="request_reclamation")
      fail("CHECKLIST_ASSIGNMENT_SCOPE_INVALID",403);
    const workerSessionId = assignment.workerSessionId ?? dispatch?.target_worker_session_id ?? null;
    const task = workerSessionId && this.store.getWorkerSession(workerSessionId);
    const parent = this.store.getWorkerSession(parentWorkerSessionId);
    const invalid = (assignment.dispatchId && (!dispatch || dispatch.parent_worker_session_id !== parentWorkerSessionId))
      || (assignment.workerSessionId && dispatch?.target_worker_session_id && assignment.workerSessionId !== dispatch.target_worker_session_id)
      || (workerSessionId && (!task || task.parent_logical_session_id !== parentWorkerSessionId || task.project_id !== parent?.project_id));
    if (invalid) {
      if (strict) fail("CHECKLIST_ASSIGNMENT_SCOPE_INVALID", 403);
      return { ...assignment, title: "关联会话不可用", status: "unavailable" };
    }
    const session = task?.legacy_session_id && this.store.getSession(task.legacy_session_id);
    let title = task?.title;
    if (!title && dispatch?.request_json) {
      try { title = JSON.parse(dispatch.request_json).creation?.title; } catch {}
    }
    return { ...assignment, workerSessionId, title: title ?? "正在创建子会话",
      sessionId: session?.id ?? null,
      status: ["running", "blocked"].includes(session?.status) ? session.status
        : dispatch?.status ?? session?.status ?? "pending",
      reason: dispatch?.error_message ?? null };
  }
  display(value, enrichAssignments = true) {
    if (!value) return null;
    const { schemaVersion, planId, workerSessionId, revision, explanation, steps, completedCount, updatedAt } = value;
    const lifecycle = steps.length && steps.every(step => step.status === "completed") ? "completed" : "active";
    const runtime=this.repository.runtime(planId);
    const continuation=runtime?{enabled:runtime.enabled,state:runtime.state,generation:runtime.generation,pauseReason:runtime.pauseReason??null,
      reason:runtime.reason??null,nextStepIds:runtime.nextStepIds??[],canPause:runtime.enabled&&!['completed','cancelled','paused_user'].includes(runtime.state),
      canResume:['paused_user','needs_attention'].includes(runtime.state)}:null;
    return { schemaVersion, planId, workerSessionId, revision, closed: value.closed === true, lifecycle, stopReason: runtime?.pauseReason??null, continuation, explanation, steps: steps.map(step => ({ ...step,
      ...(step.assignment ? { assignment: enrichAssignments ? this.resolveAssignment(workerSessionId, step.assignment) : step.assignment } : {}) })), completedCount, updatedAt };
  }
  publish(value) { this.changed(value); }
  result(value, receipt = null) {
    return { checklist: value, receipt, remaining: value.steps.filter(step => step.status !== "completed"),
      instruction: this.repository.runtime(value.planId)?.enabled
        ? "这是持续推进执行清单；未完成事项必须有有效执行或明确依赖。关闭仅隐藏卡片；用户停止和预算暂停优先。完成标记不等于产品验收。"
        : "这是历史进度清单，不会自动激活。继续已授权工作并更新进度；关闭卡片不等于停止。" };
  }
  mutate(workerSessionId, input, context = {}) {
    if (input.action === "close") {
      if (!this.store.getWorkerSession(workerSessionId)) fail("WORKER_SESSION_NOT_FOUND", 404);
    } else this.workerSession(workerSessionId);
    if (!["create", "add", "edit", "remove", "move", "status", "assign", "unassign", "close"].includes(input.action)) fail("CHECKLIST_INVALID_ACTION", 400);
    if(context.model&&input.executionEnabled===false)fail('CHECKLIST_USER_CONTROL_REQUIRED',403);
    const operationId = text(input.operationId, 200);
    const allowed = ["operationId", "expectedRevision", "action", "itemId", "text", "condition", "status", "reason", "position", "steps", "itemIds", "workerSessionId", "dispatchId", "planId", "phase", "dependsOnStepIds", "executionEnabled"];
    if (Object.keys(input).some(key => !allowed.includes(key))) fail("CHECKLIST_UNKNOWN_FIELD", 400);
    let value, receipt, archived, initialRuntime;
    this.store.runInTransaction(() => {
      const owner = context.ownerLogicalSessionId ?? context.logicalSessionId;
      if (owner && owner !== workerSessionId) fail("CHECKLIST_SESSION_LEASE_CHANGED", 403);
      let sourceOperationId = context.sourceOperationId;
      if (input.action === "create" && sourceOperationId === undefined && context.logicalSessionId) {
        const projection = this.store.getLogicalSession(context.logicalSessionId)?.legacySessionId;
        sourceOperationId = projection ? this.store.getRunningAgentTaskForSession(projection)?.operationId ?? null : null;
      }
      const instructionRoot = input.action === "create" && sourceOperationId && this.instructionRoot?.(sourceOperationId);
      const instructionId = instructionRoot?.instructionId ?? context.instructionId
        ?? (input.action === "create" ? sourceOperationId ?? context.turnId : undefined);
      const replay = this.store.records.executionChecklist.operationReceipt(workerSessionId, operationId);
      if (replay) {
        if (!isDeepStrictEqual(replay.request, input)) fail("CHECKLIST_OPERATION_CONFLICT");
        receipt = replay.receipt;
        value = this.read(workerSessionId, { planId: receipt.planId, instructionId });
        if (!value) fail("CHECKLIST_OPERATION_CONFLICT");
        return;
      }
      // Follow the original instruction even if a later input selected a different card.
      value = this.read(workerSessionId, {planId:input.planId, instructionId});
      if (input.planId && !value) fail("CHECKLIST_NOT_FOUND", 404);
      if (!value && input.action === "create") value = this.read(workerSessionId);
      if ((value?.revision ?? 0) !== input.expectedRevision) fail("CHECKLIST_STALE_REVISION");
      if (value && owner && value.logicalSessionId !== owner) fail("CHECKLIST_SESSION_LEASE_CHANGED", 403);
      if (input.action === "create") {
        if (!context.logicalSessionId || !context.turnId || !context.bindingId) fail("CHECKLIST_ACTIVE_TURN_REQUIRED", 403);
        const steps = input.steps;
        if (!Array.isArray(steps) || steps.length < 1 || steps.length > 200) fail("CHECKLIST_INVALID_STEPS", 400);
        const previousRevision = value?.revision ?? 0;
        const request = this.store.records.executionChecklist.shadowRequest(context.logicalSessionId, owner);
        const previousPlanId = value?.planId;
        let budgetSessionId = instructionRoot?.sessionId ?? context.logicalSessionId;
        if (value && (value.instructionId===instructionId || value.lifecycle==='completed')) {
          value.closed = true;
          value.revision++;
          this.save(value);
          archived = value;
          const previousRuntime=this.repository.runtime(value.planId);
          if (value.instructionId === instructionId && previousRuntime?.budgetSessionId)
            budgetSessionId = previousRuntime.budgetSessionId;
          if(previousRuntime)this.repository.saveRuntime(value.planId,{...previousRuntime,state:'cancelled',pauseReason:'superseded',generation:previousRuntime.generation+1});
        }
        value = { schemaVersion: 1, planId: previousPlanId ? `checklist:${workerSessionId}:${randomUUID()}` : `checklist:${workerSessionId}`, workerSessionId,
          revision: previousRevision + (archived ? 1 : 0), closed: false,
          ...(request ? {originRequestId:request.request_id} : {}),
          logicalSessionId: owner, instructionId, anchorTurnId: context.turnId, anchorBindingId: context.bindingId,
          lifecycle: "active", stopReason: null, explanation: null, createdAt: this.clock(), updatedAt:this.clock(), steps: steps.map((step, ordinal) => ({
            stepId: `item:${randomUUID()}`, ordinal, text: text(step.text), condition: step.condition ? text(step.condition) : "",
            status: "pending", reason: null,phase:step.phase??"implementation",dependsOnStepIds:step.dependsOnStepIds??[] })) };
        initialRuntime = {enabled:context.model===true&&input.executionEnabled!==false,state:'idle',generation:0,
          responsibleSessionId:coordinationDelegation(this.store,context.logicalSessionId)?.kind==='request-shadow'?owner:context.logicalSessionId,ownerSessionId:owner,pauseReason:null,nextStepIds:[],
          instructionId,sourceOperationId,budgetSessionId};
      } else if (input.action === "close") {
        if (!value) fail("CHECKLIST_NOT_FOUND", 404);
        value.closed = true;
      } else {
        if (!value) fail("CHECKLIST_NOT_FOUND", 404);
        if (["assign", "unassign", "close"].includes(input.action)) {
          const ids = input.itemIds ?? (input.itemId ? [input.itemId] : []);
          if (!Array.isArray(ids) || !ids.length || ids.length > 200) fail("CHECKLIST_INVALID_ITEMS", 400);
          const selected = ids.map(id => value.steps.find(step => step.stepId === id));
          if (selected.some(step => !step)) fail("CHECKLIST_ITEM_NOT_FOUND", 404);
          let assignment;
          if (input.action === "assign") {
            if (!input.workerSessionId && !input.dispatchId) fail("CHECKLIST_ASSIGNMENT_REQUIRED", 400);
            assignment = { ...(input.workerSessionId ? { workerSessionId: text(input.workerSessionId, 200) } : {}),
              ...(input.dispatchId ? { dispatchId: text(input.dispatchId, 200) } : {}) };
            if (assignment.dispatchId) {
              const links=this.repository.assignments(workerSessionId,[assignment.dispatchId],{activeOnly:false});
              if (links.some(link=>link.planId!==value.planId)) fail("CHECKLIST_ASSIGNMENT_SCOPE_INVALID",403);
            }
            const resolved=this.resolveAssignment(workerSessionId, assignment, true);
            assignment={...assignment,...(resolved.workerSessionId?{workerSessionId:resolved.workerSessionId}:{}),title:resolved.title};
          }
          for (const step of selected) {
            if (step.completionEvidence && (!assignment || assignment.dispatchId!==step.assignment?.dispatchId || assignment.workerSessionId!==step.assignment?.workerSessionId)) {
              delete step.completionEvidence;
              step.status="pending";
              step.reason=null;
            }
            if (assignment) step.assignment = {...assignment,assignedAt:this.clock(),executionRevision:step.executionRevision??0};
            else delete step.assignment;
          }
        } else {
        const index = value.steps.findIndex(step => step.stepId === input.itemId);
        if (input.action === "add") {
          if (value.steps.length >= 200) fail("CHECKLIST_TOO_MANY_ITEMS", 400);
          value.steps.push({ stepId: `item:${randomUUID()}`, ordinal: value.steps.length, text: text(input.text),
            condition: input.condition ? text(input.condition) : "", status: "pending", reason: null, phase:input.phase??"implementation", dependsOnStepIds:input.dependsOnStepIds??[] });
        } else {
          if (index < 0) fail("CHECKLIST_ITEM_NOT_FOUND", 404);
          const step = value.steps[index];
          if (input.action === "remove") value.steps.splice(index, 1);
          else if (input.action === "edit") {
            if (input.text !== undefined) step.text = text(input.text);
            if (input.condition !== undefined) step.condition = input.condition === "" ? "" : text(input.condition);
            // A new definition cannot inherit an old completion claim.
            if (step.status === "completed") { step.status = "pending"; step.reason = null; }
            if(input.phase!==undefined)step.phase=input.phase;
            if(input.dependsOnStepIds!==undefined)step.dependsOnStepIds=input.dependsOnStepIds;
            step.executionRevision=(step.executionRevision??0)+1;
            delete step.completionEvidence;
            step.definitionChangedAt=this.clock();
          } else if (input.action === "move") {
            if (!Number.isInteger(input.position) || input.position < 0 || input.position >= value.steps.length) fail("CHECKLIST_INVALID_POSITION", 400);
            value.steps.splice(index, 1); value.steps.splice(input.position, 0, step);
          } else if (input.action === "status") {
            if (!states.has(input.status)) fail("CHECKLIST_INVALID_STATUS", 400);
            step.status = input.status;
            step.reason = input.reason ? text(input.reason) : null;
            if (step.status === "blocked" && !step.reason) fail("CHECKLIST_BLOCK_REASON_REQUIRED", 400);
          } else fail("CHECKLIST_INVALID_ACTION", 400);
        }
        }
        if(['edit','remove','assign','unassign','status'].includes(input.action))for(const id of input.itemIds??[input.itemId])if(id)this.repository.clearWait(value.planId,id);
        value.steps.forEach((step, ordinal) => { step.ordinal = ordinal; });
        value.lifecycle = value.steps.length && value.steps.every(step => step.status === "completed") ? "completed" : "active";
        value.stopReason = null;
      }
      value.revision++;
      if(value.steps.some(step=>!['implementation','verification','delivery'].includes(step.phase??'implementation')))fail('CHECKLIST_INVALID_PHASE',400);
      validateChecklistDependencies(value.steps);
      this.save(value, {initialRuntime});
      receipt = { operationId, revision: value.revision, planId:value.planId };
      this.store.records.executionChecklist.recordReceipt(workerSessionId, operationId, input, receipt);
    });
    if (archived) this.publish(archived);
    this.publish(value);
    return this.result(value, receipt);
  }

  control(workerSessionId, input, user = {}) {
    const {planId,action,expectedRevision}=input;
    if(!user.authenticated || !planId || !['pause','resume'].includes(action))fail('CHECKLIST_USER_CONTROL_REQUIRED',403);
    let result;
    this.store.runInTransaction(()=>{
      const value=this.read(workerSessionId,{planId});if(!value)fail('CHECKLIST_NOT_FOUND',404);
      const receipt=input.operationId&&this.store.records.executionChecklist.operationReceipt(workerSessionId, input.operationId);
      if(receipt){if(!isDeepStrictEqual(receipt.request,input))fail('CHECKLIST_OPERATION_CONFLICT');result=this.result(value,receipt.receipt);return;}
      if(value.revision!==expectedRevision)fail('CHECKLIST_STALE_REVISION');
      this.workerSession(workerSessionId);
      const runtime=this.repository.runtime(planId)??{enabled:true,state:'idle',generation:0,responsibleSessionId:value.logicalSessionId,instructionId:value.instructionId};
      if (action === 'resume') {
        const blocked = verificationPauseForPlan(this.store, value, runtime);
        if (blocked) fail(blocked);
      }
      this.repository.saveRuntime(planId,{...runtime,enabled:true,generation:runtime.generation+1,operationId:null,lastCompletedKey:null,lastNoProgress:null,
        state:action==='pause'?'paused_user':'idle',pauseReason:action==='pause'?'user':null,reason:null});
      value.revision++;this.save(value);
      const accepted={operationId:input.operationId??null,planId,revision:value.revision};
      if(input.operationId)this.store.records.executionChecklist.recordReceipt(workerSessionId, input.operationId, input, accepted);
      result=this.result(value,accepted);
    });
    this.publish(result.checklist);return result;
  }
  retireLegacyContinuations() {
    // Withdraw only unsent messages from the removed automatic scheduler.
    // Ordinary user messages and already running operations are untouched.
    this.store.records.executionChecklist.retireContinuation();
  }
}
