import { createHash, randomBytes, randomUUID } from "node:crypto";
import {isMainThread} from "node:worker_threads";
import {ChildTaskDeliveryRepository} from "./repositories/childTaskDeliveryRepository.mjs";
import {recordChildDeliveryApproval,presentChildDelivery} from "./childTaskDeliveryDomainCommands.mjs";

const UI_SURFACES = new Set(["task_completion_confirmation", "task_edit_status_confirmation"]);

class TaskCompletionError extends Error {
 constructor(code,message,statusCode=409){super(message);this.name="TaskCompletionError";this.code=code;this.statusCode=statusCode;}
}
class TaskCompletionDatabase {
  constructor(store,context={}) {
    if(isMainThread)throw new Error("Task completion requires the database Worker.");
    this.store=store;this.now=()=>new Date(context.now);this.uiTtlMs=context.uiTtlMs;
    this.preflight=context.preflight===true;
    this.preparedParentId=context.preparedParentId;
    if(context.childConfigured) this.childDelivery={
      prepareVersion:()=>context.childSnapshot,
      recordApproval:(operation,snapshot,actor)=>recordChildDeliveryApproval(store,operation,snapshot,actor),
      present:operation=>presentChildDelivery(store,operation),repository:new ChildTaskDeliveryRepository(store),wake:()=>{}
    };
  }

  issueMacOSIntent(taskId, input = {}, actor = {}) {
    if(actor.type!=="user" || actor.id!=="user:local-macos") throw completionError("DIRECT_USER_INTENT_REQUIRED","Only the local user may issue a macOS intent.",403);
    return this.issueUserIntent(taskId,input,actor);
  }

  issueUserIntent(taskId, input = {}, actor = {}, { revalidate = () => {} } = {}) {
    revalidate();
    if(actor.type!=="user" || !(actor.id==="user:local-macos" || /^user:paired-device:[A-Za-z0-9_:-]{1,128}$/.test(String(actor.id)))) {
      throw completionError("DIRECT_USER_INTENT_REQUIRED","A native authenticated user action is required.",403);
    }
    const sourceType=actor.id==="user:local-macos" ? "direct_macos_ui_action" : "direct_user_ui_action";
    const requestId = required(input.requestId, "COMPLETION_REQUEST_ID_REQUIRED", "requestId is required.");
    const existing = this.store.getTaskCompletionIntentByRequest(sourceType, requestId);
    if (existing) {
      if (existing.taskId !== taskId || (existing.metadata?.actor && existing.metadata.actor.id!==actor.id)) throw completionError("COMPLETION_INTENT_REQUEST_CONFLICT", "The intent request is bound to another Task or user.");
      return this.preflight?{terminalResult:presentReceipt(existing)}:presentReceipt(existing);
    }
    const task = this.#task(taskId, true);
    const interactionId = required(input.interactionId, "UI_INTERACTION_ID_REQUIRED", "interactionId is required.");
    const uiSurface = required(input.uiSurface, "UI_SURFACE_REQUIRED", "uiSurface is required.");
    if (!UI_SURFACES.has(uiSurface)) throw completionError("UI_SURFACE_NOT_AUTHORIZED", "This UI surface cannot issue completion intent.", 403);
    if (input.displayedTaskId !== task.id) {
      throw completionError("UI_TARGET_SNAPSHOT_MISMATCH", "The displayed Task snapshot is stale or mismatched.");
    }
    if(this.preflight)return {task};
    const issuedAt = this.now();
    const childDelivery=task.parent_task_id && this.childDelivery ? this.childDelivery.prepareVersion(task.id,{revalidate}) : null;
    revalidate();
    assertChildCompletionSnapshot(this.store,task,childDelivery);
    const receiptId = `completion_intent:${randomUUID()}`;
    const nonce = randomBytes(32).toString("base64url");
    const token = `${receiptId}.${nonce}`;
    const intent = this.store.createTaskCompletionIntent({
      receiptId,
      tokenHash: sha256(token),
      taskId: task.id,
      projectId: task.project_id,
      sourceType,
      interactionId,
      uiSurface,
      requestId,
      nonce,
      issuedAt: issuedAt.toISOString(),
      expiresAt: new Date(issuedAt.getTime() + this.uiTtlMs).toISOString(),
      metadata: {
        displayedTaskId: task.id,
        displayedTaskTitle: task.title,
        displayedAcceptanceStatus: input.displayedAcceptanceStatus ?? null,
        purpose: "task_completion", actor, ...(childDelivery ? {childDelivery} : {})
      }
    });
    return presentReceipt(intent);
  }

