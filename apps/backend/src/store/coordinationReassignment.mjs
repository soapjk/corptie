import { requireAccess } from "../domain/sessionAuthorization.mjs";
import { manualChildHold } from "../application/manualChildStop.mjs";
import { childReclamationActive } from "./childReclamationActive.mjs";
import { readDispatchRequest } from "./storedDispatchRequest.mjs";
import { reversibleReclamation, reworkVersion, withdrawReclamation } from "./childRework.mjs";

export function dispatchPaused(dispatch, row) {
  if (manualChildHold(dispatch.store,row.parent_task_id) || manualChildHold(dispatch.store,row.target_task_id)) return true;
  const repository = dispatch.progress.checklists.repository;
  const id = repository.planForBatch(row.progress_batch_id);
  if (!id) return false;
  const runtime = repository.runtime(id);
  return runtime?.pauseReason === "user" || ["paused_user","cancelled"].includes(runtime?.state);
}

export function effectiveRequest(request) {
  const route = request.reassignment;
  if (!route) return request;
  return {...request, ...route.policy, creation:route.creation};
}

function matchingChild(dispatch, row, creation, providerId, policy) {
  if (creation.artifactReference || creation.fileReference) return null;
  // Only reuse an idle, authorized sibling with the very same work definition.
  // Sharing a Role alone does not make an unrelated child's context suitable.
  const {store} = dispatch;
  const candidates = store.selectAll(`SELECT t.* FROM task_presentation t JOIN sessions s ON s.id=t.current_session_id
    WHERE t.parent_task_id=? AND t.title=? AND t.main_agent_id=? AND t.id<>?
      AND t.archived=0 AND t.creation_state='ready' AND t.deletion_status IS NULL AND t.lifecycle_state<>'done'
      AND s.archived=0 AND s.deleted_at IS NULL AND s.status='idle'
      AND NOT EXISTS (SELECT 1 FROM task_coordination_dispatches d WHERE d.target_task_id=t.id
        AND d.status NOT IN ('failed','completed','cancelled'))
      ORDER BY t.id`,[row.parent_task_id,creation.title,creation.roleId,row.target_task_id]);
  return candidates.find(child=>{
    const logical = store.getLogicalSessionByLegacySessionId(child.current_session_id);
    if (!logical || logical.archived || logical.activeBinding?.state !== "active" || logical.activeBinding.providerId !== providerId
        || manualChildHold(store,child.id) || dispatch.mailbox.settings(logical.logicalSessionId).paused
        || childReclamationActive(store,child.id) || store.getSessionRuntimeBlocker(child.current_session_id,{includeQueued:true})) return false;
    const previous = creationFor(store, row.parent_task_id, child.id);
    const request = previous && readDispatchRequest(previous);
    return !request ? !policy.closeoutMode && !child.auto_reclaim_on_completion
      : request.closeoutMode === policy.closeoutMode && request.reviewCriteria === policy.reviewCriteria
        && !request.creation?.artifactReference && !request.creation?.fileReference;
  });
}

function creationFor(store, parentId, taskId) {
  return store.selectOne(`SELECT * FROM task_coordination_dispatches WHERE parent_task_id=? AND target_task_id=?
    AND json_extract(request_json,'$.action')='create' ORDER BY rowid DESC LIMIT 1`,[parentId,taskId]);
}

function followAssignment(dispatch,row) {
  const checklists = dispatch.progress.checklists;
  const links = checklists.repository.assignments(row.parent_task_id,[row.dispatch_id],{activeOnly:false});
  for (const planId of new Set(links.map(link=>link.planId))) {
    const plan=checklists.repository.get(row.parent_task_id,{planId});
    let changed=false;
    for (const step of plan.steps) {
      if (step.status === "completed" || step.assignment?.dispatchId !== row.dispatch_id
          || step.assignment.taskId !== row.target_task_id || (step.assignment.executionRevision??0)!==(step.executionRevision??0)) continue;
      // A dispatch is stable across retargeting. Drop only its cached target.
      delete step.assignment.taskId;
      changed=true;
    }
    if (changed) {
      plan.revision++;
      plan.updatedAt=new Date().toISOString();
      checklists.save(plan);
      checklists.publish(plan);
    }
  }
}

