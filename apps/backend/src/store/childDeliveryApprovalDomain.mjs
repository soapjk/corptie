import { createHash, randomBytes, randomUUID } from "node:crypto";
import {isMainThread} from "node:worker_threads";
import {ChildTaskDeliveryRepository} from "./repositories/childTaskDeliveryRepository.mjs";
import {recordChildDeliveryApproval,presentChildDelivery} from "./childTaskDeliveryDomainCommands.mjs";


class ChildDeliveryApprovalError extends Error {
 constructor(code,message,statusCode=409){super(message);this.name="ChildDeliveryApprovalError";this.code=code;this.statusCode=statusCode;}
}
class ChildDeliveryApprovalDatabase {
  constructor(store,context={}) {
    if(isMainThread)throw new Error("Child delivery approval requires the database Worker.");
    this.store=store;this.now=()=>new Date(context.now);this.uiTtlMs=context.uiTtlMs;
    this.preflight=context.preflight===true;
    this.preparedParentId=context.preparedParentId;
    if(context.childConfigured) this.childDelivery={
      prepareVersion:()=>context.childSnapshot,
      recordApproval:(operation,snapshot,actor)=>recordChildDeliveryApproval(store,operation,snapshot,actor),
      present:operation=>presentChildDelivery(store,operation),repository:new ChildTaskDeliveryRepository(store)
    };
  }

  issueUserIntent(workerSessionId, input = {}, actor = {}, { revalidate = () => {} } = {}) {
    revalidate();
    if(actor.type!=="user" || !(actor.id==="user:local-macos" || /^user:paired-device:[A-Za-z0-9_:-]{1,128}$/.test(String(actor.id)))) {
      throw completionError("DIRECT_USER_INTENT_REQUIRED","A native authenticated user action is required.",403);
    }
    const sourceType=actor.id==="user:local-macos" ? "direct_macos_ui_action" : "direct_user_ui_action";
    const requestId = required(input.requestId, "COMPLETION_REQUEST_ID_REQUIRED", "requestId is required.");
    const existing = this.store.getWorkerSessionCompletionIntentByRequest(sourceType, requestId);
    if (existing) {
      if (!existing.metadata?.childDelivery) throw completionError("CHILD_DELIVERY_REQUIRED", "Retired completion receipt.");
      if (existing.workerSessionId !== workerSessionId || (existing.metadata?.actor && existing.metadata.actor.id!==actor.id)) throw completionError("COMPLETION_INTENT_REQUEST_CONFLICT", "The intent request is bound to another Task or user.");
      return this.preflight?{terminalResult:presentReceipt(existing)}:presentReceipt(existing);
    }
    const task = this.#task(workerSessionId, true);
    const interactionId = required(input.interactionId, "UI_INTERACTION_ID_REQUIRED", "interactionId is required.");
    const uiSurface = required(input.uiSurface, "UI_SURFACE_REQUIRED", "uiSurface is required.");
    if (uiSurface !== "child_delivery_confirmation") throw completionError("UI_SURFACE_NOT_AUTHORIZED", "This UI surface cannot issue completion intent.", 403);
    if (input.displayedWorkerSessionId !== task.id) {
      throw completionError("UI_TARGET_SNAPSHOT_MISMATCH", "The displayed Task snapshot is stale or mismatched.");
    }
    if(this.preflight)return {task};
    const issuedAt = this.now();
    const childDelivery = this.childDelivery.prepareVersion(task.id,{revalidate});
    revalidate();
    assertChildDeliverySnapshot(this.store,task,childDelivery);
    const receiptId = `completion_intent:${randomUUID()}`;
    const nonce = randomBytes(32).toString("base64url");
    const token = `${receiptId}.${nonce}`;
    const intent = this.store.createWorkerSessionCompletionIntent({
      receiptId,
      tokenHash: sha256(token),
      workerSessionId: task.id,
      projectId: task.project_id,
      sourceType,
      interactionId,
      uiSurface,
      requestId,
      nonce,
      issuedAt: issuedAt.toISOString(),
      expiresAt: new Date(issuedAt.getTime() + this.uiTtlMs).toISOString(),
      metadata: {
        displayedWorkerSessionId: task.id,
        displayedTaskTitle: task.title,
        displayedAcceptanceStatus: input.displayedAcceptanceStatus ?? null,
        purpose: "child_delivery", actor, childDelivery
      }
    });
    return presentReceipt(intent);
  }

