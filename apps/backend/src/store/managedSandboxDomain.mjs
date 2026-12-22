import {createHash,randomUUID} from 'node:crypto';
import {join,resolve} from 'node:path';
import {isMainThread} from 'node:worker_threads';
import { reserveStartupSession, failReservedSession, publishStartupWorker } from './startupSessionIdentity.mjs';
import {authorizeStartupDatabase} from './projectSessionStartupDomain.mjs';
import {canonicalJson, startupReceiptWorkerId, verifyStartupReceipt} from '../contracts/projectSessionStartupReceipt.mjs';
import {parseJson} from './storedJson.mjs';
import {primaryWorker} from './projectWorkspaceDataOwnership.mjs';
class ManagedSandboxDatabase {
 constructor(store,{root,now}){if(isMainThread)throw new Error('Sandbox data requires database Worker.');this.store=store;this.root=root;this.clock=()=>now;}
 allocate(input) {
   const authorization = authorizeStartupDatabase(this.store, input.command);
   if (authorization.executionStrategy !== 'managedSandbox' || authorization.projectId !== input.authorization.projectId
       || authorization.workspaceId !== input.workspaceId || authorization.workspaceRootPath !== input.authorization.workspaceRootPath) {
     throw coded('START_TASK_STATE_CHANGED', 'Sandbox source Workspace changed.', 409);
   }
   return this.#allocate({ ...input, authorization });
 }
 row(id){return this.#row(id);}
 view(row,replay){return this.#view(this.#row(row.execution_space_id),replay);}
 prepared(id){const current=this.#row(id);this.#assertNotDeleting(current.worker_session_id);if(!['preparing','prepareFailed'].includes(current.status))throw coded('START_READY_COMMIT_CONFLICT','Sandbox phase changed.',409);return this.#update(id,{status:'preparing',preparedAt:this.clock(),errorCode:null,errorMessage:null});}
 bound(id,sessionId,effect){const row=this.#row(id),session=this.store.getSession(sessionId),logical=this.store.getLogicalSessionByLegacySessionId(sessionId);this.#assertNotDeleting(row.worker_session_id);
  if(row.status!=='preparing'||!session||session.awaitingStartupBinding||sessionId!==row.reserved_session_id
    ||logical?.logicalSessionId!==row.worker_session_id||logical.activeBinding?.state!=='active'
    ||session.sessionKind!=='worker'||session.workerSessionId!==row.worker_session_id||session.projectId!==row.project_id||resolve(logical?.activeBinding?.boundCwd??'')!==row.root_path)throw coded('START_SESSION_BIND_FAILED','Sandbox Session binding changed.',409);
  const result=this.#update(id,{status:'binding',sessionId,logicalSessionId:logical.logicalSessionId});this.settle(effect,{sessionId});return result;
 }
 deletionResources(workerSessionId, operationId) {
   // Erasure detaches the live session before sandbox cleanup. Only the running
   // deletion that owns this worker may use its retained logical identity.
   const owner = operationId && workerSessionId && this.store.selectOne(`SELECT t.project_id
     FROM session_deletion_operations d JOIN logical_sessions t ON t.logical_session_id=d.worker_session_id
     WHERE d.operation_id=? AND d.worker_session_id=? AND d.state='running' AND d.stage='session_cleanup'
       AND t.deletion_status='deleting' AND ${primaryWorker}
       AND json_extract(d.input_json,'$.target.workerSessionId')=t.logical_session_id
       AND json_extract(d.input_json,'$.target.projectId')=t.project_id
       AND json_extract(d.input_json,'$.quickCleanup') IS NOT 1
       AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.id=t.legacy_session_id AND s.deleted_at IS NULL)
       AND NOT EXISTS (SELECT 1 FROM session_erasure_jobs j WHERE j.worker_session_id=t.logical_session_id)`,
     [operationId, workerSessionId]);
   if (!owner) throw coded('TASK_DELETE_FORBIDDEN', '执行空间清理需要当前会话正在执行的删除作业。', 403);
   const rows = this.store.selectAll(`SELECT execution_space_id, project_id, root_path FROM execution_spaces
     WHERE worker_session_id=? AND strategy='managedSandbox' AND status<>'released'`, [workerSessionId]);
   for (const row of rows) {
     if (row.project_id !== owner.project_id || row.root_path !== sandboxPath(this.root, row.execution_space_id))
       throw coded('EXECUTION_SPACE_PATH_INVALID', '执行空间归属或目录已变化。', 409);
   }
   return rows;
 }
 released(id, workerSessionId, operationId) {
   if (!this.deletionResources(workerSessionId, operationId).some(row => row.execution_space_id === id))
     throw coded('TASK_DELETE_FORBIDDEN', '删除作业不拥有该执行空间。', 403);
   return this.#update(id, {status:'released', releasedAt:this.clock()});
 }
 failure(id,error){const row=this.#row(id);if(row.status==='ready')return row;
  if(this.pendingEffect(id))throw coded('WORKSPACE_EFFECT_OUTCOME_UNKNOWN','Sandbox has an unresolved external effect.',409);
  failReservedSession(this.store,row.reserved_session_id,error.message);
  this.store.db.run("UPDATE logical_sessions SET creation_state='failed',creation_error_code=? WHERE logical_session_id=? AND session_kind='worker' AND creation_state='pending' AND deleted_at IS NULL",[error.code,row.worker_session_id]);return this.#update(id,{status:'prepareFailed',errorCode:error.code,errorMessage:error.message});
 }
 pendingEffect(id){return this.store.selectOne("SELECT outbox_id FROM host_effect_outbox WHERE topic='sandbox-startup-effects' AND json_extract(payload_json,'$.owner')=? AND status='pending' LIMIT 1",[id]);}
 claim(id,phase){if(!['create-session','activate-session','compensate-session'].includes(phase))throw coded('START_EFFECT_PHASE_INVALID','Unknown sandbox phase.',409);
  const row=this.#row(id);if(!row||row.status==='ready'||row.status==='released')throw coded('START_READY_COMMIT_CONFLICT','Sandbox changed.',409);
  if(phase==='create-session')this.#assertNotDeleting(row.worker_session_id);
  if(this.pendingEffect(id))throw coded('WORKSPACE_EFFECT_OUTCOME_UNKNOWN','A previous Sandbox effect has no receipt.',409);
  const effect={effectId:`sandbox-effect:${randomUUID()}`,claimId:randomUUID(),owner:id,phase};
  this.store.enqueueEventOutbox({outboxId:effect.effectId,topic:'sandbox-startup-effects',eventType:phase,createdAt:this.clock(),payload:{...effect,outcome:'executing'}});return effect;
 }
 settle(effect,result){if(!effect)return;const row=this.store.selectOne("SELECT * FROM host_effect_outbox WHERE topic='sandbox-startup-effects' AND outbox_id=?",[effect.effectId]);
  if(!row||JSON.parse(row.payload_json).claimId!==effect.claimId||row.status!=='pending')throw coded('START_EFFECT_CLAIM_INVALID','Sandbox effect claim changed.',409);
  this.store.db.run("UPDATE host_effect_outbox SET status='published',payload_json=?,published_at=? WHERE outbox_id=?",[JSON.stringify({...JSON.parse(row.payload_json),outcome:'completed',result}),this.clock(),effect.effectId]);
 }
 ready(operationId,command,receipt,sessionId,effect){
  const row=this.#row(operationId),session=this.store.getSession(sessionId),logical=this.store.getLogicalSessionByLegacySessionId(sessionId);
  this.#assertNotDeleting(command.workerSessionId);
  if(!row||row.worker_session_id!==command.workerSessionId||row.session_id!==sessionId||row.reserved_session_id!==sessionId
    ||row.logical_session_id!==row.worker_session_id||row.logical_session_id!==logical?.logicalSessionId
    ||row.logical_session_id!==receipt.logicalSessionId||row.project_id!==session?.projectId||session?.agentId!==command.assigneeAgentId
    ||logical.activeBinding?.providerId!==command.providerId||logical.activeBinding?.state!=='active'||row.root_path!==receipt.canonicalWorkingDirectory||logical?.activeBinding?.bindingId!==receipt.providerBindingId||!session||session.workerSessionId!==row.worker_session_id)throw coded('START_READY_COMMIT_CONFLICT','Sandbox binding changed before ready.',409);
  const now=this.clock();
  this.store.db.run("UPDATE execution_spaces SET status='ready',receipt_json=?,ready_at=?,updated_at=?,resource_version=resource_version+1 WHERE execution_space_id=? AND status='binding'",[canonicalJson(receipt),now,now,operationId]);requireSingleChange(this.store,'Sandbox ready claim changed.');
  publishStartupWorker(this.store, { workerSessionId: command.workerSessionId, sessionId,
    projectId: row.project_id, agentId: command.assigneeAgentId, now });
  if (command.dispatchInitialTurn !== false) {
    this.store.enqueueEventOutbox({ outboxId: operationId, topic: "sandbox-initial-turn", sessionId,
      eventType: "dispatch", payload: { initialPrompt: command.initialPrompt ?? null }, createdAt: now });
  }
  this.settle(effect,{ready:true});return this.#view(this.#row(operationId),false);
 }
  pendingTurns() {
    return this.store.selectAll("SELECT outbox_id AS id FROM event_outbox WHERE topic='sandbox-initial-turn' AND status='pending'");
  }
  settleTurn(id, errorCode) {
    this.store.db.run("UPDATE event_outbox SET status=?, last_error=?, published_at=? WHERE outbox_id=? AND topic='sandbox-initial-turn' AND status!='published'",
      [errorCode ? 'failed' : 'published', errorCode, this.clock(), id]);
  }
  #assertNotDeleting(workerSessionId) {
    const worker = this.store.getWorkerSession(workerSessionId);
    if (!worker || worker.deletion_status) throw coded("START_CANCELLED_FOR_DELETION", "启动已因删除任务而中断。", 409);
  }

  getReceipt({ startupOperationId, workerSessionId = null } = {}) {
    const row = this.#row(startupOperationId);
    if (!row || (workerSessionId && row.worker_session_id !== workerSessionId)) throw coded("START_REFERENCE_INVALID", "Managed Sandbox startup was not found.", 404);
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
    const worker = this.store.getWorkerSession(command.workerSessionId);
    if (worker.active_thread_id || worker.deletion_status || worker.lifecycle_state !== "todo"
        || this.store.selectOne("SELECT 1 FROM execution_spaces WHERE worker_session_id=? AND status IN ('preparing','binding','ready')", [worker.id]))
      throw coded("START_ALREADY_IN_PROGRESS", "The Worker Session already owns an execution space.", 409);
    const rootPath = sandboxPath(this.root, operationId);
    const now = this.clock();
    const revision = digest(`${workspaceId}\0${authorization.workspaceUpdatedAt ?? ""}\0${sourcePath}`);
    this.store.db.run(
      `INSERT INTO execution_spaces (
        execution_space_id, project_id, worker_session_id, session_id, logical_session_id, workspace_id,
        strategy, status, root_path, source_workspace_path, base_workspace_revision,
        idempotency_key, request_fingerprint, receipt_json, error_code, error_message,
        resource_version, created_at, updated_at, prepared_at, ready_at, released_at
      ) VALUES (?, ?, ?, NULL, NULL, ?, 'managedSandbox', 'preparing', ?, ?, ?, ?, ?, NULL, NULL, NULL, 1, ?, ?, NULL, NULL, NULL)`,
      [operationId, authorization.projectId, command.workerSessionId, workspaceId, rootPath, sourcePath,
        revision, command.idempotencyKey, fingerprint, now, now]
    );
    const reserved = reserveStartupSession(this.store, { task: worker,
      projectId: authorization.projectId, agentId: command.assigneeAgentId, providerId: command.providerId, title: command.title });
    this.store.db.run("UPDATE execution_spaces SET reserved_session_id=? WHERE execution_space_id=?", [reserved, operationId]);
    this.store.scheduleSave();
    return this.#row(operationId);
  }

  #update(operationId, patch) {
    const fields = [];
    const values = [];
    const map = {
      status: "status", sessionId: "session_id", logicalSessionId: "logical_session_id",
      preparedAt: "prepared_at", releasedAt: "released_at", errorCode: "error_code", errorMessage: "error_message"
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
    const receipt = parseJson(row.receipt_json, null);
    if (!verifyStartupReceipt(receipt) || receipt.startupOperationId !== row.execution_space_id
        || startupReceiptWorkerId(receipt) !== row.worker_session_id || receipt.logicalSessionId !== row.worker_session_id
        || receipt.projectId !== row.project_id || receipt.canonicalWorkingDirectory !== row.root_path) {
      throw coded("START_READY_COMMIT_CONFLICT", "Managed Sandbox receipt does not match its startup.", 409);
    }
    const session = this.store.getSession(row.session_id);
    const logical = this.store.getLogicalSession(row.worker_session_id);
    const binding = logical?.activeBinding;
    if (!session || session.awaitingStartupBinding || session.workerSessionId !== row.worker_session_id
        || logical?.legacySessionId !== session.id || binding?.state !== "active"
        || binding.routingVersion !== logical.routingVersion || !binding.providerSessionId) {
      throw coded("START_SESSION_BIND_FAILED", "Managed Sandbox no longer has an active route.", 409);
    }
    const intent = receipt.initialTurnState === "pending" && this.store.selectOne(
      "SELECT status,last_error FROM event_outbox WHERE outbox_id=? AND topic='sandbox-initial-turn'", [row.execution_space_id]);
    return {
      status: "ready",
      idempotentReplay,
      receipt,
      operation: {
        startupOperationId: row.execution_space_id,
        workerSessionId: row.worker_session_id,
        state: row.status,
        resourceVersion: row.resource_version
      },
      session,
      task: this.store.getWorkerSession(row.worker_session_id),
      turnDispatch: {
        status: intent ? (intent.status === "published" ? "accepted" : intent.status) : receipt.initialTurnState,
        errorCode: intent?.last_error ?? null
      }
    };
  }

}
function digest(value) { return createHash("sha256").update(String(value)).digest("hex"); }
function sandboxPath(root, id) { return join(root, digest(id).slice(0, 32)); }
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
listWorkerSessionManagedSandboxStartups:(store,workerSessionId)=>store.selectAll("SELECT execution_space_id FROM execution_spaces WHERE worker_session_id=? AND status IN ('preparing','binding')",[workerSessionId]),
listWorkerSessionManagedSandboxResources:(store,context,...args)=>new ManagedSandboxDatabase(store,context).deletionResources(...args)
});
