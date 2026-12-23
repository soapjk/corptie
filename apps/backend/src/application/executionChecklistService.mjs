import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { coordinationDelegation } from "../domain/coordinationDelegation.mjs";
import { completionSuggestionForTask } from "./taskAcceptance.mjs";
import { eligibleChecklistSteps, validateChecklistDependencies } from "../domain/executionChecklistPolicy.mjs";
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
  // Only the authenticated command path can create or replace a Goal.
  // A checklist update, model instruction or ordinary message cannot opt in.
  goalCommand({workerSessionId,sessionId,bindingId,commandId,sourceType,deviceId,messageGrantRevision,args}) {
    const worker=this.workerSession(workerSessionId),route=this.store.getLogicalSession(workerSessionId);
    if (!["desktop","remote-client","feishu"].includes(sourceType) || !commandId || !bindingId ||
        worker.legacy_session_id!==sessionId || route?.legacySessionId!==sessionId ||
        route.activeBinding?.bindingId!==bindingId || route.activeBinding.state!=="active" || route.transitionState)
      fail("GOAL_SESSION_CHANGED",403);
    if (sourceType==="remote-client" && (!deviceId || !Number.isSafeInteger(messageGrantRevision)))
      fail("DEVICE_REVOKED",403);
    const selected=this.store.selectOne(`SELECT p.plan_id FROM execution_checklist_plans p
      JOIN execution_checklist_runtime r USING(plan_id) WHERE p.owner_session_id=? AND p.worker_session_id=?
        AND json_extract(r.body_json,'$.goal') IS NOT NULL ORDER BY p.rowid DESC LIMIT 1`,[workerSessionId,workerSessionId]);
    const plan=selected && this.read(workerSessionId,{planId:selected.plan_id});
    const runtime=plan && this.repository.runtime(plan.planId);
    const active=runtime && !["cancelled","completed"].includes(runtime.state);
    if (!args) return {text:runtime && runtime.state!=="cancelled" ?
      `${runtime.goal.objective}\n${runtime.reason ?? (active ? runtime.pauseReason ? "已暂停" : "正在推进" : "已完成")}` : "当前会话没有 Goal。"};
    const replay=this.store.records.executionChecklist.operationReceipt(workerSessionId,commandId);
    if (replay) {
      if (replay.request.goalCommand!==args || replay.request.sourceType!==sourceType || replay.request.deviceId!==deviceId)
        fail("CHECKLIST_OPERATION_CONFLICT");
      return replay.receipt;
    }
    const controlling=["pause","resume","clear"].includes(args);
    const edit=args.startsWith("edit ");
    if ((controlling || edit) && !active && !(args==="clear" && runtime)) fail("GOAL_NOT_ACTIVE");
    if (!controlling && !edit && active) fail("GOAL_ALREADY_ACTIVE");
    const deviceGrant=sourceType==="remote-client" ? {deviceId,messageGrantRevision} : null;
    const work=runtime?.operationId && this.store.getAgentTask(runtime.operationId);
    if (args==="resume" || !controlling) {
      if ((work && ["accepted","preparing","queued","waiting_dispatch","waiting_workspace","running"].includes(work.status)) || this.store.hasUnsettledSessionTurn(sessionId))
        fail("GOAL_EXECUTION_IN_FLIGHT");
      const paused=verificationPauseForPlan(this.store,{workerSessionId,logicalSessionId:workerSessionId},runtime??{});
      if (paused) fail(paused);
    }
    let result;
    if (controlling || edit) {
      if (args==="resume" && !["paused_user","needs_attention","paused_budget"].includes(runtime.state)) fail("GOAL_ALREADY_ACTIVE");
      const cancel=edit || args==="clear",pause=args==="pause";
      this.repository.saveRuntime(plan.planId,{...runtime,generation:runtime.generation+1,
        state:cancel?"cancelled":pause?"paused_user":"idle",pauseReason:cancel||pause?"user":null,
        goal:{...runtime.goal,bindingId,...(args==="resume" && {deviceGrant})},operationId:pause?runtime.operationId:null,
        reason:null,lastCompletedKey:null,lastNoProgress:null});
      plan.revision++;
      this.save(plan);
      this.publish(plan);
      result={text:cancel?"Goal 已清除。":pause?"已暂停 Goal 后续执行。":"已恢复原 Goal。",planId:plan.planId};
    }
    if (!controlling) {
      const objective=args.replace(/^edit\s+/,"").trim();
      if (!objective || [...objective].length>4000) fail("INVALID_COMMAND_ARGUMENTS",400);
      const current=this.read(workerSessionId);
      const created=this.mutate(workerSessionId,{action:"create",operationId:commandId+":goal",
        expectedRevision:current?.revision??0,steps:[{text:"核对原始 Goal 并交付",phase:"delivery",
          condition:"逐项说明原目标已满足的依据。缺少证据时，只补授权范围内尚未完成的工作。"}]},
        {model:true,logicalSessionId:workerSessionId,turnId:commandId,bindingId,instructionId:commandId,
          sourceOperationId:null,goal:{objective,bindingId,sourceType,deviceGrant}});
      result={text:`已设置 Goal。\n${objective}`,planId:created.checklist.planId};
    }
    this.store.records.executionChecklist.recordReceipt(workerSessionId,commandId,{goalCommand:args,sourceType,deviceId},result);
    return result;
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
    const continuation=runtime?{enabled:runtime.enabled,mode:runtime.goal?"goal":runtime.fixed?"fixed":"checklist",
      driver:runtime.enabled?"host":"none",state:runtime.state,generation:runtime.generation,pauseReason:runtime.pauseReason??null,
      reason:runtime.reason??null,nextStepIds:runtime.nextStepIds??[],canPause:runtime.enabled&&!['completed','cancelled','paused_user'].includes(runtime.state),
      canResume:['paused_user','needs_attention'].includes(runtime.state)}:null;
    return { schemaVersion, planId, workerSessionId, revision, closed: value.closed === true, lifecycle, stopReason: runtime?.pauseReason??null, continuation, explanation, steps: steps.map(step => ({ ...step,
      ...(step.assignment ? { assignment: enrichAssignments ? this.resolveAssignment(workerSessionId, step.assignment) : step.assignment } : {}) })), completedCount, updatedAt };
  }
  publish(value) { this.changed(value); }
  result(value, receipt = null) {
    return { checklist: value, receipt, remaining: value.steps.filter(step => step.status !== "completed"),
      instruction: this.repository.runtime(value.planId)?.enabled
        ? "沿原指令推进未完成事项。固定清单不得改序或扩项。验证通过后在 reason 说明本轮实际结果。Goal 验收项须逐条说明完成依据。用户停止和预算暂停优先。"
        : "这是历史进度清单，不会自动激活。继续已授权工作并更新进度；关闭卡片不等于停止。" };
  }
  bindVerification(scope,executionId) {
    if (!scope.operationId) return;
    const root=this.instructionRoot(scope.operationId);
    const plan=root && this.read(scope.executorWorkerSessionId,{instructionId:root.instructionId});
    if (!plan || !plan.steps.some(s=>s.phase==="verification")) return;
    const runtime=this.repository.runtime(plan.planId);
    if (!runtime?.enabled || ![runtime.operationId,runtime.sourceOperationId].includes(scope.operationId)) return;
    if (runtime.pauseReason || runtime.state==="cancelled") fail("CHECKLIST_CONTINUATION_RETIRED");
    const steps=eligibleChecklistSteps(plan.steps,runtime.fixed).filter(s=>s.phase==="verification");
    if (!steps.length) {
      if (plan.steps.some(s=>s.phase==="verification" && s.status!=="completed")) fail("CHECKLIST_PREREQUISITES_PENDING");
      return;
    }
    this.repository.saveRuntime(plan.planId,{...runtime,verification:{
      executionId,operationId:scope.operationId,budgetSessionId:scope.instructionId,bindingId:scope.bindingId,
      logicalSessionId:scope.logicalSessionId,taskRevision:this.workerSession(plan.workerSessionId).revision,
      steps:Object.fromEntries(steps.map(s=>[s.stepId,s.executionRevision??0]))
    }});
  }
  confirmVerification(plan,step,runtime,input) {
    const verification=runtime.verification;
    const worker=this.workerSession(plan.workerSessionId);
    const record=verification && this.store.selectOne(`SELECT status, created_at FROM verification_budget_charges
      WHERE instruction_id=? AND execution_id=? AND operation_id=? AND executor_session_id=? AND executor_worker_session_id=?`,
      [verification.budgetSessionId,verification.executionId,verification.operationId,verification.logicalSessionId,worker.id]);
    if (!record || record.status!=="passed" || verification.taskRevision!==worker.revision ||
        verification.steps[step.stepId] !== (step.executionRevision??0) ||
        this.store.getLogicalSession(verification.logicalSessionId)?.activeBinding?.bindingId!==verification.bindingId)
      fail("CHECKLIST_VERIFICATION_REQUIRED");
    if (!input.reason?.trim()) fail("CHECKLIST_EVIDENCE_REQUIRED");
    const evidence={executionId:verification.executionId,summary:text(input.reason)};
    if (plan.steps.some(s=>s.completionEvidence?.deliveryOperationId) && this.store.getWorkerSessionDeliveryBinding(worker.id)) {
      const assessment=completionSuggestionForTask(worker);
      const reported=JSON.parse(worker.acceptance_assessment_json || "{}");
      if (!assessment || !reported.integrationReceiptId || !reported.integrationSnapshotId ||
          assessment.sourceSessionId!==this.store.getLogicalSession(verification.logicalSessionId)?.legacySessionId ||
          !this.store.selectOne(`SELECT 1 FROM session_integration_acceptances a
            JOIN session_integration_snapshots s ON s.snapshot_id=a.snapshot_id AND s.worker_session_id=a.worker_session_id
            WHERE a.receipt_id=? AND a.snapshot_id=? AND a.worker_session_id=? AND s.created_at<=? AND a.created_at>=?`,
            [reported.integrationReceiptId,reported.integrationSnapshotId,worker.id,record.created_at,record.created_at]))
        fail("INTEGRATION_ACCEPTANCE_REQUIRED");
      evidence.integrationSnapshotId=reported.integrationSnapshotId;
    }
    step.completionEvidence=evidence;
  }

  mutate(workerSessionId, input, context = {}) {
    if (input.action === "close") {
      if (!this.store.getWorkerSession(workerSessionId)) fail("WORKER_SESSION_NOT_FOUND", 404);
    } else this.workerSession(workerSessionId);
    if (!["create", "add", "edit", "remove", "move", "status", "assign", "unassign", "close"].includes(input.action)) fail("CHECKLIST_INVALID_ACTION", 400);
    if(context.model&&input.executionEnabled===false)fail('CHECKLIST_USER_CONTROL_REQUIRED',403);
    const operationId = text(input.operationId, 200);
    const allowed = ["operationId", "expectedRevision", "action", "itemId", "text", "condition", "status", "reason", "position", "steps", "itemIds", "workerSessionId", "dispatchId", "planId", "phase", "dependsOnStepIds", "executionEnabled", "fixed", "requiresUser"];
    if (input.requiresUser!==undefined && (input.action!=="status" || input.status!=="blocked" || typeof input.requiresUser!=="boolean"))
      fail("CHECKLIST_INVALID_ACTION",400);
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
      const runtime=value && this.repository.runtime(value.planId);
      if (input.fixed!==undefined && (input.action!=="create" || typeof input.fixed!=="boolean")) fail("CHECKLIST_INVALID_ACTION",400);
      if (value && context.model && (input.action!=="create" || value.instructionId===instructionId)) {
        if (runtime?.fixed && ["create","add","remove","move","edit"].includes(input.action)) fail("CHECKLIST_FIXED_SCOPE",403);
        if (runtime?.goal && (input.action==="create" ||
            (input.itemIds??[input.itemId]).includes(runtime.goal.acceptanceStepId) && !["status","close"].includes(input.action)))
          fail("GOAL_OBJECTIVE_FIXED",403);
      }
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
          ...(context.goal ? {goal:{...context.goal,acceptanceStepId:value.steps[0].stepId}} :
            input.fixed===true ? {fixed:true} : {}),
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
            if (step.status==="completed") step.status="pending";
            step.definitionChangedAt=this.clock();
          } else if (input.action === "move") {
            if (!Number.isInteger(input.position) || input.position < 0 || input.position >= value.steps.length) fail("CHECKLIST_INVALID_POSITION", 400);
            value.steps.splice(index, 1); value.steps.splice(input.position, 0, step);
          } else if (input.action === "status") {
            if (!states.has(input.status)) fail("CHECKLIST_INVALID_STATUS", 400);
            if (input.status==="completed" && step.status!=="completed" && runtime?.enabled) {
              if ((runtime.fixed || runtime.goal || step.phase==="verification") &&
                  !eligibleChecklistSteps(value.steps,runtime.fixed).includes(step)) fail("CHECKLIST_PREREQUISITES_PENDING");
              if (context.model && step.assignment?.dispatchId && !step.completionEvidence?.deliveryOperationId &&
                  this.store.getWorkerSessionDeliveryBinding(workerSessionId) && step.assignment.workerSessionId &&
                  this.store.getWorkerSessionDeliveryBinding(step.assignment.workerSessionId))
                fail("CHECKLIST_DELIVERY_PENDING");
              if (step.phase==="verification") this.confirmVerification(value,step,runtime,input);
              if (step.stepId===runtime.goal?.acceptanceStepId) {
                if (value.steps.some(s=>s!==step && s.status!=="completed")) fail("GOAL_WORK_PENDING");
                if (!input.reason?.trim()) fail("GOAL_EVIDENCE_REQUIRED");
                step.completionEvidence={instructionId:value.instructionId,summary:text(input.reason)};
              }
            }
            if (input.status!=="completed") delete step.completionEvidence;
            if (input.requiresUser) step.requiresUser = true;
            else delete step.requiresUser;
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
      if (runtime?.enabled && input.action!=="create" && input.action!=="close") {
        const affected=input.itemIds??[input.itemId];
        const implementationChanged=input.action==="add" ? value.steps.at(-1)?.phase==="implementation"
          : ["edit","assign","unassign","status"].includes(input.action) && value.steps.some(s=>
            affected.includes(s.stepId) && s.phase==="implementation" && s.status!=="completed");
        if (implementationChanged && (runtime.verification || runtime.goal)) {
          delete runtime.verification;
          for (const step of value.steps) if (step.phase==="verification" && step.completionEvidence?.executionId ||
              step.stepId===runtime.goal?.acceptanceStepId && step.status==="completed") {
            step.status="pending";
            step.reason="实施内容已变更，需核对受影响的检查。";
            delete step.completionEvidence;
          }
          value.lifecycle="active";
          this.repository.saveRuntime(value.planId,{...runtime,finalized:false,state:runtime.state==="completed"?"idle":runtime.state});
        }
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
      if (runtime.state==="cancelled") fail("CHECKLIST_CONTINUATION_RETIRED");
      if (action === 'resume') {
        if (runtime.goal) {
          const work=runtime.operationId && this.store.getAgentTask(runtime.operationId);
          if (work && ["accepted","preparing","queued","waiting_dispatch","waiting_workspace","running"].includes(work.status) || this.store.hasUnsettledSessionTurn(this.workerSession(workerSessionId).legacy_session_id))
            fail("GOAL_EXECUTION_IN_FLIGHT");
          runtime.goal.bindingId=this.store.getLogicalSession(workerSessionId).activeBinding.bindingId;
        }
        const blocked = verificationPauseForPlan(this.store, value, runtime);
        if (blocked) fail(blocked);
      }
      this.repository.saveRuntime(planId,{...runtime,enabled:true,generation:runtime.generation+1,
        operationId:runtime.goal && action==="pause"?runtime.operationId:null,lastCompletedKey:null,lastNoProgress:null,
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