  completeFromMacOS(taskId, input = {}) {
    return this.completeFromUser(taskId,input,{type:"user",id:"user:local-macos"});
  }

  completeFromUser(taskId,input={},actor={}, {revalidate=()=>{}}={}) {
    revalidate();
    if(actor.type!=="user" || !(actor.id==="user:local-macos" || /^user:paired-device:[A-Za-z0-9_:-]{1,128}$/.test(String(actor.id)))) throw completionError("DIRECT_USER_INTENT_REQUIRED","Authenticated user required.",403);
    const sourceType = actor.id==="user:local-macos" ? "direct_macos_ui_action" : "direct_user_ui_action";
    let task = this.store.getTask(taskId);
    const fallbackAttemptId = `invalid-completion-attempt:${randomUUID()}`;
    let idempotencyKey = optionalText(input.idempotencyKey) ?? fallbackAttemptId;
    let requestId = optionalText(input.requestId) ?? fallbackAttemptId;
    let intent;
    try {
      idempotencyKey = required(input.idempotencyKey, "COMPLETION_IDEMPOTENCY_KEY_REQUIRED", "idempotencyKey is required.");
      requestId = required(input.requestId, "COMPLETION_REQUEST_ID_REQUIRED", "requestId is required.");
      const token = required(input.intentToken, "COMPLETION_INTENT_REQUIRED", "A completion intent token is required.");
      const existing = this.store.getTaskCompletionOperationByIdempotency(sourceType, idempotencyKey);
      if (existing) {
        if(existing.details?.actor && existing.details.actor.id!==actor.id) throw completionError("COMPLETION_INTENT_TARGET_MISMATCH","Completion belongs to another user.",403);
        const original=this.store.getTaskCompletionIntentByTokenHash(sha256(token));
        if(!original || original.receiptId!==existing.uiReceiptId) throw completionError("COMPLETION_INTENT_INVALID","Completion replay requires its original intent.",403);
        return this.#replay(existing, taskId, requestId);
      }
      task=this.#task(taskId,true);
      intent = this.store.getTaskCompletionIntentByTokenHash(sha256(token));
      if (!intent) throw completionError("COMPLETION_INTENT_INVALID", "Completion intent token is invalid.", 403);
      if (token !== `${intent.receiptId}.${intent.nonce}`) throw completionError("COMPLETION_INTENT_INVALID", "Completion intent token is invalid.", 403);
      if (intent.sourceType !== sourceType || intent.taskId !== task.id || intent.projectId !== task.project_id) {
        throw completionError("COMPLETION_INTENT_TARGET_MISMATCH", "Completion intent does not match this Task.", 403);
      }
      if(intent.metadata?.actor && intent.metadata.actor.id!==actor.id) throw completionError("COMPLETION_INTENT_TARGET_MISMATCH","Intent belongs to another user.",403);
      if (intent.requestId !== requestId) throw completionError("COMPLETION_INTENT_REQUEST_MISMATCH", "Completion request does not match its intent.", 403);
      if (intent.consumedOperationId) throw completionError("COMPLETION_INTENT_REPLAYED", "Completion intent was already consumed.", 409);
      if (Date.parse(intent.expiresAt) <= this.now().getTime()) throw completionError("COMPLETION_INTENT_EXPIRED", "Completion intent has expired.", 410);
      if(this.preflight)return {task};
      let childSnapshot=intent.metadata?.childDelivery;
      if(task.parent_task_id && this.childDelivery) childSnapshot=this.childDelivery.prepareVersion(task.id,{revalidate});
      revalidate();
      return this.#commitCompletion(task, actor, childSnapshot, {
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

  completeFromSession(input = {}, metadata = {}) {
    const sourceType = "session_tool";
    const callSurface = "provider_neutral_tool_host";
    const taskId = required(input.targetTaskId, "TASK_ID_REQUIRED", "targetTaskId is required.");
    const task = this.#task(taskId, true);
    const logicalSessionId = optionalText(metadata.logicalSessionId);
    const turnId = optionalText(metadata.turnId);
    const fallbackAttemptId = `invalid-completion-attempt:${randomUUID()}`;
    let idempotencyKey = optionalText(input.idempotencyKey) ?? fallbackAttemptId;
    let requestId = optionalText(input.requestId) ?? fallbackAttemptId;
    try {
      const projectId = required(input.projectId, "PROJECT_ID_REQUIRED", "projectId is required.");
      idempotencyKey = required(input.idempotencyKey, "COMPLETION_IDEMPOTENCY_KEY_REQUIRED", "idempotencyKey is required.");
      requestId = required(input.requestId, "COMPLETION_REQUEST_ID_REQUIRED", "requestId is required.");
      if (task.project_id !== projectId) throw completionError("TASK_PROJECT_MISMATCH", "Task does not belong to the supplied Project.", 403);

      // Check the host's Session binding again on the writer after child delivery preparation.
      const logical = logicalSessionId && this.store.getLogicalSession(logicalSessionId);
      if (!logical || logical.legacySessionId !== metadata.sessionId) {
        throw completionError("LOGICAL_SESSION_MISMATCH", "The authenticated Session route does not match.", 403);
      }
      const binding = logical.activeBinding;
      if (!binding || (metadata.bindingId && binding.bindingId !== metadata.bindingId)
          || (metadata.routingVersion != null && binding.routingVersion !== metadata.routingVersion)) {
        throw completionError("SESSION_BINDING_CHANGED", "The authenticated Session binding changed.", 403);
      }
      const session = this.store.getSession(logical.legacySessionId);
      if (!sessionCanOperate(session, task) || (metadata.taskId && metadata.taskId !== task.id)) {
        throw completionError("TASK_SESSION_UNAUTHORIZED", "The logical Session cannot complete this Task.", 403);
      }
      if (metadata.agentId && !this.store.records.collaborationRole.activeBinding(metadata.agentId, session.id)) {
        throw completionError("SESSION_ACTOR_MISMATCH", "The Session's Agent binding changed.", 403);
      }
      const existing = this.store.getTaskCompletionOperationByIdempotency(sourceType, idempotencyKey);
      if (existing) return this.#replay(existing, taskId, requestId, logicalSessionId);
      if (this.preflight) return { task };

      const actor = {
        type: task.parent_task_id ? "child_session" : "session",
        id: logicalSessionId,
        agentId: metadata.agentId ?? session.agentId
      };
      const childSnapshot = task.parent_task_id && this.childDelivery ? this.childDelivery.prepareVersion(task.id) : null;
      return this.#commitCompletion(task, actor, childSnapshot, {
        sourceType, idempotencyKey, requestId, nonce: randomUUID(), logicalSessionId, turnId, callSurface
      });
    } catch (error) {
      this.#auditRejection({ task, sourceType, idempotencyKey, requestId, logicalSessionId, turnId, callSurface });
      throw error;
    }
  }

