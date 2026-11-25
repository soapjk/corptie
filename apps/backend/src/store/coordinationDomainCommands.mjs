import { createCoordinationDeliveryDomain } from "./coordinationDeliveryDomain.mjs";
import {ChildTaskDeliveryDatabaseService} from "./childTaskDeliveryDatabaseService.mjs";
import {ChildTaskReclamationDatabaseService} from "./childTaskReclamationDatabaseService.mjs";
import {executeChecklistTool} from "./coordinationChecklistTool.mjs";
import {performCoordinationTaskAction,requireCoordinationParticipant} from "./coordinationTaskAction.mjs";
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
import { createWorkTaskDatabaseDomain } from "./workTaskDomainCommands.mjs";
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
  const channels = new SessionChannelService({ store, collaborationCore: core });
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
    emitEvent("ExecutionChecklistChanged", { taskId: value.taskId, revision: value.revision,
      checklist: checklists.display(value, false) }, { sessionId });
    continuations.changed(value);
  } });
  const budget = new VerificationBudgetDatabaseService({ store, scope: context => checklists.scope(context), emitEvent,
    interrupt: (sessionId, evidence) => effect("verification.interrupt", { sessionId, ...evidence }, { sessionId, ...evidence }),
    changed: value => {
      const notice = budget.notice(value);
      const recipients = new Set([value.sessionId, ...(value.instructionId ? store.selectAll(
        "SELECT DISTINCT executor_session_id FROM verification_budget_charges WHERE instruction_id=?", [value.instructionId])
        .map(row => row.executor_session_id) : [])].filter(Boolean));
      for (const id of recipients) emitEvent("VerificationBudgetChanged", { ...value, notice }, {
        sessionId: store.getLogicalSession(id)?.legacySessionId ?? id,
        ...(notice ? { eventId: `${notice.id}:state:${id}` } : {}) });
    },
    resumeQueued: operation => effect("queue.wake", { sessionId: operation.sessionId, operationId: operation.taskId }),
    resume: ({ operationId, session, sourceOperationId, instructionId }) => {
      const result = mailbox.enqueueExternalOperation({ taskId: operationId, sessionId: session.id,
        agentId: session.agentId, kind: "user", priority: 10, localVisibility: "status_only",
        text: "用户已增加验证预算并要求继续原指令。读取现有结果，从尚未完成的步骤继续；不要重跑已经完成的验证或Git操作。",
        source: { type: "mailbox_event", verificationContinuation: { instructionId, sourceOperationId } } },
      { sourceType: "system", authorization: { sourceId: operationId, purpose: "verification_continuation",
        ownerLogicalSessionId: store.getLogicalSessionByLegacySessionId(session.id)?.logicalSessionId } });
      continuations.bindInstructionResume(instructionId, result.task);
      return result;
    } });
  const shadow = new CoordinationShadowDatabaseService({ store, emitEvent });
  const work = options.workDomain ?? createWorkTaskDatabaseDomain(store);
  work.workService.emit=(type,entity,action)=>{emitEvent(type,{entity,action});return entity;};
  const collaboration = new SessionCollaborationService({ store, databaseOnly: true,
    workService: work.workService, collaborationCore: core, channels, defaultProviderId:options.defaultProviderId, artifactService: options.artifactDomain?.service ?? options.artifactDomain ?? null });
  const dispatch = new TaskCoordinationDatabaseService({ store, collaboration, mailbox, shadow, emitEvent,
    changed: taskId => { if (taskId) emitEvent("TaskChanged", { taskId, action: "coordination-state",
      entity: { ...store.getTask(taskId), coordinationDispatches: store.listTaskCoordinationDispatches(taskId) } }); } });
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
  turns.requests=requests;dispatch.requests=requests;dispatch.unresolvedReviewError=mainId=>turns.recoverableShadowReviews(mainId).next().value?.code;
  const progress = dispatch.progress;
  Object.assign(shadow, { decisions, continuations, checklists, progress });
  shadow.recovered=mainId=>{
    dispatch.scheduleReports();shadow.scheduleRequests(mainId);
    effect('decision.recover',{mainId,after:''});
    for(const plan of checklists.repository.activeForSession(mainId))continuations.changed(plan);
    turns.recoverPendingShadowReviews(mainId);
  };
  Object.assign(progress, { checklists, decisions });
  Object.assign(collaboration, { taskCoordinationService: dispatch });
  Object.assign(dispatch, { verificationBudget: budget });
  dispatch.childDelivery = childDelivery;
  childReclamation.onPurged = taskId => progress.scheduleTask(taskId);
  mailbox.onDispatchFailure = operation => {
    const id = operation.source?.coordinationDispatchId;
    if (!id || operation.status !== "failed" || operation.targetTurnId) return;
    const row = dispatch.get(id);
    if (!row || row.mailbox_message_id !== operation.source.mailboxMessageId) return;
    dispatch.update(id,{status:"failed",error_code:operation.source.dispatchBlock?.code ?? "DISPATCH_FAILED",
      error_message:operation.lastError ?? "消息投递失败，任务未启动。"});
  };
  mailbox.verificationBudget = budget;
  checklists.instructionRoot = id => budget.operationRoot(store.selectOne("SELECT * FROM agent_operations WHERE task_id=?", [id]));

  // Scheduling inside a database command is a durable intent, not a timer or
  // Promise that can escape its transaction and mutate this connection later.
  progress.schedule = batchId => effect("progress.refresh", { batchId });
  continuations.schedule = planId => effect("checklist.reconcile", { planId });
  dispatch.scheduleReports = () => effect("coordination.reports", {});
  dispatch.runDispatch = dispatchId => effect("coordination.dispatch", { dispatchId }, {
    dispatchId, generation: JSON.parse(dispatch.get(dispatchId)?.request_json??"{}").executionGeneration??0 });
  shadow.scheduleRecovery = (mainId, settings = {}) => effect("shadow.recover", { mainId, ...settings });
  shadow.scheduleRequests = (mainId, cursor = null) => effect("shadow.requests", { mainId, cursor });
  shadow.deliverChild = taskId => effect("shadow.deliver_child", { taskId }, {taskId,reportId:store.selectOne("SELECT report_id FROM coordination_shadow_reclamation WHERE task_id=?",[taskId])?.report_id??null});
  budget.cancelProcess = instructionId => effect("verification.cancel_process", { instructionId });
  budget.recover = ({after=""}={}) => {
    const rows=store.selectAll(`SELECT b.instruction_id FROM verification_budgets b WHERE b.instruction_id>?
      AND (b.resume_requested=1 OR EXISTS(SELECT 1 FROM verification_budget_charges c WHERE c.instruction_id=b.instruction_id AND c.status IN ('running','reserved')))
      ORDER BY b.instruction_id LIMIT 100`,[after]);
    for(const row of rows){
      if(store.selectOne("SELECT 1 FROM verification_budget_charges WHERE instruction_id=? AND status IN ('running','reserved') LIMIT 1",[row.instruction_id])){
        store.db.run("UPDATE verification_budgets SET stopped=1,pause_reason='recovery_unknown',revision=revision+1 WHERE instruction_id=?",[row.instruction_id]);
        store.db.run("UPDATE verification_budget_charges SET status='unknown' WHERE instruction_id=? AND status IN ('running','reserved')",[row.instruction_id]);
      }
      if(store.selectOne('SELECT resume_requested FROM verification_budgets WHERE instruction_id=?',[row.instruction_id])?.resume_requested)budget.resumeBudget(row.instruction_id);
    }
    store.scheduleSave();return {processed:rows.length,nextCursor:rows.length===100?rows.at(-1).instruction_id:null};
  };
  mailbox.reportDispatchBlock = operation => {
    if (operation?.source?.dispatchBlock?.code === "VERIFICATION_BUDGET_EXHAUSTED") {
      budget.notifyOperationPaused(operation);
    }
  };
  channels.resolveDelegatedRecipient = envelope => shadow.channelRecipient(envelope);
  mailbox.resolveAutomationRecipient = operation => {
    const task = store.getScheduledSessionTask(operation.source?.scheduledTaskId);
    const owner = shadow.automationOwner(task);
    if (!owner) return null;
    const target = shadow.resolveRecipient(owner);
    if (target.status !== "ready") { shadow.requestRecovery(owner); fail("SHADOW_SESSION_PREPARING"); }
    return target.sessionId;
  };
  mailbox.reconcileCoordination = operation => {
    if (!["shadow_request", "shadow_requirement", "shadow_report", "parent_report", "shadow_decision", "shadow_delivery_blocked"].includes(operation.source?.coordinationPurpose)) return;
    const session = store.getSession(operation.sessionId), task = session?.taskId && store.getTask(session.taskId);
    const main = task?.current_session_id && store.getLogicalSessionByLegacySessionId(task.current_session_id);
    if (main) shadow.reconcileMailbox(mailbox, main.logicalSessionId);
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
        if (["reconcileMailbox", "recover"].includes(operation.serviceMethod)) args = [mailbox, ...args];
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
      if (operation.service === "channels" && operation.serviceMethod === "resolveDeliveryRoute"
        && error.code === "SHADOW_SESSION_PREPARING") return refused(error);
      throw error;
    }
    if (operation.service === "channels" && operation.serviceMethod === "taskLineage" && result) {
      return { ...result, ancestors: [...result.ancestors] };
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
    const rows=store.selectAll("SELECT id,current_session_id FROM tasks WHERE id>? AND coordination_enabled=1 AND archived=0 AND current_session_id IS NOT NULL AND EXISTS (SELECT 1 FROM agent_operations op WHERE op.session_id=tasks.current_session_id AND op.kind='user' AND op.status='queued') ORDER BY id LIMIT ?",[afterId,count]);
    return {logicalSessionIds:rows.map(row=>store.getLogicalSessionByLegacySessionId(row.current_session_id)?.logicalSessionId).filter(Boolean),nextCursor:rows.length===count?rows.at(-1).id:null};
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
  handlers.failCoordinationDeliveryRoute=({deliveryId,error,eventType,maxAttempts=3,retryBaseMs=2000,now=new Date().toISOString()})=>{
    const delivery=core.getDelivery(deliveryId);if(!delivery)return null;
    if(!['pending','failed','queued'].includes(delivery.status)||delivery.lastError==='COLLABORATION_DELIVERY_OUTCOME_UNKNOWN')return delivery;
    const attempts=delivery.attemptCount+1,exhausted=attempts>=maxAttempts;
    const failed=core.updateDelivery(deliveryId,{status:'failed',incrementAttempt:true,lastError:error.message,
      nextAttemptAt:exhausted?null:new Date(Date.parse(now)+Math.min(60000,retryBaseMs*2**Math.max(0,attempts-1))).toISOString()});
    core.recordDeliveryEvent(deliveryId,eventType,{error:error.message,code:error.code,attemptCount:attempts});
    emitEvent(exhausted?'CollaborationDeliveryExhausted':'CollaborationDeliveryRouteFailed',{delivery:failed,deliveryId,code:error.code,error:error.message});return failed;
  };
  handlers.readChildDeliveryTaskStatus=taskId=>{
    const task=store.getTask(taskId);if(!task)fail('TASK_NOT_FOUND',404);
    const latest=store.selectOne('SELECT operation_id FROM child_task_delivery_operations WHERE child_task_id=? ORDER BY rowid DESC LIMIT 1',[taskId]);
    return {taskId:task.id,title:task.title,parentTaskId:task.parent_task_id??null,
      canPreviewArtifacts:Boolean(task.parent_task_id&&!task.deletion_status),operation:latest?childDelivery.read(latest.operation_id):null};
  };
  handlers.childDeliveryNotifyShadowBlocked=(id,revision)=>{const operation=childDelivery.getOperation(id);if(operation?.state==='blocked'&&operation.revision===revision)return childDelivery.onShadowBlocked(operation);return null;};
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
  handlers.performCoordinationTaskAction=(...args)=>performCoordinationTaskAction(core,...args);
  handlers.readCoordinationParticipantTask=(...args)=>requireCoordinationParticipant(core,...args);
  handlers.readCollaborationOverview=includeChannels=>({agents:core.listAgents(),services:core.listServices(),channels:includeChannels?store.selectAll('SELECT channel_id FROM session_collaboration_channels ORDER BY updated_at DESC LIMIT 500').map(row=>channels.getChannel(row.channel_id)):[]});
  handlers.readCoordinationRecipientAlias=name=>store.findLogicalSessionsByName(name);
  handlers.readCoordinationSessionByName=name=>store.getLogicalSessionByName(name);
  handlers.readCoordinationRequestReference = id => bindings.resolve(id);
  handlers.readCollaborationSessionEligibility = sessionId => collaborationSessionEligibility(store,sessionId);
  handlers.recordManualChildStop = ({sessionId,turnId,source}) => recordManualChildStop(store,sessionId,turnId,source)??false;
  handlers.readCoordinationShadowRequest = id => store.selectOne("SELECT * FROM coordination_shadow_requests WHERE request_id=?", [id]);
  handlers.scheduleCoordinationShadowRequests = (mainId, cursor) => shadow.scheduleRequests(mainId, cursor);
  handlers.admitCoordinationShadowDelivery = input => {
    shadow.recordDelivery(input);
    return shadow.deliverChild(input.taskId);
  };
  handlers.readCoordinationDeliveryShadowOwner = operationId => {
    const operation = new ChildTaskDeliveryRepository(store).getOperation(operationId);
    if (!operation || operation.actor?.type !== "shadow_session") return null;
    const delegation = shadow.assertDelegate(operation.actor.id, "deliver_children");
    return { mainId: delegation.main_session_id };
  };
  handlers.synchronizeMailboxQueuePage = ({ after = 0, limit = 100 } = {}) => {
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
      if (sessionId !== operation.sessionId) store.updateAgentTask(operation.taskId, { sessionId });
      queued.push({ sessionId, operationId: operation.taskId });
      effect("queue.wake", { sessionId, operationId: operation.taskId });
    }
    return { queued, nextCursor: page.nextCursor };
  };
  handlers.admitVerificationExecution = ({ context, expected, executionId }) => {
    const scope = budget.current(context);
    if (scope.operationId !== expected?.operationId || scope.executorSessionId !== expected.executorSessionId
      || scope.instructionId !== expected.instructionId) fail("VERIFICATION_EXECUTION_CHANGED");
    return budget.reserve(scope, executionId);
  };
  handlers.readVerificationInterruptAuthority = input => {
    const operation = store.getAgentTask(input.operationId), current = budget.read(input.instructionId);
    if (!operation || operation.status !== "running" || operation.sessionId !== input.sessionId
      || !current?.paused || current.pauseGeneration !== input.pauseGeneration) return null;
    const route = store.getLogicalSessionByLegacySessionId(operation.sessionId);
    if (route?.activeBinding?.state !== "active") return null;
    return { sessionId: operation.sessionId, operationId: operation.taskId, targetTurnId: operation.targetTurnId,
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
  if (authorization.purpose === "verification_continuation") {
    const operation = store.getAgentTask(row.operation_id), id = operation?.source?.verificationContinuation?.instructionId;
    const current = id && budget.read(id);
    const session = operation && store.getSession(operation.sessionId), task = session?.taskId && store.getTask(session.taskId);
    if (!current || !task || !budget.taskCanManage(task.id, current) || !current.resumeOperationIds.includes(operation.taskId)) fail("VERIFICATION_RESUME_RETIRED");
    const link = operation.source?.checklistContinuation;
    if (link) continuations.validate(row, { ...authorization, planId: link.planId, generation: link.generation });
    return;
  }
  if (authorization.purpose === "shadow_decision") return shadow.validateDecision(row, authorization);
  if (authorization.purpose === "checklist_continuation") return continuations.validate(row, authorization);
  if (authorization.purpose === "checklist_decision_answer") return decisions.validate(row, authorization);
  if (authorization.purpose === "shadow_request") return shadow.validateRequest(row, authorization);
  if (authorization.purpose === "shadow_delivery_blocked") return shadow.validateDeliveryEvent(row, authorization);
  if (authorization.checklistTaskId) fail("CHECKLIST_CONTINUATION_RETIRED");
  if (authorization.coordinationDispatchId || authorization.observedOperationId) return dispatch.validateMailbox(row, authorization);
  if (row.source_type === "automation") {
    const task = store.getScheduledSessionTask(row.source_id);
    const operation = row.operation_id ? store.getAgentTask(row.operation_id) : null;
    const run = operation?.source?.scheduledRunId ? store.getScheduledSessionRun(operation.source.scheduledRunId) : null;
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
    if (task.creatorType === "user" && (task.creatorId === "user:local-macos" || task.creatorId?.startsWith("user:paired-device:"))) return;
    const actor = task.creatorType === "agent" && store.getAgent(task.creatorId);
    if (!actor || core.getAgentForSession(session.id)?.agentId !== actor.agentId) fail("AUTHORIZATION_REVOKED", 403);
    return;
  }
  if (authorization.ownerLogicalSessionId !== row.recipient_session_id || authorization.sourceId !== row.source_id) fail("MAILBOX_EVENT_SCOPE_REQUIRED");
}