// No mailbox exists for this attempt. Both immediate admission and the
// verified-unsent path run in the central writer's transaction.
export function routeUnavailable(dispatch, scope, row, child, request, reason) {
  const {store, childDelivery} = dispatch;
  if (dispatchPaused(dispatch,row)) return "paused";
  const latest = store.selectOne(`SELECT operation_id FROM child_task_delivery_operations
    WHERE child_task_id=? AND state<>'superseded' ORDER BY rowid DESC LIMIT 1`,[child.id]);
  const operation = latest && childDelivery.getOperation(latest.operation_id);
  if (reversibleReclamation(store,operation)) {
    withdrawReclamation(childDelivery,operation.operationId,reworkVersion(operation),
      {type:"parent_session",id:scope.logicalSessionId},row.dispatch_id);
    return "restored";
  }
  if (!child.deletion_status && operation && ["queued","running","waiting"].includes(operation.state)
      && operation.phase !== "cleanup") return "waiting";
  if (request.reassignment || child.parent_task_id !== scope.parent.id || request.conflictJobId) return "unavailable";
  const origin = creationFor(store,row.parent_task_id,child.id);
  const definition = origin && readDispatchRequest(origin);
  const creation = definition?.creation ?? {title:child.title,priority:child.priority,roleId:child.main_agent_id};
  const runtime = JSON.parse(origin?.runtime_json ?? row.runtime_json);
  const providerId = runtime.providerId;
  if (!creation.title || !creation.roleId || !providerId) return "unavailable";
  const policy = {closeoutMode:definition?.closeoutMode, reviewCriteria:definition?.reviewCriteria,
    afterDeliveryOf:definition?.afterDeliveryOf};
  const alternative = matchingChild(dispatch,row,creation,providerId,policy);
  if (alternative) requireAccess(scope,"manage_descendant",alternative,store);
  else requireAccess(scope,"create_child");
  const original = definition?.text ?? (origin?.mailbox_message_id && store.selectOne(
    "SELECT body FROM session_mailbox_messages WHERE message_id=?", [origin.mailbox_message_id])?.body);
  const context = original && original !== request.text ? original : null;
  if (context && Buffer.byteLength(context + "\n\n" + request.text) > 60*1024) return "unavailable";
  const reassignment = {from:child.id,reason,creation,policy,context,
    previousMessageId:row.mailbox_message_id,previousOperationId:row.operation_id};
  const next = {...request, reassignment, executionGeneration:(request.executionGeneration??0)+1};
  followAssignment(dispatch,row);
  dispatch.update(row.dispatch_id,{status:"accepted",target_task_id:alternative?.id ?? null,
    mailbox_message_id:null,operation_id:null,error_code:null,error_message:null,
    request_json:JSON.stringify(next),runtime_json:JSON.stringify({...JSON.parse(row.runtime_json),providerId})});
  dispatch.runDispatch(row.dispatch_id);
  return "reassigned";
}

// Explicit rejection is a different fact from a timeout or a lost reply.
// Do not clear any old binding until both the queue and receipt agree.
export function recoverRejectedInstruction(dispatch,row,work) {
  if (!row || !work || row.operation_id!==work.taskId || work.status!=="failed" || work.targetTurnId
      || work.executionEvidence?.cancellation || work.source?.liveDispatchReserved || dispatchPaused(dispatch,row)) return false;
  const block=work.source?.dispatchBlock;
  if (!["rejected","settled"].includes(block?.kind) || !["CHILD_RECLAMATION_IN_PROGRESS","RECIPIENT_SESSION_NOT_FOUND",
    "CHILD_TASK_INACTIVE","CHILD_TASK_RECLAIMED"].includes(block.code)) return false;
  const {store}=dispatch;
  const mail=store.records.sessionMailbox.byId(row.mailbox_message_id);
  const receipt=store.getMessageDelivery(work.source?.deliveryId);
  if (mail?.disposition!=="pending" || mail.adopted_turn_id || mail.operation_id!==work.taskId
      || mail.source_id!==row.dispatch_id || JSON.parse(mail.authorization_json).purpose!=="child_instruction"
      || !receipt || receipt.messageId!==work.taskId || receipt.sessionId!==work.sessionId
      || receipt.providerTurnId || receipt.providerAcknowledgedAt) return false;
  const unsent=!work.source.mailboxDispatchAttempted && !work.source.runtimeDispatchAttempted && dispatch.mailbox.hasUnsentReceipt(work);
  if (!unsent && !["rejected","not_sent"].includes(receipt.status)) return false;
  const request=readDispatchRequest(row);
  if (request.reassignment || !["send","create"].includes(request.action)) return false;
  const child=store.selectOne("SELECT * FROM task_presentation WHERE id=?",[row.target_task_id]);
  let scope;
  try {
    scope=dispatch.sourceContext(row).scope;
    requireAccess(scope,"manage_descendant",child,store);
  } catch { return false; }
  const reopened = row.status==="waiting_dispatch" && row.error_code==="CHILD_RECLAMATION_IN_PROGRESS"
    && !child.deletion_status && !child.archived && child.lifecycle_state!=="done"
    && !childReclamationActive(store,child.id) && child.current_session_id===work.sessionId;
  const route=reopened ? "restored" : routeUnavailable(dispatch,scope,row,child,{...request,text:mail.body},block.code);
  if (route==="reassigned") {
    store.records.sessionMailbox.ignore(new Date().toISOString(),mail.message_id);
    return true;
  }
  if (route==="waiting") {
    dispatch.update(row.dispatch_id,{status:"waiting_dispatch",error_code:"CHILD_RECLAMATION_IN_PROGRESS",
      error_message:"等待当前交付结束，随后核对未送达的原指令。"});
    return true;
  }
  if (route==="restored" && (!unsent || dispatch.mailbox.resumeUnsentReceipt(work))) {
    store.updateAgentTask(work.taskId,{status:"queued",lastError:null,source:{...work.source,dispatchBlock:null}});
    dispatch.update(row.dispatch_id,{status:"queued",error_code:null,error_message:null});
    dispatch.mailbox.wake(work.sessionId,work.taskId);
    return true;
  }
  return false;
}