  #commitCompletion(task, actor, childSnapshot, operation) {
    assertChildCompletionSnapshot(this.store, task, childSnapshot);
    return this.store.runInTransaction(() => {
      const completed = this.store.completeTaskWithAuthorization(this.#operationInput({
        task, ...operation,
        details: { purpose: "task_completion", actor, ...(childSnapshot ? { childDelivery: childSnapshot } : {}) }
      }));
      if (!childSnapshot) return completed;
      const delivery = this.childDelivery.recordApproval(completed.operation, childSnapshot, actor);
      return { ...completed, childDelivery: this.childDelivery.present(delivery) };
    });
  }

  listAudit(taskId, limit) {
    this.#task(taskId);
    return this.store.listTaskCompletionOperations(taskId, limit);
  }

  getAuditOperation(operationId) {
    const operation = this.store.getTaskCompletionOperation(operationId);
    if (!operation) throw completionError("COMPLETION_OPERATION_NOT_FOUND", `Completion operation not found: ${operationId}`, 404);
    return operation;
  }

  rejectNonDirectAttempt(taskId, { callSurface, errorCode = "TASK_COMPLETION_INTENT_REQUIRED" } = {}) {
    const task = this.#task(taskId);
    this.store.recordRejectedTaskCompletionBypass(task, callSurface ?? "unknown_completion_surface", errorCode);
    throw completionError(errorCode, "A user-direct completion intent credential is required.", 403);
  }

  #task(id, completing = false) {
    const task = this.store.getTask(id);
    if (!task) throw completionError("TASK_NOT_FOUND", `Task not found: ${id}`, 404);
    if (completing && this.preparedParentId !== undefined && (task.parent_task_id ?? null) !== this.preparedParentId)
      throw completionError("TASK_COMPLETION_SNAPSHOT_STALE", "The parent of the prepared delivery changed.");
    return task;
  }

  #replay(operation, taskId, requestId, logicalSessionId = null) {
    if (operation.taskId !== taskId || operation.requestId !== requestId || operation.logicalSessionId !== logicalSessionId) {
      throw completionError("COMPLETION_IDEMPOTENCY_CONFLICT", "Idempotency key is bound to another completion request.");
    }
    if (operation.result === "rejected") throw completionError(operation.errorCode ?? "COMPLETION_REJECTED", "The original completion attempt was rejected.", 403);
    const deliveryId=this.childDelivery && this.store.selectOne("SELECT operation_id FROM child_task_delivery_operations WHERE approval_operation_id=?",[operation.operationId])?.operation_id;
    const delivery=deliveryId ? this.childDelivery.repository.getOperation(deliveryId) : null;
    if(delivery && ["queued","running","waiting"].includes(delivery.state)) void this.childDelivery.wake(delivery.operationId);
    return { operation, task: this.store.getTask(taskId), idempotentReplay: true,
      ...(delivery ? {childDelivery:this.childDelivery.present(delivery)} : {}) };
  }

  #operationInput(input) {
    const { task, ...rest } = input;
    return {
      operationId: `completion_operation:${randomUUID()}`,
      createdAt: this.now().toISOString(),
      ...(task ? { taskId: task.id, projectId: task.project_id } : {}),
      ...(input.nonce ? { auditNonce: sha256(input.nonce) } : {}),
      ...rest
    };
  }

  #auditRejection(input) { this.rejectionInput=input; }
  commitRejection(error) {
    const input=this.rejectionInput;
    if(!input?.task||!input.idempotencyKey||!input.requestId)return;
    this.store.recordRejectedTaskCompletion(this.#operationInput({
      taskId:input.task.id,projectId:input.task.project_id,sourceType:input.sourceType,idempotencyKey:input.idempotencyKey,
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
    taskId: intent.taskId,
    projectId: intent.projectId,
    interactionId: intent.interactionId,
    uiSurface: intent.uiSurface,
    issuedAt: intent.issuedAt,
    expiresAt: intent.expiresAt,
    purpose: intent.metadata?.childDelivery ? "child_delivery" : "task_completion"
  };
}

