import { revisionTarget, requestChildRevision } from "./childRevision.mjs";
import { ordinaryWorker, workerIncludingDeleted } from "./coordinationWorkerSession.mjs";
import { scheduledRunRejection } from "./scheduledSessionEventDomain.mjs";
import { recoverRejectedInstruction } from "./coordinationReassignment.mjs";
import { isUnstartedChild, unstartedChildFailure } from "./unstartedChildCreation.mjs";
import { isSelfDelivery } from "../domain/childDeliveryActor.mjs";
import { withdrawReclamation } from "./childRework.mjs";
import { unboundStartupId } from "./unboundStartupCleanup.mjs";
import { createSessionToolBindingProjection } from "../application/sessionToolBindingProjection.mjs";
import { createCoordinationDeliveryDomain } from "./coordinationDeliveryDomain.mjs";
import {ChildTaskDeliveryDatabaseService} from "./childTaskDeliveryDatabaseService.mjs";
import {ChildTaskReclamationDatabaseService} from "./childTaskReclamationDatabaseService.mjs";
import {executeChecklistTool} from "./coordinationChecklistTool.mjs";
import { CoordinationReadDatabaseService } from "./coordinationReadDatabaseService.mjs";
import { SessionBindingRepository } from "../agent-provider/sessionBindingRepository.mjs";
import { CoordinationTurnDatabaseService } from "./coordinationTurnDatabaseService.mjs";
import { CoordinationRequestDatabaseService } from "./coordinationRequestDatabaseService.mjs";
import { isMainThread } from "node:worker_threads";
import { randomUUID } from "node:crypto";
import { CollaborationCore } from "../collaboration/collaborationCore.mjs";
import { SessionChannelService } from "../collaboration/sessionChannelService.mjs";
import { SessionChannelMailboxService } from "../collaboration/sessionChannelMailboxService.mjs";
import { SessionMailboxService } from "../application/sessionMailboxService.mjs";
import { ExecutionChecklistService } from "../application/executionChecklistService.mjs";
import { ExecutionChecklistContinuationDatabaseService as ExecutionChecklistContinuationService } from "./executionChecklistContinuationDatabaseService.mjs";
import { recordManualChildStop } from "../application/manualChildStop.mjs";
import { VerificationBudgetDatabaseService } from "./verificationBudgetDatabaseService.mjs";
import { CoordinationShadowDatabaseService } from "./coordinationShadowDatabaseService.mjs";
import { createCoordinationShadowLifecycle } from "./coordinationShadowLifecycle.mjs";
import { ChildTaskDeliveryRepository } from "./repositories/childTaskDeliveryRepository.mjs";
import { CoordinationDecisionDatabaseService as CoordinationDecisionService } from "./coordinationDecisionDatabaseService.mjs";
import { TaskCoordinationDatabaseService } from "./taskCoordinationDatabaseService.mjs";
import { createCoordinationDispatchExecution } from "./coordinationDispatchExecution.mjs";
import { SessionCollaborationDatabaseService as SessionCollaborationService, collaborationSessionEligibility } from "./sessionCollaborationDatabaseService.mjs";
import { createProjectTaskDatabaseDomain } from "./projectTaskDomainCommands.mjs";
import { createProductEventDomain } from "./productEventDomain.mjs";
import { readMailboxDispatchPage } from "./dispatchReadQueries.mjs";
import { coordinationDomainOperations } from "./coordinationDomainContract.mjs";
import { coordinationEffectHandlers, enqueueCoordinationEffect } from "./coordinationEffects.mjs";

const fail = (code, statusCode = 409) => { throw Object.assign(new Error(code), { code, statusCode }); };

