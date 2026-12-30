import { createHash } from "node:crypto";
import { dispatchPaused } from "./coordinationReassignment.mjs";
import { childReclamationActive } from "./childReclamationActive.mjs";

const digest = input => createHash("sha256").update(JSON.stringify(input)).digest("hex");
const changed = () => { throw Object.assign(new Error("CHILD_REVIEW_CHANGED"), {code:"CHILD_REVIEW_CHANGED", statusCode:409}); };

// An amendment is allowed only for the latest finished result of an existing
// direct child, through an already delegated summary Session.
export function revisionTarget(store, dispatch, shadow, childId) {
  const task = store.getWorkerSession(childId);
  if (!task?.parent_logical_session_id || task.archived || task.deletion_status || task.lifecycle_state === "done"
      || !task.legacy_session_id || childReclamationActive(store, childId) || dispatch.mailbox.settings(childId).paused) return null;
  const last = store.selectOne("SELECT state, progress_json FROM child_session_delivery_operations WHERE child_worker_session_id=? ORDER BY rowid DESC LIMIT 1",[childId]);
  if (last && (last.state !== "superseded" || !JSON.parse(last.progress_json).withdrawal)) return null;
  const parentId = task.parent_logical_session_id;
  const delegation = shadow.forMain(parentId);
  if (delegation?.state !== "ready") return null;
  const child = store.getLogicalSession(childId);
  const parent = store.getLogicalSession(parentId);
  const agent = store.getLogicalSession(delegation.shadow_session_id);
  if (![parent,child,agent].every(route=>route && !route.archived && !route.transitionState && route.activeBinding?.state==="active")
      || child.legacySessionId !== task.legacy_session_id) return null;
  const row = store.selectOne("SELECT * FROM session_coordination_dispatches WHERE target_worker_session_id=? ORDER BY rowid DESC LIMIT 1",[childId]);
  if (row?.parent_worker_session_id !== parentId || row.source_session_id !== parentId || !row.operation_id
      || !["create","send"].includes(JSON.parse(row.request_json).action)
      || (row.status !== "completed" && !["CHILD_REVIEW_FAILED","CHILD_REVIEW_NEEDS_ACTION"].includes(row.error_code))
      || dispatchPaused(dispatch,row)) return null;
  const work = store.getAgentTask(row.operation_id);
  if (work?.status !== "completed" || !work.targetTurnId || work.sessionId !== child.legacySessionId) return null;
  const result = store.selectOne(`SELECT id, binding_id, text FROM session_items WHERE session_id=? AND type='agentMessage'
    AND turn_id=? AND COALESCE(status,'completed')='completed' AND COALESCE(presentation_role,'') NOT IN ('commentary','reasoning')
    ORDER BY created_at DESC,id DESC LIMIT 1`,[work.sessionId,work.targetTurnId]);
  if (!result || (result.binding_id && result.binding_id !== child.activeBinding.bindingId)) return null;
  const metadata = { sessionId:agent.logicalSessionId,providerBindingId:agent.activeBinding.bindingId };
  const revision = digest([parentId,childId,task.title,row.dispatch_id,row.updated_at,row.report_generation,row.status,
    work.operationId,work.targetTurnId,result.id,result.text,delegation.requirement_revision,
    ...[parent,child,agent].map(r=>[r.logicalSessionId,r.activeBinding.bindingId,r.routingVersion])]);
  return {parentId,metadata,bindingId:child.activeBinding.bindingId,parentBindingId:parent.activeBinding.bindingId,
    offer:{dispatchId:row.dispatch_id,finalMessageId:result.id,revision}};
}

export function requestChildRevision(store, dispatch, shadow, childId, input, actor) {
  if (actor?.type !== "user" || !(actor.id === "user:local-macos" || /^user:paired-device:[A-Za-z0-9_:-]{1,128}$/.test(actor.id)))
    throw Object.assign(new Error("DIRECT_USER_INTENT_REQUIRED"),{code:"DIRECT_USER_INTENT_REQUIRED",statusCode:403});
  if (input?.confirmed !== true || typeof input.reason !== "string" || !input.reason.trim() || input.reason.length>4000
      || typeof input.requestId !== "string" || !/^[a-f0-9-]{36}$/i.test(input.requestId)) changed();
  return store.runInTransaction(()=>{
    const target = revisionTarget(store,dispatch,shadow,childId);
    if (!target || target.parentId !== input.parentWorkerSessionId || target.offer.revision !== input.revision
        || target.offer.dispatchId !== input.dispatchId) changed();
    const {metadata,parentId,bindingId,parentBindingId,offer} = target;
    shadow.assertDelegate(metadata.sessionId,"dispatch_children");
    const key = "native-revision:"+digest([actor.id,input.requestId]);
    if (store.selectOne("SELECT 1 FROM session_coordination_dispatches WHERE source_session_id=? AND idempotency_key=?",[parentId,key])) changed();
    const receipt = dispatch.acceptDispatch(metadata,{items:[{action:"send",workerSessionId:childId,
      text:"用户要求修改上次交付的结果。\n"+input.reason.trim(),idempotencyKey:key}]},{sourceTurnId:key});
    const entry = receipt.dispatches[0];
    const admitted = entry && dispatch.get(entry.dispatchId);
    // Sending to an existing child stages the exact mailbox entry immediately.
    // The operation itself attaches after commit. Never start a second dispatch.
    if (admitted?.target_worker_session_id !== childId || admitted.parent_worker_session_id !== parentId ||
        admitted.executor_session_id !== metadata.sessionId || admitted.source_session_id !== parentId ||
        admitted.idempotency_key !== key || admitted.status !== "queued" || !admitted.operation_id ||
        !admitted.mailbox_message_id) changed();
    const queued = store.records.sessionMailbox.dispatchState("background",entry.dispatchId,childId,entry.dispatchId);
    if (queued?.operation_id !== admitted.operation_id || queued.message_id !== admitted.mailbox_message_id) changed();
    // Keep the native actor and exact review evidence server-side. A later
    // recovery may not create a replacement task or silently change routes.
    const review = {actorId:actor.id,requestId:input.requestId,childId,bindingId,parentBindingId,metadata,...offer};
    store.db.run("UPDATE session_coordination_dispatches SET runtime_json=json_set(runtime_json,'$.nativeRevision',json(?)) WHERE dispatch_id=?",
      [JSON.stringify(review),entry.dispatchId]);
    return {workerSessionId:childId,parentWorkerSessionId:parentId,requestId:input.requestId,
      dispatchId:entry.dispatchId,reviewedDispatchId:offer.dispatchId,status:"accepted"};
  });
}