  approveFromUser(workerSessionId,input={},actor={}, {revalidate=()=>{}}={}) {
    revalidate();
    if(actor.type!=="user" || !(actor.id==="user:local-macos" || /^user:paired-device:[A-Za-z0-9_:-]{1,128}$/.test(String(actor.id)))) throw completionError("DIRECT_USER_INTENT_REQUIRED","Authenticated user required.",403);
    const sourceType = actor.id==="user:local-macos" ? "direct_macos_ui_action" : "direct_user_ui_action";
    let task = this.store.getWorkerSession(workerSessionId);
    const fallbackAttemptId = `invalid-completion-attempt:${randomUUID()}`;
    let idempotencyKey = optionalText(input.idempotencyKey) ?? fallbackAttemptId;
    let requestId = optionalText(input.requestId) ?? fallbackAttemptId;
    let intent;
    try {
      idempotencyKey = required(input.idempotencyKey, "COMPLETION_IDEMPOTENCY_KEY_REQUIRED", "idempotencyKey is required.");
      requestId = required(input.requestId, "COMPLETION_REQUEST_ID_REQUIRED", "requestId is required.");
      const token = required(input.intentToken, "COMPLETION_INTENT_REQUIRED", "A completion intent token is required.");
      const existing = this.store.getWorkerSessionCompletionOperationByIdempotency(sourceType, idempotencyKey);
      if (existing) {
        if(existing.details?.actor && existing.details.actor.id!==actor.id) throw completionError("COMPLETION_INTENT_TARGET_MISMATCH","Completion belongs to another user.",403);
        const original=this.store.getWorkerSessionCompletionIntentByTokenHash(sha256(token));
        if(!original || original.receiptId!==existing.uiReceiptId) throw completionError("COMPLETION_INTENT_INVALID","Completion replay requires its original intent.",403);
        return this.#replay(existing, workerSessionId, requestId);
      }
      intent = this.store.getWorkerSessionCompletionIntentByTokenHash(sha256(token));
      if (!intent) throw completionError("COMPLETION_INTENT_INVALID", "Completion intent token is invalid.", 403);
      if (!intent.metadata?.childDelivery) throw completionError("CHILD_DELIVERY_REQUIRED", "Retired completion receipt.");
      if (token !== `${intent.receiptId}.${intent.nonce}`) throw completionError("COMPLETION_INTENT_INVALID", "Completion intent token is invalid.", 403);
      if (intent.sourceType !== sourceType || intent.workerSessionId !== workerSessionId || (task && intent.projectId !== task.project_id)) {
        throw completionError("COMPLETION_INTENT_TARGET_MISMATCH", "Completion intent does not match this Task.", 403);
      }
      if(intent.metadata?.actor && intent.metadata.actor.id!==actor.id) throw completionError("COMPLETION_INTENT_TARGET_MISMATCH","Intent belongs to another user.",403);
      if (intent.requestId !== requestId) throw completionError("COMPLETION_INTENT_REQUEST_MISMATCH", "Completion request does not match its intent.", 403);
      if (intent.consumedOperationId) {
        // Reopening the same approved intent must not start another delivery.
        const approved = this.store.getWorkerSessionCompletionOperation(intent.consumedOperationId);
        if (approved?.uiReceiptId !== intent.receiptId || approved.details?.actor?.id !== actor.id)
          throw completionError("COMPLETION_INTENT_REPLAYED", "Completion receipt changed.", 409);
        return this.#replay(approved, workerSessionId, requestId);
      }
      task=this.#task(workerSessionId,true);
      if (Date.parse(intent.expiresAt) <= this.now().getTime()) throw completionError("COMPLETION_INTENT_EXPIRED", "Completion intent has expired.", 410);
      if(this.preflight)return {task};
      const childSnapshot = this.childDelivery.prepareVersion(task.id,{revalidate});
      revalidate();
      return this.#commitApproval(task, actor, childSnapshot, {
        sourceType, idempotencyKey, requestId, nonce: intent.nonce,
        receiptId: intent.receiptId, interactionId: intent.interactionId, callSurface: intent.uiSurface
      });
    } catch (error) {
      this.#auditRejection({ error, task, sourceType, idempotencyKey, requestId,
        nonce: intent?.nonce, receiptId: intent?.receiptId, interactionId: intent?.interactionId,
        callSurface: intent?.uiSurface ?? "macos_completion_http" });
      throw error;
    }
  }

  #commitApproval(task, actor, childSnapshot, operation) {
    assertChildDeliverySnapshot(this.store, task, childSnapshot);
    return this.store.runInTransaction(() => {
      const approval = this.store.recordChildDeliveryConsent(this.#operationInput({
        task, ...operation,
        details: { purpose: "child_delivery", actor, childDelivery: childSnapshot }
      }));
      const delivery = this.childDelivery.recordApproval(approval.operation, childSnapshot, actor);
      return { ...approval, childDelivery: this.childDelivery.present(delivery) };
    });
  }

  listAudit(workerSessionId, limit) {
    this.#task(workerSessionId);
    return this.store.listWorkerSessionCompletionOperations(workerSessionId, limit);
  }

  getAuditOperation(operationId) {
    const operation = this.store.getWorkerSessionCompletionOperation(operationId);
    if (!operation) throw completionError("COMPLETION_OPERATION_NOT_FOUND", `Completion operation not found: ${operationId}`, 404);
    return operation;
  }

  rejectNonDirectAttempt(workerSessionId, { callSurface, errorCode = "TASK_COMPLETION_INTENT_REQUIRED" } = {}) {
    const task = this.#task(workerSessionId);
    this.store.recordRejectedWorkerSessionCompletionBypass(task, callSurface ?? "unknown_completion_surface", errorCode);
    throw completionError(errorCode, "A user-direct completion intent credential is required.", 403);
  }

  #task(id, completing = false) {
    const task = this.store.getWorkerSession(id);
    if (!task) throw completionError("TASK_NOT_FOUND", `Task not found: ${id}`, 404);
    if (completing && (!task.parent_logical_session_id || !this.childDelivery)) {
      throw completionError("CHILD_DELIVERY_REQUIRED", "Only a child Session can request delivery.");
    }
    if (completing && this.preparedParentId !== undefined && (task.parent_logical_session_id ?? null) !== this.preparedParentId)
      throw completionError("TASK_COMPLETION_SNAPSHOT_STALE", "The parent of the prepared delivery changed.");
    return task;
  }

  #replay(operation, workerSessionId, requestId, logicalSessionId = null) {
    if (operation.workerSessionId !== workerSessionId || operation.requestId !== requestId || operation.logicalSessionId !== logicalSessionId) {
      throw completionError("COMPLETION_IDEMPOTENCY_CONFLICT", "Idempotency key is bound to another completion request.");
    }
    if (operation.result === "rejected") throw completionError(operation.errorCode ?? "COMPLETION_REJECTED", "The original completion attempt was rejected.", 403);
    const deliveryId=this.childDelivery && this.store.selectOne("SELECT operation_id FROM child_session_delivery_operations WHERE approval_operation_id=?",[operation.operationId])?.operation_id;
    const delivery=deliveryId ? this.childDelivery.repository.getOperation(deliveryId) : null;
    return { operation, task: this.store.getWorkerSession(workerSessionId), idempotentReplay: true,
      ...(delivery ? {childDelivery:this.childDelivery.present(delivery)} : {}) };
  }

  #operationInput(input) {
    const { task, ...rest } = input;
    return {
      operationId: `completion_operation:${randomUUID()}`,
      createdAt: this.now().toISOString(),
      ...(task ? { workerSessionId: task.id, projectId: task.project_id } : {}),
      ...(input.nonce ? { auditNonce: sha256(input.nonce) } : {}),
      ...rest
    };
  }

  #auditRejection(input) { this.rejectionInput=input; }
  commitRejection(error) {
    const input=this.rejectionInput;
    if(!input?.task||!input.idempotencyKey||!input.requestId)return;
    this.store.recordRejectedWorkerSessionCompletion(this.#operationInput({
      workerSessionId:input.task.id,projectId:input.task.project_id,sourceType:input.sourceType,idempotencyKey:input.idempotencyKey,
      requestId:input.requestId,nonce:input.nonce??null,logicalSessionId:input.logicalSessionId??null,
      turnId:input.turnId??null,receiptId:input.receiptId??null,interactionId:input.interactionId??null,
      callSurface:input.callSurface,errorCode:error.code??"COMPLETION_REJECTED",details:{category:"rejected_request"}
    }));
  }

}