export function createCoordinationDatabaseDomain(database, options = {}) {
  if (isMainThread) throw new Error("Coordination database services require the central database Worker.");
  // Legacy afterCommit callbacks in this service graph now only create durable
  // DB events/effects. Execute those writes inside the owning transaction;
  // external notifications are sent by the central port after the commit.
  const store = new Proxy(database, {
    get(target, name) {
      if (name === "afterCommit") return callback => callback();
      const value = Reflect.get(target, name, target);
      return typeof value === "function" ? value.bind(target) : value;
    }
  });
  const product = options.productEvents ?? createProductEventDomain(database);
  const emitEvent = (type, payload, context = {}) => product.recordProductEvent({ type, payload,
    options: context, eventId: context.eventId ?? randomUUID(), createdAt: new Date().toISOString() });
  const effect = (kind, input, identity = null) => enqueueCoordinationEffect(store, kind, input,
    identity ?? { request: randomUUID() });
  const core = new CollaborationCore(store, { initialize: false });
  const channels = new SessionChannelService({ store, collaborationCore: core, emitEvent });
  const channelMailbox = new SessionChannelMailboxService({ store, sessionChannelService: channels,
    enabled: options.channelBatchingEnabled !== false });
  const mailbox = new SessionMailboxService({ store, channelService: channels, channelMailbox,
    resolveActor: id => core.getAgentForSession(id)?.agentId,
    wake: (sessionId, operationId) => effect("queue.wake", { sessionId, operationId: operationId ?? null }),
    moveQueuedWork: (...args) => effect("queue.move", { args }),
    workEvent: (type, work) => effect("runtime.work_event", { type, work }),
    changed: sessionId => emitEvent("SessionMailboxChanged", { sessionId, ...mailbox.summary(sessionId) }, { sessionId }) });
  channelMailbox.sessionMailbox = mailbox;
  const checklists = new ExecutionChecklistService({ store, changed: value => {
    const sessionId = store.getLogicalSession(value.logicalSessionId)?.legacySessionId;
    emitEvent("ExecutionChecklistChanged", { workerSessionId: value.workerSessionId, revision: value.revision,
      checklist: checklists.display(value, false) }, { sessionId });
    continuations.changed(value);
  } });
  const budget = new VerificationBudgetDatabaseService({ store, scope: context => checklists.authorizedSession(context), emitEvent,
    interrupt: (sessionId, evidence) => effect("verification.interrupt", { sessionId, ...evidence }, { sessionId, ...evidence }),
    changed: value => {
      if (value.instructionId) {
        for (const row of store.selectAll("SELECT DISTINCT executor_worker_session_id FROM verification_budget_charges WHERE instruction_id=? AND executor_worker_session_id IS NOT NULL",[value.instructionId]))
          dispatch.progress.scheduleWorkerSession(row.executor_worker_session_id);
      }
      if (value.sessionId && !value.paused) {
        const sessionId = store.getLogicalSession(value.sessionId)?.legacySessionId;
        if (sessionId) requests.wakeQueued(sessionId);
      }
      const notice = budget.notice(value);
      const recipients = new Set([value.sessionId, ...(value.instructionId ? store.selectAll(
        "SELECT DISTINCT executor_session_id FROM verification_budget_charges WHERE instruction_id=?", [value.instructionId])
        .map(row => row.executor_session_id) : [])].filter(Boolean));
      for (const id of recipients) emitEvent("VerificationBudgetChanged", { ...value, notice }, {
        sessionId: store.getLogicalSession(id)?.legacySessionId ?? id,
        ...(notice ? { eventId: `${notice.id}:state:${id}` } : {}) });
    },
    resumeQueued: operation => effect("queue.wake", { sessionId: operation.sessionId, operationId: operation.operationId }),
    resume: ({ operationId, session, sourceOperationId, instructionId }) => {
      const result = mailbox.enqueueExternalOperation({ operationId, sessionId: session.id,
        agentId: session.agentId, kind: "user", priority: 10, localVisibility: "status_only",
        text: "用户已增加验证预算并要求继续原指令。读取现有结果，从尚未完成的步骤继续；不要重跑已经完成的验证或Git操作。",
        source: { type: "mailbox_event", verificationContinuation: { instructionId, sourceOperationId } } },
      { sourceType: "system", authorization: { sourceId: operationId, purpose: "verification_continuation",
        ownerLogicalSessionId: store.getLogicalSessionByLegacySessionId(session.id)?.logicalSessionId } });
      store.afterCommit(() => continuations.bindInstructionResume(instructionId, result.task));
      return result;
    } });
  const shadow = new CoordinationShadowDatabaseService({ store, emitEvent });
  const project = options.projectDomain ?? createProjectTaskDatabaseDomain(store);
  project.projectService.emit=(type,entity,action)=>{emitEvent(type,{entity,action});return entity;};
  const collaboration = new SessionCollaborationService({ store, databaseOnly: true,
    projectService: project.projectService, collaborationCore: core, channels, defaultProviderId:options.defaultProviderId, artifactService: options.artifactDomain?.service ?? options.artifactDomain ?? null });
  const dispatch = new TaskCoordinationDatabaseService({ store, collaboration, mailbox, shadow, emitEvent,
    changed: workerSessionId => { if (workerSessionId) emitEvent("WorkerSessionChanged", { workerSessionId, action: "coordination-state",
      entity: { ...store.getWorkerSession(workerSessionId), coordinationDispatches: store.listWorkerSessionCoordinationDispatches(workerSessionId) } }); } });
  const continuations = new ExecutionChecklistContinuationService({ store, checklists, mailbox,
    coordinator: dispatch, budget, emitEvent });
  const decisions = new CoordinationDecisionService({ store, shadow, mailbox, continuations, emitEvent });
  decisions.scheduleRecovery=(mainId,after)=>effect("decision.recover",{mainId,after});
  continuations.scheduleRecovery=after=>effect("checklist.recover",{after});
  const reads=new CoordinationReadDatabaseService({store,mailbox,checklists,verificationBudget:budget});
  const childDelivery=new ChildTaskDeliveryDatabaseService({store,onEvent:emitEvent,effect});
  const childReclamation=new ChildTaskReclamationDatabaseService({store,effect});
  const bindings=new SessionBindingRepository({store});
  const resolveReference=id=>{const value=bindings.resolve(id);if(!value)fail('SESSION_NOT_FOUND',404);return value;};
  const turns=new CoordinationTurnDatabaseService({store,dispatch,checklists,continuations,emitEvent,resolveReference,effect,settleTerminal:options.settleTerminal});
  const requests=new CoordinationRequestDatabaseService({store,turns,resolveReference,emitEvent,enqueueEffect:effect});
  turns.readOnly=reads;
  continuations.retryReview = plan => turns.recoverPendingShadowReviews(plan.logicalSessionId,null,plan.planId);
  turns.requests=requests;dispatch.requests=requests;dispatch.unresolvedReviewError=mainId=>turns.recoverableShadowReviews(mainId).next().value?.code;
  const progress = dispatch.progress;
  Object.assign(shadow, { decisions, continuations, checklists, progress });
  shadow.recovered=(mainId,previousShadowId)=>{
    shadow.reconcileMailbox(mailbox, mainId, false, previousShadowId);
    // A stopped child may have no dispatch (e.g. a resumed instruction).
    // Reuse the same operation and its original idempotent notice.
    const parentId=shadow.forMain(mainId)?.parent_worker_session_id;
    if(parentId)for(const row of store.selectAll(`SELECT a.operation_id FROM logical_sessions t JOIN agent_operations a
      ON a.rowid=(SELECT rowid FROM agent_operations WHERE session_id=t.legacy_session_id ORDER BY created_at DESC,rowid DESC LIMIT 1)
      WHERE t.parent_logical_session_id=? AND ${ordinaryWorker()} AND t.deleted_at IS NULL AND t.archived=0 AND t.deletion_status IS NULL
        AND a.status IN ('completed','cancelled','failed')
        AND NOT EXISTS(SELECT 1 FROM session_coordination_dispatches d WHERE d.operation_id=a.operation_id)
        AND NOT EXISTS(SELECT 1 FROM session_mailbox_messages m WHERE m.source_type='background' AND m.source_id=a.operation_id
          AND json_extract(m.authorization_json,'$.observedOperationId')=a.operation_id)`,[parentId])){
      dispatch.observeChildOperation(store.getAgentTask(row.operation_id));
    }
    dispatch.scheduleReports();shadow.scheduleRequests(mainId);
    effect('decision.recover',{mainId,after:''});
    for(const plan of checklists.repository.activeForSession(mainId))continuations.changed(plan);
    turns.recoverPendingShadowReviews(mainId);
  };
  Object.assign(progress, { checklists, decisions });
  Object.assign(collaboration, { taskCoordinationService: dispatch });
  dispatch.verificationBudget = budget;
  dispatch.childDelivery = childDelivery;
  childDelivery.onCommitReleased = (repositoryId,worktreeId) => {
    for (const row of store.selectAll(`SELECT * FROM session_coordination_dispatches WHERE status='waiting_workspace'
        AND error_code IN ('REPOSITORY_BUSY','REPOSITORY_COMMIT_IN_PROGRESS')`))
      dispatch.resumeWorkspace(row,{repositoryId,worktreeId});
  };
  childDelivery.onDelivered = (operation,reclaimPending) => {
    if (isSelfDelivery(operation)) dispatch.finishSelfDelivery(operation,reclaimPending);
    dispatch.resumeAfterDelivery(operation.parentWorkerSessionId, operation.workerSessionId);
    // Reclamation records its receipt before purge. A retained child has no
    // purge callback, so queue the dependent work with its completion commit.
    if (operation.progress.purpose === "deliver_only") continuations.scheduleDeliveredChild(operation);
  };
  childReclamation.onPurged = workerSessionId => {
    progress.scheduleWorkerSession(workerSessionId);
    const receipt=store.selectOne("SELECT parent_worker_session_id,operation_id,completed_at FROM child_reclamation_receipts WHERE worker_session_id=?",[workerSessionId]);
    if (receipt?.operation_id) store.db.run(`UPDATE session_cleanup_items SET completed_at=?
      WHERE operation_id=? AND completed_at IS NULL`,[receipt.completed_at ?? new Date().toISOString(),receipt.operation_id]);
    if (receipt?.completed_at) dispatch.resumeAfterDelivery(receipt.parent_worker_session_id,workerSessionId);
  };
  mailbox.onDispatchFailure = operation => {
    const id = operation.source?.coordinationDispatchId;
    if (!id || operation.status !== "failed" || operation.targetTurnId) return;
    const row = dispatch.get(id);
    if (!row || row.mailbox_message_id !== operation.source.mailboxMessageId) return;
    if (recoverRejectedInstruction(dispatch,row,operation)) return;
    dispatch.update(id,{status:"failed",error_code:operation.source.dispatchBlock?.code ?? "DISPATCH_FAILED",
      error_message:operation.lastError ?? "消息投递失败，任务未启动。"});
  };
  checklists.instructionRoot = (id, seen = new Set()) => {
    if (seen.has(id)) return null;
    seen.add(id);
    const operation = store.getAgentTask(id);
    if (!operation) return null;
    const source = operation.source;
    const originalId = source?.checklistContinuation?.sourceOperationId ?? source?.verificationContinuation?.sourceOperationId;
    if (originalId) {
      const root = checklists.instructionRoot(originalId, seen);
      if (root) return root;
    }
    const request = store.selectOne("SELECT relation,related_request_id FROM coordination_requests WHERE operation_id=?", [id]);
    if (request?.relation === "supplement" && request.related_request_id) {
      const related = store.selectOne("SELECT operation_id FROM coordination_requests WHERE request_id=?", [request.related_request_id]);
      const root = related?.operation_id && checklists.instructionRoot(related.operation_id, seen);
      if (root) return root;
    }
    const logical = store.getLogicalSessionByLegacySessionId(operation.sessionId);
    return logical ? { instructionId: source?.checklistContinuation?.instructionId ?? id, sessionId: logical.logicalSessionId } : null;
  };

  // Scheduling inside a database command is a durable intent, not a timer or
  // Promise that can escape its transaction and mutate this connection later.
  progress.schedule = batchId => enqueueCoordinationEffect(store, "progress.refresh", { batchId });
  continuations.schedule = planId => enqueueCoordinationEffect(store, "checklist.reconcile", { planId });
  dispatch.scheduleReports = () => effect("coordination.reports", {});
  dispatch.runDispatch = dispatchId => effect("coordination.dispatch", { dispatchId }, {
    dispatchId, generation: JSON.parse(dispatch.get(dispatchId)?.request_json??"{}").executionGeneration??0 });
  shadow.scheduleRecovery = (mainId, settings = {}) => effect("shadow.recover", { mainId, ...settings });
  shadow.scheduleRequests = (mainId, cursor = null) => effect("shadow.requests", { mainId, cursor });
  shadow.deliverChild = workerSessionId => effect("shadow.deliver_child", { workerSessionId }, {workerSessionId,reportId:store.selectOne("SELECT report_id FROM coordination_shadow_reclamation WHERE worker_session_id=?",[workerSessionId])?.report_id??null});
  budget.cancelProcess = instructionId => effect("verification.cancel_process", { instructionId });
  channels.resolveDelegatedRecipient = envelope => shadow.channelRecipient(envelope);
  mailbox.resolveAutomationRecipient = (operation, probe = false) => {
    const task = store.getScheduledSessionTask(operation.source?.automationId);
    // Use the already loaded summary only for a matching run. The dispatch
    // transaction validates the exact run even if a newer cycle has started.
    if (task?.lastRunId && task.lastRunId === operation.source.scheduledRunId
        && task.lastRunStatus === "failed" && task.lastErrorCode === "AUTOMATION_RUN_TIMEOUT")
      fail("AUTOMATION_RUN_TIMEOUT");
    const owner = shadow.automationOwner(task);
    if (!owner) return null;
    const target = shadow.resolveRecipient(owner);
    if (target.status !== "ready") {
      if (!probe) shadow.requestRecovery(owner);
      fail("SHADOW_SESSION_PREPARING");
    }
    return target.sessionId;
  };
  mailbox.reconcileCoordination = (operation, probe) => {
    if (!["shadow_request", "shadow_requirement", "shadow_report", "parent_report", "shadow_decision", "shadow_delivery_blocked"].includes(operation.source?.coordinationPurpose)) return;
    const session = store.getSession(operation.sessionId), task = session?.workerSessionId && store.getWorkerSession(session.workerSessionId);
    const main = task?.legacy_session_id && store.getLogicalSessionByLegacySessionId(task.legacy_session_id);
    if (main) return shadow.reconcileMailbox(mailbox, main.logicalSessionId, probe);
  };
  mailbox.validateExternal = (row, authorization) => validateExternal(store,
    { core, budget, continuations, decisions, shadow, dispatch }, row, authorization);

  const services = { core, channels, channelMailbox, mailbox, checklists,
    checklistRepository: checklists.repository, progress, budget, shadow, decisions, dispatch, collaboration, continuations, turns, requests, reads, childDelivery, childReclamation };
  const handlers = Object.fromEntries(Object.values(coordinationDomainOperations).map(operation => [operation.method, (...args) => {
    const service = services[operation.service];
    const method = service?.[operation.serviceMethod];
    if (typeof method !== "function" || method.constructor?.name === "AsyncFunction") fail("COORDINATION_COMMAND_NOT_SYNCHRONOUS", 500);
    budget.statusIndex = null;
    let result;
    try {
      if(operation.service==='requests'&&['admit','accepts'].includes(operation.serviceMethod)){
        const supplied=args[0],current=resolveReference(supplied.logicalSessionId??supplied.sessionId);
        if(supplied.bindingId!==current.bindingId||supplied.routingVersion!==current.routingVersion)fail('STALE_SESSION_ROUTE');
        args=[current,...args.slice(1)];
      }

      if (operation.service === "shadow") {
        if (["reconcileMailbox", "recover"].includes(operation.serviceMethod)) args = [mailbox, args[0]];
        else if (operation.serviceMethod === "admit") args = [...args, mailbox];
        else if (operation.serviceMethod === "answer") args = [...args, mailbox];
        else if (["deliverRequest", "restoreUnstartedDeliveryNotice"].includes(operation.serviceMethod)) args = [args[0], mailbox];
        else if (operation.serviceMethod === "deliveryBlocked") {
          const current = new ChildTaskDeliveryRepository(store).getOperation(args[0]);
          if (!current) fail("CHILD_DELIVERY_NOT_FOUND", 404);
          args = [current, mailbox];
        }
      }
      result = method.apply(service, args);
    }
    catch (error) {
      // Route preparation only persists a recovery intent before this refusal.
      if (error.code === "SHADOW_SESSION_PREPARING" &&
        (operation.service === "channels" && operation.serviceMethod === "resolveDeliveryRoute" ||
         ["shadow","decisions"].includes(operation.service) && ["answer","deliveryBlocked","channelRecipient"].includes(operation.serviceMethod))) return refused(error);
      throw error;
    }
    return result;
  }]));
  for (const [name, handler] of Object.entries(coordinationEffectHandlers)) {
    handlers[name] = (...args) => handler.call(coordinationEffectHandlers, store, ...args);
  }
  Object.assign(handlers, createCoordinationDeliveryDomain(store,{core,channels,channelMailbox,effect,emitEvent}));
  Object.assign(handlers, createCoordinationShadowLifecycle(store, shadow));
  Object.assign(handlers, createCoordinationDispatchExecution(store, dispatch));
  handlers.recoverCoordinationTurns=()=>{const queued=[];const count=turns.recover((sessionId,operationId)=>queued.push({sessionId,operationId}));return {queued,count};};
  handlers.recoverCoordinationShadowReviews=mainId=>{const queued=[];const count=turns.recoverPendingShadowReviews(mainId,(sessionId,operationId)=>queued.push({sessionId,operationId}));return {queued,count};};
  handlers.readCoordinationStartupPage=({afterId="",limit=100}={})=>{
    const count=Math.max(1,Math.min(100,Number(limit)||100));
    const rows=store.selectAll(`SELECT t.logical_session_id AS id FROM logical_sessions t
      WHERE t.logical_session_id>? AND ${ordinaryWorker()} AND t.coordination_enabled=1 AND t.archived=0 AND t.deleted_at IS NULL
      AND EXISTS (SELECT 1 FROM agent_operations op WHERE op.session_id=t.legacy_session_id AND op.kind='user' AND op.status='queued')
      ORDER BY t.logical_session_id LIMIT ?`,[afterId,count]);
    return {logicalSessionIds:rows.map(row=>row.id),nextCursor:rows.length===count?rows.at(-1).id:null};
  };
  handlers.scheduleSessionMailboxWake=(sessionId,operationId=null)=>{
    const logical=mailbox.logical(sessionId);
    if(operationId){const operation=store.getAgentTask(operationId);if(!operation||operation.status!=='queued'||operation.sessionId!==logical.legacySessionId)return false;}
    effect('queue.wake',{sessionId:logical.legacySessionId,operationId});return true;
  };
  handlers.notifySessionMailbox=id=>{mailbox.notify(mailbox.logical(id));return true;};
  handlers.removeUnstartedCoordinationMessage=(sessionId,itemId)=>{
    const item=store.getSessionItem(sessionId,itemId);
    if(!item||item.turnId)return false;
    store.removeItem(sessionId,itemId);return true;
  };
  handlers.withdrawNativeChildReclamation=(operationId,version,actor)=>{
    if(actor?.type!=='user' || !(actor.id==='user:local-macos'||/^user:paired-device:[A-Za-z0-9_:-]{1,128}$/.test(actor.id)))fail('TASK_DELETE_FORBIDDEN',403);
    return store.runInTransaction(()=>{
      const retired = withdrawReclamation(childDelivery,operationId,version,{type:"user",id:actor.id});
      progress.scheduleWorkerSession(retired.workerSessionId);
      return childDelivery.present(retired);
    });
  };
  handlers.requestNativeChildReclamation=(workerSessionId,actor,preserve=null,expectedParentId=null)=>{
    if(actor?.type!=='user' || !(actor.id==='user:local-macos'||/^user:paired-device:[A-Za-z0-9_:-]{1,128}$/.test(actor.id)))fail('TASK_DELETE_FORBIDDEN',403);
    return store.runInTransaction(()=>{
      const child=workerIncludingDeleted(store,workerSessionId);
      const parent=child?.parent_logical_session_id && store.getWorkerSession(child.parent_logical_session_id);
      if(!parent || expectedParentId && parent.id!==expectedParentId)fail('CHILD_DELIVERY_SCOPE_INVALID');
      const receipt=childDelivery.admitReclamation({workerSessionId,parentId:parent.id,actor});
      if (receipt.skipped && !preserve) return {operationId:null,batchId:null,workerSessionId,skipped:true,
        errorCode:receipt.error_code,errorMessage:receipt.error_message};
      if (preserve) {
        const op=childDelivery.getOperation(receipt.operation_id);
        if (op?.operationId !== preserve.operationId || unboundStartupId(store,store.getWorkerSession(workerSessionId)) !== preserve.startupId)
          fail('STARTUP_CLEANUP_SCOPE_CHANGED');
        if (!op.progress.preserveStartup) {
          if (op.state !== 'blocked' || op.errorCode !== 'STARTUP_ALLOCATION_PATH_MISSING') fail('STARTUP_CLEANUP_SCOPE_CHANGED');
          childDelivery.retainUnboundStartup(op,preserve.startupId,actor.id);
          childDelivery.retry(op.operationId);
        }
      }
      // The parent timeline is an optional destination for progress, independent of user authorization.
      const route=parent.legacy_session_id && store.getLogicalSessionByLegacySessionId(parent.legacy_session_id);
      let batchId=null;
      if(route && !route.archived){
        const batch=progress.ensure({parent,logicalSessionId:route.logicalSessionId},`native-reclamation:${workerSessionId}`);
        store.db.run(`INSERT OR IGNORE INTO coordination_progress_assignments(batch_id,assignment_id,worker_session_id,created_at,state_json)
          VALUES(?,?,?,?,?)`,[batch.batch_id,workerSessionId,workerSessionId,batch.created_at,JSON.stringify({reclamationRequested:true})]);
        progress.schedule(batch.batch_id);
        batchId=batch.batch_id;
      }
      return {operationId:receipt.operation_id,batchId,workerSessionId};
    });
  };
  handlers.retryChildModelReview=(workerSessionId,dispatchId,actor)=>{
    if(actor?.type!=='user' || !(actor.id==='user:local-macos'||/^user:paired-device:[A-Za-z0-9_:-]{1,128}$/.test(actor.id)))fail('TASK_DELETE_FORBIDDEN',403);
    return store.runInTransaction(()=>{
      const row=dispatch.get(dispatchId),child=store.getWorkerSession(workerSessionId);
      if(!child || child.deletion_status || row?.target_worker_session_id!==workerSessionId || row.parent_worker_session_id!==child.parent_logical_session_id
        || !['CHILD_REVIEW_FAILED','CHILD_REVIEW_NEEDS_ACTION'].includes(row.error_code) || !shadow.allowsModelReview(workerSessionId)
        || store.selectOne('SELECT 1 FROM child_reclamation_receipts WHERE worker_session_id=?',[workerSessionId])
        || store.selectOne('SELECT 1 FROM session_coordination_dispatches WHERE target_worker_session_id=? AND rowid>(SELECT rowid FROM session_coordination_dispatches WHERE dispatch_id=?) LIMIT 1',[workerSessionId,dispatchId]))
        fail('CHILD_REVIEW_CHANGED');
      store.db.run("UPDATE session_coordination_dispatches SET report_generation=report_generation+1 WHERE dispatch_id=?",[dispatchId]);
      dispatch.update(dispatchId,{status:'completed',error_code:null,error_message:null,report_message_id:null,
        runtime_json:JSON.stringify({...JSON.parse(row.runtime_json),retryReview:true})});
      dispatch.scheduleReports();
      return {workerSessionId};
    });
  };
  handlers.reconcileChildReclamationHistory=(parentId,requests,actor)=>{
    if(actor?.type!=='user' || !(actor.id==='user:local-macos'||/^user:paired-device:[A-Za-z0-9_:-]{1,128}$/.test(actor.id)))fail('TASK_DELETE_FORBIDDEN',403);
    if(!Array.isArray(requests)||requests.length>50||!requests.length||requests.some(id=>typeof id!=="string"))fail("INVALID_INPUT",400);
    const results=[];
    for(const id of new Set(requests)){
      try {
        const row=dispatch.get(id);
        if(row?.parent_worker_session_id!==parentId || JSON.parse(row.request_json).action!=="request_reclamation"
          || row.status==="cancelled")fail("CHILD_REQUEST_SUPERSEDED");
        dispatch.sourceContext(row);
        store.runInTransaction(()=>dispatch.handoffReclamation(row));
        dispatch.progress.scheduleDispatch(id);
        results.push({id,handled:true});
      }catch(error){results.push({id,handled:false,reason:error.code??error.message});}
    }
    return {results};
  };
  // The parent owns both actions, including before a child session exists.
  // Never infer that an amendment is a status check from its text.
  handlers.resolvePendingChildRequest=(parentId,{action,dispatchId,updatedAt},actor)=>{
    if (actor?.type!=="user" || !(actor.id==="user:local-macos" || /^user:paired-device:[A-Za-z0-9_:-]{1,128}$/.test(actor.id)))
      fail("TASK_DELETE_FORBIDDEN",403);
    return store.runInTransaction(()=>{
      const row=dispatch.get(dispatchId);
      if (!row || row.parent_worker_session_id!==parentId) fail("TASK_PARENT_OUTSIDE_SCOPE",403);
      const {metadata,scope}=dispatch.sourceContext(row);
      if (scope.logicalSessionId!==row.source_session_id || row.updated_at!==updatedAt) fail("CHILD_REQUEST_CHANGED");
      const request=JSON.parse(row.request_json);
      if (action==="retry_creation" && request.action==="create" && row.status==="failed") {
        const child=store.selectOne(`SELECT t.logical_session_id AS id FROM logical_sessions t WHERE parent_logical_session_id=?
          AND created_by_session_id=? AND idempotency_key=? AND ${ordinaryWorker()}`,
          [parentId,row.source_session_id,"coordination:"+row.dispatch_id]);
        if (!child || !isUnstartedChild(store,child.id)) fail("CHILD_REQUEST_CHANGED");
        dispatch.retryDispatch(metadata,dispatchId);
      } else if (action==="cancel_amendment" && request.action==="send" && request.workerSessionId===row.target_worker_session_id
          && !request.reassignment && !row.operation_id && !row.mailbox_message_id && !row.report_message_id
          && row.status==="waiting_dispatch" && row.error_code==="CHILD_RECLAMATION_IN_PROGRESS"
          && !store.selectOne("SELECT 1 FROM session_mailbox_messages WHERE source_id=? LIMIT 1",[dispatchId])) {
        dispatch.update(dispatchId,{status:"cancelled",error_code:"CHILD_AMENDMENT_CANCELLED",error_message:"已取消未发送的追加指令。"});
      } else fail("CHILD_REQUEST_CHANGED");
      return {dispatchId,status:dispatch.get(dispatchId).status};
    });
  };
  handlers.previewChildReclamationHistory=(parentId,after="")=>{
    if(!store.getWorkerSession(parentId))fail("TASK_NOT_FOUND",404);
    const rows=store.selectAll(`SELECT t.logical_session_id workerSessionId,t.title,t.deletion_status,r.phase,r.completed_at completedAt,
      CASE WHEN t.deleted_at IS NULL AND t.legacy_session_id IS NOT NULL THEN t.logical_session_id END logicalSessionId,
      retry.dispatch_id createId,retry.updated_at createUpdatedAt,
      amendment.dispatch_id amendmentId,amendment.updated_at amendmentUpdatedAt,
      substr(json_extract(amendment.request_json,'$.text'),1,300) amendmentPreview,
      d.operation_id operationId,d.state,COALESCE(r.error_message,d.error_message) reason,json_extract(d.progress_json,'$.gitJobId') gitJobId,
      (SELECT x.mailbox_message_id FROM session_coordination_dispatches x WHERE x.target_worker_session_id=t.logical_session_id AND x.parent_worker_session_id=t.parent_logical_session_id ORDER BY x.rowid DESC LIMIT 1) mailboxId,
      (SELECT x.dispatch_id FROM session_coordination_dispatches x WHERE x.target_worker_session_id=t.logical_session_id
        AND x.parent_worker_session_id=t.parent_logical_session_id AND x.status<>'cancelled' AND json_extract(x.request_json,'$.action')='request_reclamation'
        ORDER BY x.rowid DESC LIMIT 1) requestId
      FROM logical_sessions t LEFT JOIN child_reclamation_receipts r ON r.worker_session_id=t.logical_session_id
      LEFT JOIN session_coordination_dispatches retry ON retry.dispatch_id=substr(t.idempotency_key,length('coordination:')+1)
        AND ${unstartedChildFailure}
      LEFT JOIN session_coordination_dispatches amendment ON amendment.rowid=(SELECT a.rowid FROM session_coordination_dispatches a
        WHERE a.parent_worker_session_id=t.parent_logical_session_id AND a.target_worker_session_id=t.logical_session_id AND a.status='waiting_dispatch'
        AND a.error_code='CHILD_RECLAMATION_IN_PROGRESS' AND a.operation_id IS NULL AND a.mailbox_message_id IS NULL
        AND a.report_message_id IS NULL AND json_extract(a.request_json,'$.action')='send'
        AND json_extract(a.request_json,'$.reassignment') IS NULL ORDER BY a.rowid DESC LIMIT 1)
      LEFT JOIN child_session_delivery_operations d ON d.rowid=(SELECT o.rowid FROM child_session_delivery_operations o
        WHERE o.child_worker_session_id=t.logical_session_id AND o.state<>'superseded' ORDER BY o.rowid DESC LIMIT 1)
      WHERE t.parent_logical_session_id=? AND ${ordinaryWorker()} AND t.logical_session_id>? ORDER BY t.logical_session_id LIMIT 51`,[parentId,after]);
    return {items:rows.slice(0,50).map(row=>({...row,title:row.title||row.workerSessionId,
      disposition:row.createId?'not_started':row.completedAt?'reclaimed':row.deletion_status==='deleted'?'purge_pending':
        row.state==='blocked'?'blocked':row.operationId?'existing_operation':row.requestId?'request_only':'no_reclamation_request'})),
      nextCursor:rows.length>50?rows[49].workerSessionId:null};
  };
  handlers.requestNativeChildRevision=(childId,input,actor)=>requestChildRevision(store,dispatch,shadow,childId,input,actor);
  handlers.readChildDeliveryWorkerSessionStatus=workerSessionId=>{
    const task=store.getWorkerSession(workerSessionId);if(!task)fail('TASK_NOT_FOUND',404);
    const latest=store.selectOne('SELECT operation_id FROM child_session_delivery_operations WHERE child_worker_session_id=? ORDER BY rowid DESC LIMIT 1',[workerSessionId]);
    const lastDispatch=store.selectOne("SELECT dispatch_id,error_code FROM session_coordination_dispatches WHERE target_worker_session_id=? ORDER BY rowid DESC LIMIT 1",[task.id]);
    const operation=latest?childDelivery.read(latest.operation_id):null;
    const offer=(!operation || operation.state==="withdrawn") && revisionTarget(store,dispatch,shadow,task.id)?.offer;
    return {workerSessionId:task.id,title:task.title,parentWorkerSessionId:task.parent_logical_session_id??null,
      ...(offer && {revisionOffer:offer}),retryReviewId:["CHILD_REVIEW_FAILED","CHILD_REVIEW_NEEDS_ACTION"].includes(lastDispatch?.error_code)?lastDispatch.dispatch_id:null,
      canPreviewArtifacts:Boolean(task.parent_logical_session_id&&!task.deletion_status),operation};
  };
  handlers.childDeliveryNotifyShadowBlocked=(id,updatedAt)=>{const operation=childDelivery.getOperation(id);if(operation?.state==='blocked'&&operation.updatedAt===updatedAt)return childDelivery.onShadowBlocked(operation);return null;};
  handlers.readExecutionChecklistTool=input=>{if(input.arguments?.action!=='get')fail('CHECKLIST_READ_ONLY');return executeChecklistTool(checklists,input);};
  handlers.mutateExecutionChecklistTool=input=>{if(input.arguments?.action==='get')fail('CHECKLIST_ACTION_REQUIRED');return executeChecklistTool(checklists,input);};
  handlers.readVerificationBudgetTool=(context,args)=>{budget.statusIndex=null;return {...budget.inspect(context,args),defaultLimit:budget.defaultLimit(),defaultEnabled:budget.defaultEnabled(),workflow:'整条指令及其子任务的开发代码与测试代码全部完成后，统一提交 run；不要逐模块运行验证。原生 Shell 未受强制限制。'};};
  const mailboxTool=input=>{
    const {metadata,binding}=input.context??{},logical=store.getLogicalSession(metadata?.logicalSessionId),session=logical&&store.getSession(logical.legacySessionId);
    if(!binding||!session||logical.archived||session.archived||session.deletedAt||logical.activeBinding?.state!=='active'||metadata.providerBindingId&&metadata.providerBindingId!==logical.activeBinding.bindingId)fail('MAILBOX_SESSION_SCOPE_CHANGED',403);
    if(input.tool==='corptie_mailbox_list')return mailbox.rows(logical.logicalSessionId,input.arguments);
    if(input.tool==='corptie_mailbox_get')return mailbox.get(logical.logicalSessionId,input.arguments.messageId);
    if(input.tool==='corptie_mailbox_adopt')return mailbox.adopt(logical.logicalSessionId,input.arguments.messageIds);
    fail('MAILBOX_TOOL_UNSUPPORTED');
  };
  handlers.readSessionMailboxTool=input=>{if(input.tool==='corptie_mailbox_adopt')fail('MAILBOX_READ_ONLY');return mailboxTool(input);};
  handlers.mutateSessionMailboxTool=input=>{if(input.tool!=='corptie_mailbox_adopt')fail('MAILBOX_ACTION_REQUIRED');return mailboxTool(input);};
  handlers.readCollaborationOverview=includeChannels=>({agents:core.listAgents(),services:core.listServices(),channels:includeChannels?store.selectAll('SELECT channel_id FROM session_collaboration_channels ORDER BY updated_at DESC LIMIT 500').map(row=>channels.getChannel(row.channel_id)):[]});
  handlers.readCoordinationRecipientAlias=name=>store.findLogicalSessionsByName(name);
  handlers.readCoordinationSessionByName=name=>store.getLogicalSessionByName(name);
  handlers.readCoordinationRequestReference = id => bindings.resolve(id);
  handlers.readCollaborationSessionEligibility = sessionId => collaborationSessionEligibility(store,sessionId);
  handlers.recordManualChildStop = ({sessionId,turnId,source,pauseChecklist}) => {
    const held = recordManualChildStop(store,sessionId,turnId,source) ?? false;
    if (!held && pauseChecklist && turnId) continuations.pauseTurn(sessionId,turnId);
    return held;
  };
  handlers.readCoordinationShadowRequest = id => store.selectOne("SELECT * FROM coordination_shadow_requests WHERE request_id=?", [id]);
  handlers.scheduleCoordinationShadowRequests = (mainId, cursor) => shadow.scheduleRequests(mainId, cursor);
  handlers.admitCoordinationShadowDelivery = input => {
    shadow.recordDelivery(input);
    return shadow.deliverChild(input.workerSessionId);
  };
  handlers.readCoordinationDeliveryShadowOwner = operationId => {
    const operation = new ChildTaskDeliveryRepository(store).getOperation(operationId);
    if (!operation || operation.actor?.type !== "shadow_session") return null;
    const delegation = shadow.assertDelegate(operation.actor.id, "deliver_children");
    return { mainId: delegation.main_session_id };
  };
  handlers.synchronizeMailboxQueuePage = ({ after = 0, pendingAfter = 0, limit = 100 } = {}) => {
    if (!after) {
      mailbox.pendingCursor = pendingAfter;
      mailbox.recoverPendingOperations();
      if (mailbox.pendingCursor) return {queued: [], nextCursor: 0, pendingAfter: mailbox.pendingCursor};
    }
    const page = readMailboxDispatchPage(store.db, { after, limit: Math.max(1, Math.min(100, Number(limit) || 100)) });
    const queued = [];
    for (const row of page.rows) {
      const operation = store.getAgentTask(row.operation_id);
      if (!operation || operation.status !== "queued") continue;
      const current = store.selectOne("SELECT disposition,recipient_session_id FROM session_mailbox_messages WHERE operation_id=?", [row.operation_id]);
      if (current?.disposition !== "pending" || current.recipient_session_id !== row.recipient_session_id) continue;
      let logical;
      try { logical = mailbox.logical(row.recipient_session_id); } catch { /* Preserve the recorded operation owner. */ }
      const sessionId = logical?.legacySessionId ?? operation.sessionId;
      if (sessionId !== operation.sessionId) store.updateAgentTask(operation.operationId, { sessionId });
      queued.push({ sessionId, operationId: operation.operationId });
      effect("queue.wake", { sessionId, operationId: operation.operationId });
    }
    return { queued, nextCursor: page.nextCursor };
  };
  handlers.admitVerificationExecution = ({ context, expected, executionId }) => {
    const scope = budget.current(context);
    if (scope.bindingId !== expected?.bindingId || scope.turnId !== expected.turnId || scope.executorWorkerSessionId !== expected.executorWorkerSessionId || scope.executorSessionId !== expected.executorSessionId
      || scope.instructionId !== expected.instructionId) fail("VERIFICATION_EXECUTION_CHANGED");
    return budget.reserve(scope, executionId);
  };
  handlers.readVerificationInterruptAuthority = input => {
    const operation = store.getAgentTask(input.operationId), current = budget.read(input.instructionId);
    if (!operation || operation.status !== "running" || operation.sessionId !== input.sessionId
      || !current?.paused || current.pauseGeneration !== input.pauseGeneration) return null;
    const route = store.getLogicalSessionByLegacySessionId(operation.sessionId);
    if (route?.activeBinding?.state !== "active") return null;
    return { sessionId: operation.sessionId, operationId: operation.operationId, targetTurnId: operation.targetTurnId,
      logicalSessionId: route.logicalSessionId, bindingId: route.activeBinding.bindingId,
      routingVersion: route.routingVersion, instructionId: current.instructionId };
  };
  return { handlers, services };
}