function sessionCanOperate(session, task) {
  if (!session || session.deletedAt) return false;
  if (session.sessionKind === "worker") return session.taskId === task.id && session.projectId === task.project_id;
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
  return new TaskCompletionError(code, message, statusCode);
}

function assertChildCompletionSnapshot(store,task,snapshot) {
 if(!snapshot)return;
 if(snapshot.taskId!==task.id||snapshot.taskRevision!==task.revision||snapshot.parentTaskId!==task.parent_task_id||snapshot.projectId!==task.project_id)throw completionError("TASK_COMPLETION_SNAPSHOT_STALE","Child delivery snapshot changed.");
 const parent=store.getTask(snapshot.parentTaskId);
 if(!parent||parent.archived||parent.deletion_status||parent.project_id!==task.project_id)throw completionError("TASK_PARENT_UNAVAILABLE","Parent Task is unavailable.");
 if(snapshot.git){const binding=store.getTaskDeliveryBinding(task.id),parentBinding=store.getTaskDeliveryBinding(parent.id);
 if(binding?.binding_revision!==snapshot.git.bindingRevision||binding?.worktree_id!==snapshot.git.worktreeId||parentBinding?.binding_revision!==snapshot.git.parentBindingRevision||parentBinding?.worktree_id!==snapshot.git.parentWorktreeId)throw completionError("TASK_COMPLETION_SNAPSHOT_STALE","Delivery bindings changed.");}
 for(const pin of snapshot.artifacts??[]){const artifact=store.getArtifact(pin.artifactId);if(!artifact||Number(artifact.currentVersion)!==Number(pin.currentVersion))throw completionError("TASK_COMPLETION_SNAPSHOT_STALE","Pinned artifact changed.");}
}
const refusal=error=>({code:error.code??"COMPLETION_REJECTED",name:error.name,message:error.message,statusCode:error.statusCode??409});
function completionCommand(store,context,method,args) {
 const domain=new TaskCompletionDatabase(store,context);
 store.db.run("SAVEPOINT completion_domain_attempt");
 try{const value=domain[method](...args);store.db.run("RELEASE completion_domain_attempt");return {value};}
 catch(error){store.db.run("ROLLBACK TO completion_domain_attempt");store.db.run("RELEASE completion_domain_attempt");domain.commitRejection(error);return {refusal:refusal(error)};}
}
const preparationMethods = Object.freeze({
  issueTaskCompletionUserIntent: "issueUserIntent", completeTaskFromUserIntent: "completeFromUser",
  completeTaskFromSessionIntent: "completeFromSession"
});
function preparationMethod(action) {
  if (!Object.hasOwn(preparationMethods, action)) throw completionError("COMPLETION_ACTION_INVALID","Unknown completion action.",400);
  return preparationMethods[action];
}
export function probeTaskCompletionPreparation(store, context, action, args) {
  const domain = new TaskCompletionDatabase(store, { ...context, preflight: true });
  const method = preparationMethod(action);
  try { return { value: { value: domain[method](...args) } }; }
  catch (error) {
    // Rejections may need a durable audit. Let the command decide again
    // under its savepoint so no rejection record can be lost.
    if (!domain.rejectionInput && error instanceof TaskCompletionError) return { value: { refusal: refusal(error) } };
  }
}
export const taskCompletionDomainHandlers=Object.freeze({
 authorizeTaskCompletionPreparation(store,context,action,args){
  return completionCommand(store,{...context,preflight:true},preparationMethod(action),args);
 },
 issueTaskCompletionUserIntent:(store,context,...args)=>completionCommand(store,context,'issueUserIntent',args),
 completeTaskFromUserIntent:(store,context,...args)=>completionCommand(store,context,'completeFromUser',args),
 completeTaskFromSessionIntent:(store,context,...args)=>completionCommand(store,context,'completeFromSession',args),
 readTaskCompletionAudit:(store,context,...args)=>new TaskCompletionDatabase(store,context).listAudit(...args),
 readTaskCompletionAuditOperation:(store,context,...args)=>new TaskCompletionDatabase(store,context).getAuditOperation(...args),
 rejectTaskCompletionNonDirectAttempt(store,context,taskId,input){
   const domain=new TaskCompletionDatabase(store,context);
   try{domain.rejectNonDirectAttempt(taskId,input);}catch(error){return {refusal:refusal(error)};}
 }
});