function presentReceipt(intent) {
  return {
    receiptId: intent.receiptId,
    requestId: intent.requestId,
    intentToken: `${intent.receiptId}.${intent.nonce}`,
    workerSessionId: intent.workerSessionId,
    projectId: intent.projectId,
    interactionId: intent.interactionId,
    uiSurface: intent.uiSurface,
    issuedAt: intent.issuedAt,
    expiresAt: intent.expiresAt,
    purpose: "child_delivery"
  };
}

function sessionCanOperate(session, task) {
  if (!session || session.deletedAt) return false;
  if (session.sessionKind === "worker") return session.workerSessionId === task.id && session.projectId === task.project_id;
  return session.sessionKind === "projectChat" && session.projectId === task.project_id;
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function required(value, code, message) {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (!normalized) throw completionError(code, message, 400);
  return normalized;
}

function optionalText(value) {
  const normalized = typeof value === "string" ? value.trim() : "";
  return normalized || null;
}

function completionError(code, message, statusCode = 409) {
  return new ChildDeliveryApprovalError(code, message, statusCode);
}

function assertChildDeliverySnapshot(store,task,snapshot) {
 if(!snapshot)throw completionError("CHILD_DELIVERY_REQUIRED","A verified child delivery snapshot is required.");
 if(snapshot.workerSessionId!==task.id||snapshot.taskRevision!==task.revision||snapshot.parentWorkerSessionId!==task.parent_logical_session_id||snapshot.projectId!==task.project_id)throw completionError("TASK_COMPLETION_SNAPSHOT_STALE","Child delivery snapshot changed.");
 const parent=store.getWorkerSession(snapshot.parentWorkerSessionId);
 if(!parent||parent.archived||parent.deletion_status||parent.project_id!==task.project_id)throw completionError("TASK_PARENT_UNAVAILABLE","Parent Task is unavailable.");
 if(snapshot.git){const binding=store.getWorkerSessionDeliveryBinding(task.id),parentBinding=store.getWorkerSessionDeliveryBinding(parent.id);
 if(binding?.binding_revision!==snapshot.git.bindingRevision||binding?.worktree_id!==snapshot.git.worktreeId||parentBinding?.binding_revision!==snapshot.git.parentBindingRevision||parentBinding?.worktree_id!==snapshot.git.parentWorktreeId)throw completionError("TASK_COMPLETION_SNAPSHOT_STALE","Delivery bindings changed.");}
 for(const pin of snapshot.artifacts??[]){const artifact=store.getArtifact(pin.artifactId);if(!artifact||Number(artifact.currentVersion)!==Number(pin.currentVersion))throw completionError("TASK_COMPLETION_SNAPSHOT_STALE","Pinned artifact changed.");}
}
const refusal=error=>({code:error.code??"COMPLETION_REJECTED",name:error.name,message:error.message,statusCode:error.statusCode??409});
function approvalCommand(store,context,method,args) {
 const domain=new ChildDeliveryApprovalDatabase(store,context);
 store.db.run("SAVEPOINT child_approval_attempt");
 try{const value=domain[method](...args);store.db.run("RELEASE child_approval_attempt");return {value};}
 catch(error){store.db.run("ROLLBACK TO child_approval_attempt");store.db.run("RELEASE child_approval_attempt");domain.commitRejection(error);return {refusal:refusal(error)};}
}
const preparationMethods = Object.freeze({
  issueChildDeliveryIntent: "issueUserIntent", confirmChildDeliveryIntent: "approveFromUser",
});
function preparationMethod(action) {
  if (!Object.hasOwn(preparationMethods, action)) throw completionError("COMPLETION_ACTION_INVALID","Unknown completion action.",400);
  return preparationMethods[action];
}
export function probeChildDeliveryApproval(store, context, action, args) {
  const domain = new ChildDeliveryApprovalDatabase(store, { ...context, preflight: true });
  const method = preparationMethod(action);
  try { return { value: { value: domain[method](...args) } }; }
  catch (error) {
    // Rejections may need a durable audit. Let the command decide again
    // under its savepoint so no rejection record can be lost.
    if (!domain.rejectionInput && error instanceof ChildDeliveryApprovalError) return { value: { refusal: refusal(error) } };
  }
}
export const childDeliveryApprovalDomainHandlers=Object.freeze({
 prepareChildDeliveryApproval(store,context,action,args){
  return approvalCommand(store,{...context,preflight:true},preparationMethod(action),args);
 },
 issueChildDeliveryIntent:(store,context,...args)=>approvalCommand(store,context,'issueUserIntent',args),
 confirmChildDeliveryIntent:(store,context,...args)=>approvalCommand(store,context,'approveFromUser',args),
 readWorkerSessionCompletionAudit:(store,context,...args)=>new ChildDeliveryApprovalDatabase(store,context).listAudit(...args),
 readWorkerSessionCompletionAuditOperation:(store,context,...args)=>new ChildDeliveryApprovalDatabase(store,context).getAuditOperation(...args),
 rejectWorkerSessionCompletionNonDirectAttempt(store,context,workerSessionId,input){
   const domain=new ChildDeliveryApprovalDatabase(store,context);
   try{domain.rejectNonDirectAttempt(workerSessionId,input);}catch(error){return {refusal:refusal(error)};}
 }
});
