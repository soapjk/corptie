import {createHash,randomUUID} from 'node:crypto';
import {join,resolve} from 'node:path';
import {isMainThread} from 'node:worker_threads';
import { reserveStartupSession, failReservedSession } from './startupSessionIdentity.mjs';
import {authorizeStartupDatabase} from './projectSessionStartupDomain.mjs';
class ManagedSandboxDatabase {
 constructor(store,{root,now}){if(isMainThread)throw new Error('Sandbox data requires database Worker.');this.store=store;this.root=root;this.clock=()=>now;}
 allocate(input){authorizeStartupDatabase(this.store,input.command);return this.#allocate(input);}
 row(id){return this.#row(id);}
 view(row,replay){return this.#view(this.#row(row.execution_space_id),replay);}
 prepared(id){const current=this.#row(id);this.#assertNotDeleting(current.task_id);if(!['preparing','prepareFailed'].includes(current.status))throw coded('START_READY_COMMIT_CONFLICT','Sandbox phase changed.',409);return this.#update(id,{status:'preparing',preparedAt:this.clock(),errorCode:null,errorMessage:null});}
 bound(id,sessionId,effect){const row=this.#row(id),session=this.store.getSession(sessionId),logical=this.store.getLogicalSessionByLegacySessionId(sessionId);this.#assertNotDeleting(row.task_id);
  if(row.status!=='preparing'||!session||session.taskId!==row.task_id||session.projectId!==row.project_id||resolve(logical?.activeBinding?.boundCwd??'')!==row.root_path)throw coded('START_SESSION_BIND_FAILED','Sandbox Session binding changed.',409);
  const result=this.#update(id,{status:'binding',sessionId,logicalSessionId:logical.logicalSessionId});this.settle(effect,{sessionId});return result;
 }
 released(id){const row=this.#row(id);if(this.store.getTask(row.task_id)?.deletion_status!=='deleting')throw coded('TASK_DELETE_FORBIDDEN','Task must be deleting.',403);return this.#update(id,{status:'released'});}
 failure(id,error){const row=this.#row(id);if(row.status==='ready')return row;
  if(this.pendingEffect(id))throw Object.assign(coded('WORKSPACE_EFFECT_OUTCOME_UNKNOWN','Sandbox has an unresolved external effect.',409),{outcome:'unknown'});
  failReservedSession(this.store,row.reserved_session_id,error.message);
  this.store.db.run(`UPDATE ${this.store.db.sessionWorkTable ?? "tasks"} SET creation_state='failed',creation_error_code=? WHERE id=? AND creation_state='pending'`,[error.code,row.task_id]);return this.#update(id,{status:'prepareFailed',errorCode:error.code,errorMessage:error.message});
 }
 pendingEffect(id){return this.store.selectOne("SELECT outbox_id FROM host_effect_outbox WHERE topic='sandbox-startup-effects' AND json_extract(payload_json,'$.owner')=? AND status='pending' LIMIT 1",[id]);}
 claim(id,phase){if(!['create-session','activate-session','compensate-session'].includes(phase))throw coded('START_EFFECT_PHASE_INVALID','Unknown sandbox phase.',409);
  const row=this.#row(id);if(!row||row.status==='ready'||row.status==='released')throw coded('START_READY_COMMIT_CONFLICT','Sandbox changed.',409);
  if(this.pendingEffect(id))throw Object.assign(coded('WORKSPACE_EFFECT_OUTCOME_UNKNOWN','A previous Sandbox effect has no receipt.',409),{outcome:'unknown'});
  const effect={effectId:`sandbox-effect:${randomUUID()}`,claimId:randomUUID(),owner:id,phase};
  this.store.enqueueEventOutbox({outboxId:effect.effectId,topic:'sandbox-startup-effects',eventType:phase,createdAt:this.clock(),payload:{...effect,outcome:'executing'}});return effect;
 }
 settle(effect,result){if(!effect)return;const row=this.store.selectOne("SELECT * FROM host_effect_outbox WHERE topic='sandbox-startup-effects' AND outbox_id=?",[effect.effectId]);
  if(!row||JSON.parse(row.payload_json).claimId!==effect.claimId||row.status!=='pending')throw coded('START_EFFECT_CLAIM_INVALID','Sandbox effect claim changed.',409);
  this.store.db.run("UPDATE host_effect_outbox SET status='published',payload_json=?,published_at=? WHERE outbox_id=?",[JSON.stringify({...JSON.parse(row.payload_json),outcome:'completed',result}),this.clock(),effect.effectId]);
 }
 ready(operationId,command,receipt,sessionId,effect){
  const row=this.#row(operationId),session=this.store.getSession(sessionId),logical=this.store.getLogicalSessionByLegacySessionId(sessionId);
  this.#assertNotDeleting(command.taskId);
  if(!row||row.task_id!==command.taskId||row.session_id!==sessionId||row.logical_session_id!==receipt.logicalSessionId||row.root_path!==receipt.canonicalWorkingDirectory||logical?.activeBinding?.bindingId!==receipt.providerBindingId||!session||session.taskId!==row.task_id)throw coded('START_READY_COMMIT_CONFLICT','Sandbox binding changed before ready.',409);
  const now=this.clock();
  this.store.db.run("UPDATE execution_spaces SET status='ready',receipt_json=?,ready_at=?,updated_at=?,resource_version=resource_version+1 WHERE execution_space_id=? AND status='binding'",[stableJson(receipt),now,now,operationId]);requireSingleChange(this.store,'Sandbox ready claim changed.');
  this.store.db.run(`UPDATE ${this.store.db.sessionWorkTable ?? "tasks"} SET current_session_id=?,lifecycle_state='in_progress',execution_status=?,creation_state='ready',creation_error_code=NULL,main_agent_id=?,acceptance_assessment_json='{}',resource_version=resource_version+1,updated_at=? WHERE id=? AND archived=0 AND lifecycle_state='todo' AND current_session_id IS NULL AND COALESCE(deletion_status,'')=''`,[sessionId,'idle',command.assigneeAgentId,now,command.taskId]);requireSingleChange(this.store,'Sandbox Task claim changed.');
  if (command.dispatchInitialTurn !== false) {
    this.store.enqueueEventOutbox({ outboxId: operationId, topic: "sandbox-initial-turn", sessionId,
      eventType: "dispatch", payload: { initialPrompt: command.initialPrompt ?? null }, createdAt: now });
  }
  this.store.db.run('UPDATE agents SET current_session_id=?,updated_at=? WHERE agent_id=?',[sessionId,now,command.assigneeAgentId]);this.settle(effect,{ready:true});return this.#view(this.#row(operationId),false);
 }
  pendingTurns() {
    return this.store.selectAll("SELECT outbox_id AS id FROM event_outbox WHERE topic='sandbox-initial-turn' AND status='pending'");
  }
  settleTurn(id, errorCode) {
    this.store.db.run("UPDATE event_outbox SET status=?, last_error=?, published_at=? WHERE outbox_id=? AND topic='sandbox-initial-turn' AND status!='published'",
      [errorCode ? 'failed' : 'published', errorCode, this.clock(), id]);
  }
  #assertNotDeleting(taskId) {
    const task=this.store.getTask(taskId);
    if (!task || task.deletion_status === "deleting") throw coded("START_CANCELLED_FOR_DELETION", "启动已因删除任务而中断。", 409);
  }

  getReceipt({ startupOperationId, taskId = null } = {}) {
    const row = this.#row(startupOperationId);
    if (!row || (taskId && row.task_id !== taskId)) throw coded("START_REFERENCE_INVALID", "Managed Sandbox startup was not found.", 404);
    return this.#view(row, true);
  }

  getSessionBinding(logicalSessionId) {
    const row = this.store.selectOne(
      `SELECT * FROM execution_spaces WHERE logical_session_id=? AND strategy='managedSandbox'
       AND status='ready' ORDER BY updated_at DESC LIMIT 1`,
      [logicalSessionId]
    );
    if (!row) throw coded("START_REFERENCE_INVALID", "No ready managed Sandbox binding exists for this Session.", 404);
    return this.#view(row, true);
  }

  #allocate({ operationId, command, authorization, sourcePath, workspaceId, fingerprint }) {
    let row = this.#row(operationId);
    if (row) return row;
    const rootPath = join(this.root, digest(operationId).slice(0, 32));
    const now = this.clock();
    const revision = digest(`${workspaceId}\0${authorization.workspaceUpdatedAt ?? ""}\0${sourcePath}`);
    this.store.db.run(
      `INSERT INTO execution_spaces (
        execution_space_id, project_id, task_id, session_id, logical_session_id, workspace_id,
        strategy, status, root_path, source_workspace_path, base_workspace_revision,
        idempotency_key, request_fingerprint, receipt_json, error_code, error_message,
        resource_version, created_at, updated_at, prepared_at, ready_at, released_at
      ) VALUES (?, ?, ?, NULL, NULL, ?, 'managedSandbox', 'preparing', ?, ?, ?, ?, ?, NULL, NULL, NULL, 1, ?, ?, NULL, NULL, NULL)`,
      [operationId, authorization.projectId, command.taskId, workspaceId, rootPath, sourcePath,
        revision, command.idempotencyKey, fingerprint, now, now]
    );
    const reserved = reserveStartupSession(this.store, { task: this.store.getTask(command.taskId),
      projectId: authorization.projectId, agentId: command.assigneeAgentId, providerId: command.providerId, title: command.title });
    // Persist only the inputs for a prompt-free creation retry in the
    // existing reservation write. Never replay the user's initial message.
    const owned=this.store.db.sessionWorkTable==='session_work';
    const retry=command.dispatchInitialTurn===false && !command.initialPrompt ? JSON.stringify({
      providerId:authorization.providerId,assigneeAgentId:command.assigneeAgentId,
      model:command.model,reasoningLevel:command.reasoningLevel
    }) : null;
    this.store.db.run(`UPDATE execution_spaces SET reserved_session_id=?${owned?',session_retry_json=?':''} WHERE execution_space_id=?`,
      [reserved,...(owned?[retry]:[]),operationId]);
    this.store.scheduleSave();
    return this.#row(operationId);
  }

  #update(operationId, patch) {
    const fields = [];
    const values = [];
    const map = {
      status: "status", sessionId: "session_id", logicalSessionId: "logical_session_id",
      preparedAt: "prepared_at", errorCode: "error_code", errorMessage: "error_message"
    };
    for (const [key, column] of Object.entries(map)) {
      if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
      fields.push(`${column}=?`);
      values.push(patch[key]);
    }
    fields.push("updated_at=?", "resource_version=resource_version+1");
    values.push(this.clock(), operationId);
    this.store.db.run(`UPDATE execution_spaces SET ${fields.join(", ")} WHERE execution_space_id=?`, values);
    this.store.scheduleSave();
    return this.#row(operationId);
  }

  #row(operationId) {
    return this.store.selectOne("SELECT * FROM execution_spaces WHERE execution_space_id=?", [operationId]);
  }

  #view(row, idempotentReplay) {
    if (row.status !== "ready") {
      return {
        status: row.status === "prepareFailed" ? "failed" : "pending",
        startupOperationId: row.execution_space_id,
        phase: row.status,
        error: row.error_code ? { code: row.error_code, message: row.error_message } : null
      };
    }
    const receipt = JSON.parse(row.receipt_json);
    const intent = receipt.initialTurnState === "pending" && this.store.selectOne(
      "SELECT status,last_error FROM event_outbox WHERE outbox_id=? AND topic='sandbox-initial-turn'", [row.execution_space_id]);
    return {
      status: "ready",
      idempotentReplay,
      receipt,
      operation: {
        startupOperationId: row.execution_space_id,
        taskId: row.task_id,
        state: row.status,
        resourceVersion: row.resource_version
      },
      session: this.store.getSession(row.session_id),
      task: this.store.getTask(row.task_id),
      turnDispatch: {
        status: intent ? (intent.status === "published" ? "accepted" : intent.status) : receipt.initialTurnState,
        errorCode: intent?.last_error ?? null
      }
    };
  }

}
function digest(value) { return createHash("sha256").update(String(value)).digest("hex"); }
function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (!value || typeof value !== "object") return JSON.stringify(value);
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
}
function required(value, field) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) throw coded("START_REFERENCE_INVALID", `${field} is required.`, 400);
  return text;
}
function requireSingleChange(store, message) {
  if (store.db.getRowsModified() !== 1) throw coded("START_READY_COMMIT_CONFLICT", message, 409);
}
function safeMessage(error) { return String(error?.message ?? error ?? "Managed Sandbox startup failed.").replace(/\s+/g, " ").slice(0, 1000); }
function coded(code, message, statusCode) { const error = new Error(message); error.code = code; error.statusCode = statusCode; return error; }
export const managedSandboxDomainHandlers=Object.freeze({
listManagedSandboxPendingTurns:(store,context)=>new ManagedSandboxDatabase(store,context).pendingTurns(),
readManagedSandboxTurnPrompt:(store,context,id)=>store.selectOne("SELECT json_extract(payload_json,'$.initialPrompt') AS prompt FROM event_outbox WHERE topic='sandbox-initial-turn' AND outbox_id=?",[id]),
settleManagedSandboxTurn:(store,context,...args)=>new ManagedSandboxDatabase(store,context).settleTurn(...args),
allocateManagedSandboxStartup:(store,context,...args)=>new ManagedSandboxDatabase(store,context).allocate(...args),
readManagedSandboxStartup:(store,context,...args)=>new ManagedSandboxDatabase(store,context).row(...args),
readManagedSandboxReceipt:(store,context,...args)=>new ManagedSandboxDatabase(store,context).getReceipt(...args),
readManagedSandboxSessionBinding:(store,context,...args)=>new ManagedSandboxDatabase(store,context).getSessionBinding(...args),
readManagedSandboxView:(store,context,...args)=>new ManagedSandboxDatabase(store,context).view(...args),
recordManagedSandboxPrepared:(store,context,...args)=>new ManagedSandboxDatabase(store,context).prepared(...args),
recordManagedSandboxSessionBound:(store,context,...args)=>new ManagedSandboxDatabase(store,context).bound(...args),
releaseManagedSandboxStartup:(store,context,...args)=>new ManagedSandboxDatabase(store,context).released(...args),
recordManagedSandboxFailure:(store,context,...args)=>new ManagedSandboxDatabase(store,context).failure(...args),
claimManagedSandboxEffect:(store,context,...args)=>new ManagedSandboxDatabase(store,context).claim(...args),
settleManagedSandboxEffect:(store,context,...args)=>new ManagedSandboxDatabase(store,context).settle(...args),
commitManagedSandboxReady:(store,context,...args)=>new ManagedSandboxDatabase(store,context).ready(...args),
listTaskManagedSandboxStartups:(store,taskId)=>store.selectAll("SELECT execution_space_id FROM execution_spaces WHERE task_id=? AND status IN ('preparing','binding')",[taskId]),
listTaskManagedSandboxResources:(store,taskId)=>store.selectAll("SELECT execution_space_id,root_path FROM execution_spaces WHERE task_id=? AND strategy='managedSandbox' AND status<>'released'",[taskId])
});