function refused(error) {
  return { coordinationOutcome: "refused", error: { code: error.code,
    message: error.message, statusCode: error.statusCode ?? 409 } };
}

function validateExternal(store, { core, budget, continuations, decisions, shadow, dispatch }, row, authorization) {
  if (authorization.purpose === "project_auto_advance") return continuations.validateProjectAdvance(row,authorization);
  if (authorization.purpose === "verification_continuation") {
    const operation = store.getAgentTask(row.operation_id), id = operation?.source?.verificationContinuation?.instructionId;
    const current = id && budget.read(id);
    const session = operation && store.getSession(operation.sessionId), task = session?.workerSessionId && store.getWorkerSession(session.workerSessionId);
    if (!current || !task || !budget.workerSessionCanManage(task.id, current) || !current.resumeOperationIds.includes(operation.operationId)) fail("VERIFICATION_RESUME_RETIRED");
    const link = operation.source?.checklistContinuation;
    if (link) continuations.validate(row, { ...authorization, planId: link.planId, generation: link.generation });
    return;
  }
  if (authorization.purpose === "shadow_decision") return shadow.validateDecision(row, authorization);
  if (authorization.purpose === "checklist_continuation") return continuations.validate(row, authorization);
  if (authorization.purpose === "checklist_decision_answer") return decisions.validate(row, authorization);
  if (authorization.purpose === "shadow_request") return shadow.validateRequest(row, authorization);
  if (authorization.purpose === "shadow_delivery_blocked") return shadow.validateDeliveryEvent(row, authorization);
  if (authorization.checklistWorkerSessionId) fail("CHECKLIST_CONTINUATION_RETIRED");
  if (authorization.coordinationDispatchId || authorization.observedOperationId) return dispatch.validateMailbox(row, authorization);
  if (row.source_type === "automation") {
    const task = store.getScheduledSessionTask(row.source_id);
    const operation = row.operation_id ? store.getAgentTask(row.operation_id) : null;
    const run = operation?.source?.scheduledRunId ? store.getScheduledSessionRun(operation.source.scheduledRunId) : null;
    const rejection = operation && scheduledRunRejection(run, operation.operationId, operation.source);
    if (rejection) fail(rejection.code);
    const ownerId = shadow.automationOwner(task), recipient = ownerId ? shadow.resolveRecipient(ownerId) : null;
    const expected = ownerId ? recipient?.status === "ready" ? recipient.sessionId : null : task?.logicalSessionId;
    if (!task || expected !== row.recipient_session_id || task.status === "cancelled" || !run
      || ["cancelled", "failed", "skipped", "missed"].includes(run.status)) fail("MAILBOX_AUTOMATION_AUTHORIZATION_REVOKED");
    // Device credentials are owned by the host authority, not SQLite. The host
    // must revalidate that authority at actual dispatch; no boolean grant is
    // accepted over this database port as a substitute for the live check.
    const route = store.getLogicalSession(task.logicalSessionId);
    const session = route?.legacySessionId && store.getSession(route.legacySessionId);
    if (!session) fail("SESSION_NOT_FOUND", 404);
    if (task.sourceType === "user" && (task.sourceId === "user:local-macos" || task.sourceId?.startsWith("user:paired-device:"))) return;
    const binding = createSessionToolBindingProjection({store}).resolveToolHostBinding(route.logicalSessionId, route.activeBinding?.bindingId);
    if (task.sourceType !== "session" || task.sourceId !== route.logicalSessionId || session.archived || route.archived
      || !binding?.isCurrent || binding.tombstoned || binding.state !== "active"
      || (session.sessionKind === "worker" && !binding.taskSessionAuthorization)) fail("AUTHORIZATION_REVOKED", 403);
    return;
  }
  if (authorization.ownerLogicalSessionId !== row.recipient_session_id || authorization.sourceId !== row.source_id) fail("MAILBOX_EVENT_SCOPE_REQUIRED");
}
