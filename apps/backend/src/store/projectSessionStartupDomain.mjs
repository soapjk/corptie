import { isAbsoluteWorkspacePath } from "../utils/workspacePaths.mjs";
import { canonicalJson, startupReceiptWorkerId, verifyStartupReceipt } from "../contracts/projectSessionStartupReceipt.mjs";
import { parseJson } from "./storedJson.mjs";
import { authorizeForkStartup } from "./sessionForkDomain.mjs";
import { coordinationExecutionPolicy } from "../domain/coordinationDelegation.mjs";
import { startupAllocationSql } from "./startupAllocationSql.mjs";
import { reserveStartupSession, failReservedSession, readStartupReservation, publishStartupWorker } from "./startupSessionIdentity.mjs";
import { taskCreationScene } from "../utils/newSessionDefaults.mjs";
import { childReclamationActive } from "./childReclamationActive.mjs";
import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { decodeProjectSessionStartCommand, isDirectTaskCreator } from "../contracts/projectSessionStartCommand.mjs";
import { isMainThread } from "node:worker_threads";

const ACTIVE_STATES = new Set([
  "allocated", "worktree_prepared", "session_bound", "provider_bound", "compensating"
]);
const TERMINAL_FAILURE_STATES = new Set(["failed_compensated", "failed_manual_cleanup"]);
const PHASE_TIMESTAMP = Object.freeze({
  worktree_prepared: "worktree_prepared_at",
  session_bound: "session_bound_at",
  provider_bound: "provider_bound_at",
  ready: "ready_at"
});

import { startContractError } from "../contracts/projectSessionStartCommand.mjs";

// Only pure database state transitions live here. The central writer owns every command transaction.
class ProjectSessionStartupDatabase {
  constructor(store,{now,leaseOwner,leaseTtlMs=30000}) {
    if(isMainThread) throw new Error("Startup database commands require the central database Worker.");
    this.store=store; this.clock=()=>now; this.leaseOwner=leaseOwner; this.leaseTtlMs=leaseTtlMs;
  }

  readOperation(id) { return this.#operation(id); }
  readBinding(id) { return this.#binding(id); }
  allocate(input) { return this.#allocate(input); }
  assertActive(operation) { return this.#assertNotDeleting(this.#current(operation)); }
  verifiedSession(operation, session, allocation) { return this.#verifiedLogicalSession(this.#current(operation), session, allocation); }
  allocateBinding(operation, allocation) { return this.#allocateProviderBinding(this.#current(operation), allocation); }
  commitReady(operation, allocation) { return this.#commitReady(this.#current(operation), allocation); }
  takeLease(operation) { return this.#takeLease(operation); }
  readyView(operation, replay) { return this.#readyView(this.#operation(operation.startup_operation_id), replay); }
  recordWorktree(operation, allocation, effect) {
    const current=this.#current(operation); this.#assertNotDeleting(current);
    const normalized=normalizeAllocation(allocation,current);
    const result=this.#transition(current,"worktree_prepared",{allocation:normalized});
    this.resolveEffect(effect,{decision:"completed",worktreeId:normalized.worktreeId}); return result;
  }
  recordSession(operation, sessionId, allocation, effect) {
    const current=this.#current(operation); this.#assertNotDeleting(current);
    const session=this.store.getSession(sessionId);
    const logical=this.#verifiedLogicalSession(current,session,allocation);
    const result=this.#transition(current,"session_bound",{logicalSessionId:logical.logicalSessionId,legacySessionId:session.id});
    this.resolveEffect(effect,{sessionId}); return result;
  }
  recordProof(proof,effect) {
    const result=this.acceptProviderProof(proof);
    if(result.accepted) this.resolveEffect(effect,{providerBindingId:proof.providerBindingId});
    return result;
  }
  listActive(workerSessionId) { return this.store.selectAll("SELECT startup_operation_id FROM project_session_startup_operations WHERE worker_session_id=? AND state IN ('allocated','worktree_prepared','session_bound','provider_bound','compensating')",[workerSessionId]); }
  listRecoverable() { return this.store.selectAll(`SELECT startup_operation_id,lease_expires_at FROM project_session_startup_operations
    WHERE state='compensating' OR (idempotency_key NOT GLOB 'fork:*' AND state IN ('allocated','worktree_prepared','session_bound','provider_bound'))
    OR (state='ready' AND dispatch_initial_turn=1 AND initial_turn_state='pending')
    OR (state IN ('failed_manual_cleanup','failed_compensated') AND initial_turn_state<>'accepted'
        AND EXISTS (SELECT 1 FROM logical_sessions t WHERE t.logical_session_id=project_session_startup_operations.worker_session_id
          AND t.session_kind='worker' AND t.deleted_at IS NULL
          AND t.parent_logical_session_id IS NOT NULL AND t.creation_state='failed' AND COALESCE(t.deletion_status,'')='')
        AND NOT EXISTS (SELECT 1 FROM project_session_startup_operations newer WHERE newer.worker_session_id=project_session_startup_operations.worker_session_id AND newer.rowid>project_session_startup_operations.rowid))
    ORDER BY allocated_at`,[]); }
  #current(expected) {
    const current=this.#operation(expected?.startup_operation_id);
    if(!current || current.resource_version!==expected.resource_version || current.state!==expected.state)
      throw coded("START_READY_COMMIT_CONFLICT","Startup changed while an external operation was running.",409,true);
    return current;
  }
  pendingEffect(operation) {
    const pending=this.store.selectOne(`SELECT details_json FROM project_session_startup_audit claim WHERE startup_operation_id=? AND event='startup.effect_claimed' AND NOT EXISTS (SELECT 1 FROM project_session_startup_audit result WHERE result.startup_operation_id=claim.startup_operation_id AND result.event='startup.effect_resolved' AND json_extract(result.details_json,'$.claimId')=json_extract(claim.details_json,'$.claimId')) LIMIT 1`,[operation.startup_operation_id]);
    return pending ? JSON.parse(pending.details_json) : null;
  }
  reconcileAbandoned(operation,effect,allocation) {
    const current=this.#current(operation);
    const pending=this.pendingEffect(current);
    if(current.lease_owner!==this.leaseOwner || pending?.claimId!==effect.claimId || (pending.owner===this.leaseOwner && !(pending.attempt<current.attempt)))
      throw coded("START_READY_COMMIT_CONFLICT","Startup recovery ownership changed.",409,true);
    if(allocation && pending.phase==="prepare_worktree") {
      const tree=this.store.getGitWorktree(allocation.worktreeId);
      if(tree?.createdByStartupOperationId!==current.startup_operation_id || tree.repositoryId!==current.repository_id)
        throw coded("START_WORKTREE_COLLISION","Recovered workspace ownership changed.",409,false);
      return this.recordWorktree(current,allocation,pending);
    }
    this.resolveEffect(pending,{decision:"rejected",resourcesRetained:true});
    const error=coded("START_EFFECT_RESOURCES_RETAINED","启动操作中断，已保留原有资源供清理。",409,false);
    if(current.state==="ready"){
      this.recordKnownFailure(current,error);
      return this.#operation(current.startup_operation_id);
    }
    const compensating=this.beginCompensation(current,error);
    return this.completeCompensation(compensating,{status:"manual_required",completedSteps:[],
      failedStep:pending.phase,claimId:pending.claimId,resourcesRetained:true},error.code);
  }
  claimEffect(operation,phase) {
    const states={prepare_worktree:'allocated',create_session:'worktree_prepared',bind_provider:'session_bound',activate_provider:'provider_bound',dispatch_initial_turn:'ready',compensate_session:'compensating',compensate_worktree:'compensating'};
    const current=this.#current(operation);
    if(states[phase]!==current.state) throw coded("START_EFFECT_PHASE_INVALID","External operation does not match startup state.",409,false);
    if (phase === "create_session" && current.idempotency_key.startsWith("fork:")) {
      const worker = this.store.getWorkerSession(current.worker_session_id);
      if (!worker) throw coded("FORK_TARGET_CHANGED", "分支会话已移除。", 409, false);
      authorizeForkStartup(this.store, worker, this.#inputFor(current));
    }
    if(this.pendingEffect(current)) throw coded("START_EFFECT_PENDING","Startup effect is still pending.",409,true);
    if(!phase.startsWith('compensate_') && this.store.selectOne('SELECT 1 FROM child_reclamation_receipts WHERE worker_session_id=?',[current.worker_session_id]))
      throw coded('CHILD_RECLAMATION_ACTIVE','父会话已发起回收，启动已停止。',409,false);
    const effect={...(phase==='prepare_worktree'?{allocationIntentVersion:1}:{}),startupOperationId:current.startup_operation_id,phase,attempt:current.attempt,claimId:`startup-effect:${randomUUID()}`,owner:this.leaseOwner};
    this.#insertAudit(current,'startup.effect_claimed',current.resource_version,current.resource_version,effect);
    return effect;
  }
  resolveEffect(effect,evidence={}) {
    if(!effect) return;
    const row=this.store.selectOne(`SELECT details_json FROM project_session_startup_audit WHERE startup_operation_id=? AND event='startup.effect_claimed' AND json_extract(details_json,'$.claimId')=?`,[effect.startupOperationId,effect.claimId]);
    if(!row || JSON.parse(row.details_json).owner!==effect.owner) throw coded("START_EFFECT_CLAIM_INVALID","Startup effect claim does not match.",409,false);
    const operation=this.#operation(effect.startupOperationId);
    this.#insertAudit(operation,'startup.effect_resolved',operation.resource_version,operation.resource_version,{...effect,evidence});
  }
  recordActivation(operation,allocation,proof,effect) {
    operation=this.#current(operation);
    const binding=this.#binding(operation.startup_operation_id);
    const verified=this.#verifiedActivationProof(binding,proof,allocation);
    const now=this.clock(), nextVersion=operation.resource_version+1;
    if(!binding.activation_proof_json) {
      this.store.db.run(`UPDATE project_session_startup_bindings SET tool_contract_hash=?,instruction_sources_hash=?,activation_proof_json=?,resource_version=resource_version+1 WHERE provider_binding_id=? AND status='binding' AND activation_proof_json IS NULL`,[verified.toolContractHash,verified.instructionSourcesHash,canonicalJson(verified),binding.provider_binding_id]);
      requireSingleRowChange(this.store,"Provider activation proof lost its binding claim.");
    }
    this.store.db.run(`UPDATE project_session_startup_operations SET resource_version=?,initial_turn_error_code=NULL,updated_at=? WHERE startup_operation_id=? AND state='provider_bound' AND resource_version=?`,[nextVersion,now,operation.startup_operation_id,operation.resource_version]);
    requireSingleRowChange(this.store,"Provider activation proof lost its startup claim.");
    this.#insertAudit(operation,'startup.provider_activated',operation.resource_version,nextVersion,{toolContractHash:verified.toolContractHash,instructionSourcesHash:verified.instructionSourcesHash,initialTurnAccepted:operation.initial_turn_state==="accepted"});
    this.resolveEffect(effect,{providerResourceId:verified.providerResourceId});
    return this.#operation(operation.startup_operation_id);
  }
  recordInitialTurn(operation,effect) {
    operation=this.#current(operation);
    this.store.db.run(`UPDATE project_session_startup_operations SET initial_turn_state='accepted',initial_turn_error_code=NULL,resource_version=resource_version+1,updated_at=? WHERE startup_operation_id=? AND state='ready' AND resource_version=?`,[this.clock(),operation.startup_operation_id,operation.resource_version]);
    requireSingleRowChange(this.store,"Initial Turn receipt lost its startup claim.");
    this.resolveEffect(effect,{accepted:true});
    return this.#operation(operation.startup_operation_id);
  }
  recordKnownFailure(operation,error,effect=null) {
    operation=this.#current(operation);
    if(operation.state==='provider_bound') this.#recordInitialTurnFailure(operation,error);
    else if(operation.state==='ready') {
      this.store.db.run(`UPDATE project_session_startup_operations SET initial_turn_state='failed',initial_turn_error_code='START_INITIAL_TURN_FAILED',resource_version=resource_version+1,updated_at=? WHERE startup_operation_id=? AND state='ready' AND resource_version=?`,[this.clock(),operation.startup_operation_id,operation.resource_version]);
      requireSingleRowChange(this.store,"Initial Turn failure lost its startup claim.");
      this.#audit(operation.startup_operation_id,'startup.initial_turn_dispatch_failed',{errorCode:error.code});
    }
    this.resolveEffect(effect,{rejected:true,code:error.code});
  }
  beginCompensation(operation,error) {
    operation=this.#current(operation);
    if(operation.state==='ready'||TERMINAL_FAILURE_STATES.has(operation.state)) return null;
    if(this.pendingEffect(operation)) throw coded("START_EFFECT_PENDING","Startup effect is still pending.",409,true);
    const now=this.clock();
    if(operation.state!=='compensating') {
      this.store.db.run(`UPDATE project_session_startup_operations SET state='compensating',error_code=?,error_message_redacted=?,error_retryable=?,error_stage=?,compensation_state='pending',resource_version=resource_version+1,lease_expires_at=?,updated_at=? WHERE startup_operation_id=? AND resource_version=? AND state IN ('allocated','worktree_prepared','session_bound','provider_bound')`,[stableErrorCode(error),safeSummary(error.message),error.retryable===true||error.statusCode>=500?1:0,error.stage??phaseForState(operation.state),expiresAt(now,this.leaseTtlMs),now,operation.startup_operation_id,operation.resource_version]);
      requireSingleRowChange(this.store,"Startup compensation lost its claim.");
      this.#insertAudit(operation,'startup.failed',operation.resource_version,operation.resource_version+1,{errorCode:error.code,causeCode:error.causeCode??null});
    }
    return this.#operation(operation.startup_operation_id);
  }
  releaseCompensationSession(operation) {
    operation=this.#current(operation);
    if(operation.state!=='compensating') throw coded('START_EFFECT_PHASE_INVALID','Startup is not compensating.',409,false);
    const binding=this.#binding(operation.startup_operation_id);
    if(binding) this.store.db.run(`UPDATE project_session_startup_bindings SET status='failed',failure_code=?,retired_at=?,resource_version=resource_version+1 WHERE provider_binding_id=? AND status<>'ready'`,[operation.error_code,this.clock(),binding.provider_binding_id]);
    this.store.db.run(`UPDATE project_session_startup_operations SET logical_session_id=NULL,legacy_session_id=NULL,updated_at=? WHERE startup_operation_id=? AND state='compensating'`,[this.clock(),operation.startup_operation_id]);
    return {binding,operation};
  }
  completeCompensation(operation,result,errorCode) {
    const latest=this.#operation(operation.startup_operation_id);
    if(latest.state!=='compensating') throw coded('START_READY_COMMIT_CONFLICT','Startup compensation no longer owns the operation.',409,false);
    const now=this.clock(),nextVersion=latest.resource_version+1;
    const manualRequired=result.status==='manual_required';
    this.store.db.run(`UPDATE project_session_startup_operations SET state=?,error_code=?,compensation_state=?,compensation_result_json=?,failed_at=?,resource_version=?,lease_owner=NULL,lease_expires_at=NULL,updated_at=? WHERE startup_operation_id=? AND state='compensating' AND resource_version=?`,[manualRequired?'failed_manual_cleanup':'failed_compensated',errorCode,result.status,canonicalJson(result),now,nextVersion,now,operation.startup_operation_id,latest.resource_version]);
    requireSingleRowChange(this.store,"Startup compensation result lost its claim.");
    // The placeholder is the worker's own projection. Keep it and its Role
    // for retry. A concurrent lifecycle change must survive compensation.
    this.store.db.run(`UPDATE logical_sessions SET creation_error_code=?, creation_state='failed', updated_at=?
      WHERE logical_session_id=? AND session_kind='worker' AND project_id=? AND legacy_session_id=?
        AND creation_state='pending' AND lifecycle_state='todo' AND deleted_at IS NULL`,
      [errorCode, now, latest.worker_session_id, latest.project_id, latest.reserved_session_id]);
    failReservedSession(this.store, latest.reserved_session_id, errorCode);
    this.#insertAudit(latest,manualRequired?'startup.compensation_failed':'startup.compensation_completed',latest.resource_version,nextVersion,result);
    return this.#operation(operation.startup_operation_id);
  }
  #assertNotDeleting(operation) {
    const task = this.store.getWorkerSession(operation.worker_session_id);
    if (!task || task.deletion_status === "deleting" || childReclamationActive(this.store, operation.worker_session_id)) throw coded("START_CANCELLED_FOR_DELETION", "启动已因删除任务而中断。", 409, false);
  }

  getReceipt({ startupOperationId, workerSessionId = null } = {}) {
    const operation = this.#operation(requiredText(startupOperationId, "startupOperationId"));
    if (!operation || (workerSessionId && operation.worker_session_id !== workerSessionId)) {
      throw coded("START_REFERENCE_INVALID", "Startup operation was not found in the requested Task.", 404, false);
    }
    if (operation.state === "ready") return this.#publishedReadyView(operation);
    if (TERMINAL_FAILURE_STATES.has(operation.state)) return this.#failureView(operation);
    return this.#pendingView(operation);
  }

  getSessionBinding(logicalSessionId) {
    const id = requiredText(logicalSessionId, "logicalSessionId");
    if (!id.startsWith("session:") && !id.startsWith("logical:")) {
      throw coded("START_REFERENCE_INVALID", "logicalSessionId must use the session: namespace.", 400, false);
    }
    const operation = this.store.selectOne(
      `SELECT op.* FROM project_session_startup_operations op
       JOIN project_session_startup_bindings binding
         ON binding.startup_operation_id=op.startup_operation_id
       WHERE binding.logical_session_id=? AND binding.status='ready'
       ORDER BY binding.binding_generation DESC LIMIT 1`,
      [id]
    );
    if (!operation) throw coded("START_REFERENCE_INVALID", "No ready startup binding exists for this logical Session.", 404, false);
    return this.#publishedReadyView(operation);
  }

  #publishedReadyView(operation) {
    const ready = this.#readyView(operation, true);
    // Published workers remain usable after erasure of the fork source. A
    // migrated worker can also have distinct public and logical identifiers.
    if (operation.idempotency_key.startsWith("fork:") && ready.task?.creation_state !== "ready") {
      throw coded("FORK_NOT_READY", "分支历史尚未提交。", 409, false);
    }
    return ready;
  }

  acceptProviderProof(proof) {
    const providerBindingId = requiredText(proof?.providerBindingId, "providerBindingId");
    const binding = this.store.selectOne(
      "SELECT * FROM project_session_startup_bindings WHERE provider_binding_id=?",
      [providerBindingId]
    );
    if (!binding) throw coded("START_REFERENCE_INVALID", "Provider binding is not registered.", 404, false);
    const generation = positiveInteger(proof.bindingGeneration, "bindingGeneration");
    if (generation < binding.binding_generation) {
      this.#audit(binding.startup_operation_id, "startup.provider_receipt_rejected_stale_generation", {
        bindingGeneration: generation,
        currentGeneration: binding.binding_generation
      });
      return { accepted: false, code: "START_PROVIDER_GENERATION_STALE" };
    }
    if (generation > binding.binding_generation) {
      this.#audit(binding.startup_operation_id, "startup.provider_receipt_rejected_future_generation", {
        bindingGeneration: generation,
        currentGeneration: binding.binding_generation
      });
      return { refusal: { code: "START_PROVIDER_GENERATION_INVALID", message: "Provider returned an unknown future binding generation.", statusCode: 409, retryable: false } };
    }
    const cwd = canonicalPath(proof.canonicalWorkingDirectory);
    if (cwd !== binding.canonical_worktree_path) {
      throw coded("START_PROVIDER_CWD_MISMATCH", "Provider working-directory proof does not match the verified Worktree.", 409, true);
    }
    if (proof.trustedContextHash !== binding.provider_context_hash) {
      throw coded("START_PROVIDER_CONTEXT_MISMATCH", "Provider trusted-context proof does not match the authoritative snapshot.", 409, true);
    }
    const operation = this.#operation(binding.startup_operation_id);
    if (!operation || operation.binding_generation !== generation
      || operation.provider_binding_id !== providerBindingId) {
      throw coded("START_PROVIDER_GENERATION_STALE", "Provider receipt no longer targets the current startup generation.", 409, false);
    }
    this.#transition(operation, "provider_bound", {
      bindingUpdate: {
        provider_resource_id: requiredText(proof.providerResourceId, "providerResourceId"),
        provider_cwd_proof: cwd
      }
    });
    return { accepted: true, operation: this.#operation(operation.startup_operation_id) };
  }

  verifyReceipt(receipt) {
    return verifyStartupReceipt(receipt);
  }

  #allocate(input) {
    const command = decodeProjectSessionStartCommand(input);
    const { workerSessionId, assigneeAgentId, idempotencyKey, sourceSessionId } = command;
    const task = this.store.getWorkerSession(workerSessionId);
    if (!task) throw coded("START_REFERENCE_INVALID", "Task was not found.", 404, false);
    const projectId = namespaced(task.project_id, "project:", "projectId");
    const repositoryId = namespaced(
      this.store.getWorkerSessionWorkspaceContext(task)?.repository?.id,
      "repository:",
      "repositoryId"
    );
    const providerId = command.providerId;
    const dispatchInitialTurn = command.dispatchInitialTurn !== false;
    const initialPrompt = optionalText(command.initialPrompt);
    const normalized = {
      sourceSessionId,
      projectId,
      workerSessionId,
      assigneeAgentId,

      providerId,
      repositoryId,
      title: optionalText(command.title),
      ...(command.model ? { model: command.model } : {}),
      ...(command.reasoningLevel ? { reasoningLevel: command.reasoningLevel } : {}),
      ...(command.serviceTier ? { serviceTier: command.serviceTier } : {}),
      ...(command.permissions && { permissions: command.permissions }),
      ...(initialPrompt ? { initialPromptHash: sha256(initialPrompt) } : {}),
      // Preserve the pre-policy fingerprint for the default behavior so
      // startup idempotency remains compatible across upgrades.
      ...(dispatchInitialTurn ? {} : { dispatchInitialTurn: false })
    };
    const permissions = command.permissions ? canonicalJson(command.permissions) : null;
    const fingerprint = sha256(canonicalJson(normalized));
    const operationId = `startup:${sha256(`${workerSessionId}\0${idempotencyKey}`).slice(0, 32)}`;
    let result;
    this.store.runInTransaction(() => {
      const currentTask = this.store.getWorkerSession(workerSessionId);
      if (!currentTask || currentTask.deletion_status === "deleted") {
        throw coded("START_REFERENCE_INVALID", "Task was not found.", 404, false);
      }
      if (["deleting", "delete_failed"].includes(currentTask.deletion_status)) {
        throw coded(
          "START_TASK_DELETION_IN_PROGRESS",
          currentTask.deletion_status === "deleting"
            ? "Task deletion is in progress. A new Session cannot be started."
            : "Task deletion previously failed. Retry or resolve deletion before starting a Session.",
          409,
          false
        );
      }
      const existing = this.store.selectOne(
        "SELECT * FROM project_session_startup_operations WHERE worker_session_id=? AND idempotency_key=?",
        [workerSessionId, idempotencyKey]
      );
      if (existing) {
        const sameRequest = existing.project_id === projectId && existing.repository_id === repositoryId
          && existing.source_session_id === sourceSessionId && existing.assignee_agent_id === assigneeAgentId
          && existing.provider_id === providerId && existing.requested_title === normalized.title
          && existing.requested_model === (command.model ?? null)
          && existing.requested_reasoning_level === (command.reasoningLevel ?? null)
          && existing.requested_service_tier === (command.serviceTier ?? null)
          && existing.requested_permissions_json === permissions
          && existing.initial_prompt === initialPrompt && (existing.dispatch_initial_turn !== 0) === dispatchInitialTurn;
        if (!sameRequest) {
          throw coded("START_IDEMPOTENCY_CONFLICT", "The startup idempotency key is already associated with different input.", 409, false);
        }
        if (idempotencyKey.startsWith("fork:")) authorizeStartupDatabase(this.store, command);
        result = existing;
        return;
      }
      authorizeStartupDatabase(this.store, command);
      const existingSession = currentTask.legacy_session_id && this.store.getSession(currentTask.legacy_session_id);
      const readyStartup = this.store.selectOne(
        `SELECT legacy_session_id FROM project_session_startup_operations
         WHERE worker_session_id=? AND state='ready' LIMIT 1`,
        [workerSessionId]
      );
      if ((existingSession && !existingSession.awaitingStartupBinding) || currentTask.active_thread_id || readyStartup) {
        throw coded(
          "START_TASK_SESSION_ALREADY_EXISTS",
          "Task already has an active Worker Session.",
          409,
          false,
          { sessionId: existingSession?.id ?? readyStartup?.legacy_session_id }
        );
      }
      const active = this.store.selectOne(
        `SELECT startup_operation_id FROM project_session_startup_operations
         WHERE worker_session_id=? AND state IN ('allocated','worktree_prepared','session_bound','provider_bound','compensating') LIMIT 1`,
        [workerSessionId]
      );
      if (active) {
        throw coded("START_ALREADY_IN_PROGRESS", "Another startup operation already owns this Task.", 409, true, {
          startupOperationId: active.startup_operation_id
        });
      }
      const now = this.clock();
      const maintenance = this.store.selectOne("SELECT state FROM project_git_bindings WHERE project_id=?", [projectId]);
      if (maintenance && maintenance.state !== "ready")
        throw coded("PROJECT_BUSY", "项目维护分支尚不可用，请检查分支或等待更换完成。", 409, true);
      const correlationId = `startup-correlation:${randomUUID()}`;
      this.store.db.run(
        startupAllocationSql,
        [operationId, projectId, workerSessionId, assigneeAgentId, providerId,
          repositoryId, sourceSessionId, idempotencyKey, fingerprint,
          normalized.title, command.model ?? null, command.reasoningLevel ?? null, command.serviceTier ?? null, permissions,
          initialPrompt, dispatchInitialTurn ? 1 : 0, this.leaseOwner,
          expiresAt(now, this.leaseTtlMs), correlationId, now, now]
      );
      result = this.store.selectOne(
        "SELECT * FROM project_session_startup_operations WHERE startup_operation_id=?", [operationId]
      );
      const reserved = reserveStartupSession(this.store, { task: currentTask, projectId, agentId: assigneeAgentId,
        providerId, title: normalized.title });
      this.store.db.run("UPDATE project_session_startup_operations SET reserved_session_id=? WHERE startup_operation_id=?",
        [reserved, operationId]);
      result.reserved_session_id = reserved;
      this.#insertAudit(result, "startup.allocated", null, 1, {});
    });
    this.store.scheduleSave();
    return result;
  }

  #verifiedLogicalSession(operation, session, allocation) {
    if (!session?.id) throw coded("START_SESSION_BIND_FAILED", "Provider returned no persisted Session.", 409, true);
    const persisted = this.store.getSession(session.id);
    const logical = this.store.getLogicalSessionByLegacySessionId(session.id);
    const boundCwd = logical?.activeBinding?.boundCwd ? canonicalPath(logical.activeBinding.boundCwd) : null;
    if (!persisted || persisted.projectId !== operation.project_id
      || persisted.workerSessionId !== operation.worker_session_id || persisted.sessionKind !== "worker"
      || persisted.id !== operation.reserved_session_id || persisted.agentId !== operation.assignee_agent_id
      || persisted.awaitingStartupBinding || logical?.logicalSessionId !== operation.worker_session_id
      || logical.projectId !== operation.project_id || logical.legacySessionId !== session.id
      || logical.activeBinding?.state !== "active" || logical.activeBinding.providerId !== operation.provider_id
      || logical.activeBinding.routingVersion !== logical.routingVersion
      || boundCwd !== allocation.canonicalWorktreePath) {
      throw coded("START_SESSION_BIND_FAILED", "Persisted logical Session does not match the authoritative TaskSession/Worktree identity.", 409, true);
    }
    return logical;
  }

  #allocateProviderBinding(operation, allocation) {
    let binding;
    this.store.runInTransaction(() => {
      const current = this.#operation(operation.startup_operation_id);
      if (current.resource_version !== operation.resource_version || current.state !== "session_bound") {
        throw coded("START_READY_COMMIT_CONFLICT", "Startup state changed while allocating Provider binding.", 409, true);
      }
      const generation = Number(this.store.selectOne(
        "SELECT MAX(binding_generation) AS generation FROM project_session_startup_bindings WHERE logical_session_id=?",
        [operation.logical_session_id]
      )?.generation ?? 0) + 1;
      const providerBindingId = `startup-binding:${sha256(`${operation.startup_operation_id}\0${generation}`).slice(0, 32)}`;
      const trustedContext = this.#trustedSnapshot({ ...operation, binding_generation: generation, provider_binding_id: providerBindingId }, allocation);
      const contextHash = sha256(canonicalJson(trustedContext));
      const now = this.clock();
      this.store.db.run(
        `INSERT INTO project_session_startup_bindings (
          provider_binding_id, startup_operation_id, project_id, worker_session_id, logical_session_id,
          repository_id, worktree_id, canonical_worktree_path, head_kind, branch,
          detached_commit_oid, base_ref, source_commit_oid, source_tree_oid,
          repository_inventory_version, workspace_resource_version, binding_generation, status,
          provider_id, provider_context_hash, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'binding', ?, ?, ?)`,
        [providerBindingId, operation.startup_operation_id, operation.project_id, operation.worker_session_id,
          operation.logical_session_id, allocation.repositoryId, allocation.worktreeId,
          allocation.canonicalWorktreePath, allocation.headIdentity.kind,
          allocation.headIdentity.kind === "branch" ? allocation.headIdentity.branch : null,
          allocation.headIdentity.kind === "detached" ? allocation.headIdentity.commitOid : null,
          allocation.baseRef, allocation.sourceCommitOid, allocation.sourceTreeOid,
          allocation.repositoryInventoryVersion, allocation.workspaceResourceVersion, generation,
          operation.provider_id, contextHash, now]
      );
      this.store.db.run(
        `UPDATE project_session_startup_operations SET provider_binding_id=?, binding_generation=?,
         resource_version=resource_version+1, lease_expires_at=?, updated_at=?
         WHERE startup_operation_id=? AND resource_version=? AND state='session_bound'`,
        [providerBindingId, generation, expiresAt(now, this.leaseTtlMs), now,
          operation.startup_operation_id, operation.resource_version]
      );
      requireSingleRowChange(this.store, "Startup generation allocation lost its CAS claim.");
      binding = this.#binding(operation.startup_operation_id);
    });
    this.store.scheduleSave();
    return binding;
  }

  #providerBindingInput(operation, binding, allocation) {
    const currentOperation = {
      ...operation,
      provider_binding_id: binding.provider_binding_id,
      binding_generation: binding.binding_generation
    };
    const trustedContext = this.#trustedSnapshot(currentOperation, allocation);
    if (sha256(canonicalJson(trustedContext)) !== binding.provider_context_hash) {
      throw coded("START_PROVIDER_CONTEXT_MISMATCH", "Stored Provider context hash does not match the current startup identity.", 409, false);
    }
    return {
      providerId: binding.provider_id,
      logicalSessionId: operation.logical_session_id,
      legacySessionId: operation.legacy_session_id,
      providerBindingId: binding.provider_binding_id,
      bindingGeneration: binding.binding_generation,
      workingDirectory: allocation.canonicalWorktreePath,
      trustedContext,
      trustedContextHash: binding.provider_context_hash,
      idempotencyKey: `${operation.idempotency_key}:provider-binding`
    };
  }

  #trustedSnapshot(operation, allocation) {
    return {
      schemaVersion: 2,
      startupOperationId: operation.startup_operation_id,
      projectId: operation.project_id,
      workerSessionId: operation.worker_session_id,
      logicalSessionId: operation.worker_session_id,
      repositoryId: allocation.repositoryId,
      worktreeId: allocation.worktreeId,
      canonicalWorktreePath: allocation.canonicalWorktreePath,
      headIdentity: allocation.headIdentity,
      providerBindingId: operation.provider_binding_id ?? null,
      bindingGeneration: operation.binding_generation ?? null,
      sourceCommitOid: allocation.sourceCommitOid,
      sourceTreeOid: allocation.sourceTreeOid,
      repositoryInventoryVersion: allocation.repositoryInventoryVersion
    };
  }

  #verifiedActivationProof(binding, proof, allocation) {
    if (!proof || typeof proof !== "object" || Array.isArray(proof)
      || requiredText(proof.providerResourceId, "providerResourceId") !== binding.provider_resource_id
      || canonicalPath(proof.canonicalWorkingDirectory) !== allocation.canonicalWorktreePath) {
      throw coded("START_PROVIDER_BINDING_FAILED", "Provider activation did not prove the bound Session working directory.", 409, true);
    }
    const toolContractHash = proof.toolContractHash == null ? null : sha256Text(proof.toolContractHash, "toolContractHash");
    const instructionSourcesHash = sha256Text(proof.instructionSourcesHash, "instructionSourcesHash");
    return {
      providerResourceId: binding.provider_resource_id,
      canonicalWorkingDirectory: allocation.canonicalWorktreePath,
      toolContractHash,
      instructionSourcesHash
    };
  }

  #commitReady(operation, allocation) {
    const binding = this.#binding(operation.startup_operation_id);
    const session = this.store.getSession(operation.legacy_session_id);
    const logical = this.#verifiedLogicalSession(operation, session, allocation);
    const task = this.store.getWorkerSession(operation.worker_session_id);
    const inventory = this.store.getGitWorktree(allocation.worktreeId);
    if (!task || task.project_id !== operation.project_id
      || task.role_id !== operation.assignee_agent_id || task.legacy_session_id !== session.id
      || this.store.getWorkerSessionWorkspaceContext(task)?.repository?.id !== allocation.repositoryId
      || !inventory || inventory.repositoryId !== allocation.repositoryId
      || canonicalPath(inventory.canonicalPath || inventory.path) !== allocation.canonicalWorktreePath
      || binding.status !== "binding" || binding.binding_generation !== operation.binding_generation
      || !binding.provider_resource_id
      || binding.provider_cwd_proof !== allocation.canonicalWorktreePath
      || !binding.instruction_sources_hash || !binding.activation_proof_json) {
      throw coded("START_READY_COMMIT_CONFLICT", "Authoritative identity changed before ready commit.", 409, true);
    }
    const forkRequestId = authorizeForkStartup(this.store, task, this.#inputFor(operation), { allocation, session, binding: logical.activeBinding });
    const now = this.clock();
    const nextVersion = operation.resource_version + 1;
    const compensation = compensationFor(operation);
    const unsigned = {
      schemaVersion: 2,
      status: "ready",
      startupOperationId: operation.startup_operation_id,
      projectId: operation.project_id,
      workerSessionId: operation.worker_session_id,
      logicalSessionId: logical.logicalSessionId,
      repositoryId: allocation.repositoryId,
      worktreeId: allocation.worktreeId,
      canonicalWorktreePath: allocation.canonicalWorktreePath,
      headIdentity: allocation.headIdentity,
      providerBindingId: binding.provider_binding_id,
      bindingGeneration: binding.binding_generation,
      sourceCommitOid: allocation.sourceCommitOid,
      sourceTreeOid: allocation.sourceTreeOid,
      baseRef: allocation.baseRef,
      repositoryInventoryVersion: allocation.repositoryInventoryVersion,
      workspaceResourceVersion: allocation.workspaceResourceVersion,
      resourceVersion: nextVersion,
      providerContextHash: binding.provider_context_hash,
      toolContractHash: binding.tool_contract_hash,
      instructionSourcesHash: binding.instruction_sources_hash,
      phaseTimestamps: {
        allocatedAt: operation.allocated_at,
        worktreePreparedAt: operation.worktree_prepared_at,
        sessionBoundAt: operation.session_bound_at,
        providerBoundAt: operation.provider_bound_at,
        readyAt: now
      },
      compensation,
      error: null
    };
    const receipt = { ...unsigned, receiptHash: sha256(canonicalJson(unsigned)) };
    this.store.runInTransaction(() => {
      const current = this.#operation(operation.startup_operation_id);
      if (current.resource_version !== operation.resource_version || current.state !== "provider_bound") {
        throw coded("START_READY_COMMIT_CONFLICT", "Startup state changed before ready receipt commit.", 409, true);
      }
      this.store.db.run(
        `INSERT INTO project_session_startup_receipts (
          startup_operation_id, provider_binding_id, binding_generation, receipt_schema_version,
          receipt_hash, receipt_json, created_at, resource_version
        ) VALUES (?, ?, ?, 2, ?, ?, ?, ?)`,
        [operation.startup_operation_id, binding.provider_binding_id, binding.binding_generation,
          receipt.receiptHash, canonicalJson(receipt), now, nextVersion]
      );
      this.store.db.run(
        `UPDATE project_session_startup_bindings SET status='ready', ready_at=?,
         resource_version=resource_version+1 WHERE provider_binding_id=? AND status='binding'`,
        [now, binding.provider_binding_id]
      );
      requireSingleRowChange(this.store, "Provider binding changed before ready commit.");
      this.store.db.run(
        `UPDATE project_session_startup_operations SET state='ready', ready_at=?, resource_version=?,
         lease_owner=NULL, lease_expires_at=NULL, updated_at=?
         WHERE startup_operation_id=? AND resource_version=? AND state='provider_bound'`,
        [now, nextVersion, now, operation.startup_operation_id, operation.resource_version]
      );
      requireSingleRowChange(this.store, "Startup operation changed before ready commit.");
      // A fork can resume from this receipt, but only its history commit publishes the worker.
      if (forkRequestId) {
        // Pin the exact runtime route with the receipt, even if this reply is lost
        // before the first history page. The startup binding has a different ID.
        this.store.db.run(`UPDATE session_fork_operations SET state='finalizing',
          input_json=json_set(input_json,'$.targetBindingId',?,'$.targetRoutingVersion',?)
          WHERE request_id=? AND target_session_id=? AND state='creating'`,
          [logical.activeBinding.bindingId, logical.routingVersion, forkRequestId, operation.worker_session_id]);
        requireSingleRowChange(this.store, "Fork target changed before ready commit.");
      } else publishStartupWorker(this.store, {
        workerSessionId: operation.worker_session_id, sessionId: session.id, projectId: operation.project_id,
        agentId: operation.assignee_agent_id, now, running: operation.initial_turn_state === "accepted"
      });
      this.store.bindWorkerSessionDeliveryWorktree?.({ workerSessionId:operation.worker_session_id,repositoryId:allocation.repositoryId,
        worktreeId:allocation.worktreeId,startupOperationId:operation.startup_operation_id,baseContext:allocation.baseContext ?? null });
      this.#insertAudit(operation, "startup.ready", operation.resource_version, nextVersion, {
        receiptHash: receipt.receiptHash,
        bindingGeneration: binding.binding_generation
      });
    });
    this.store.scheduleSave();
    return { ...this.#readyView(this.#operation(operation.startup_operation_id), false),
      activeProviderBindingId: logical.activeBinding?.bindingId };
  }

  #transition(operation, state, details = {}) {
    const allowed = {
      allocated: "worktree_prepared",
      worktree_prepared: "session_bound",
      session_bound: "provider_bound"
    };
    if (allowed[operation.state] !== state) {
      throw coded("START_READY_COMMIT_CONFLICT", `Illegal startup transition ${operation.state} -> ${state}.`, 409, true);
    }
    const now = this.clock();
    const nextVersion = operation.resource_version + 1;
    const timestampColumn = PHASE_TIMESTAMP[state];
    this.store.runInTransaction(() => {
      const current = this.#operation(operation.startup_operation_id);
      if (current.state !== operation.state || current.resource_version !== operation.resource_version) {
        throw coded("START_READY_COMMIT_CONFLICT", "Startup resource version changed.", 409, true);
      }
      if (details.allocation) {
        this.store.db.run(
          `UPDATE project_session_startup_operations SET state=?, worktree_id=?, allocation_json=?,
           ${timestampColumn}=?, resource_version=?, lease_expires_at=?, updated_at=?
           WHERE startup_operation_id=? AND state=? AND resource_version=?`,
          [state, details.allocation.worktreeId, canonicalJson(details.allocation), now, nextVersion,
            expiresAt(now, this.leaseTtlMs), now, operation.startup_operation_id, operation.state,
          operation.resource_version]
        );
        requireSingleRowChange(this.store, "Startup allocation transition lost its CAS claim.");
      } else if (details.logicalSessionId) {
        this.store.db.run(
          `UPDATE project_session_startup_operations SET state=?, logical_session_id=?, legacy_session_id=?,
           ${timestampColumn}=?, resource_version=?, lease_expires_at=?, updated_at=?
           WHERE startup_operation_id=? AND state=? AND resource_version=?`,
          [state, details.logicalSessionId, details.legacySessionId, now, nextVersion,
            expiresAt(now, this.leaseTtlMs), now, operation.startup_operation_id, operation.state,
          operation.resource_version]
        );
        requireSingleRowChange(this.store, "Startup Session transition lost its CAS claim.");
      } else {
        const binding = details.bindingUpdate;
        this.store.db.run(
          `UPDATE project_session_startup_bindings SET provider_resource_id=?, provider_cwd_proof=?,
           resource_version=resource_version+1 WHERE provider_binding_id=? AND status='binding'`,
          [binding.provider_resource_id, binding.provider_cwd_proof, operation.provider_binding_id]
        );
        requireSingleRowChange(this.store, "Provider binding proof no longer targets an active binding.");
        this.store.db.run(
          `UPDATE project_session_startup_operations SET state=?, ${timestampColumn}=?, resource_version=?,
           lease_expires_at=?, updated_at=? WHERE startup_operation_id=? AND state=? AND resource_version=?`,
          [state, now, nextVersion, expiresAt(now, this.leaseTtlMs), now,
            operation.startup_operation_id, operation.state, operation.resource_version]
        );
        requireSingleRowChange(this.store, "Startup Provider transition lost its CAS claim.");
      }
      this.#insertAudit(operation, `startup.${state}`, operation.resource_version, nextVersion, details);
    });
    this.store.scheduleSave();
    return this.#operation(operation.startup_operation_id);
  }

  #recordInitialTurnFailure(operation, error) {
    const now = this.clock();
    const nextVersion = operation.resource_version + 1;
    this.store.runInTransaction(() => {
      this.store.db.run(
        `UPDATE project_session_startup_operations SET initial_turn_state='failed',
         initial_turn_error_code='START_INITIAL_TURN_FAILED', error_code='START_INITIAL_TURN_FAILED',
         error_stage='initial_turn', error_message_redacted=?, error_retryable=1,
         resource_version=?, lease_owner=NULL, lease_expires_at=NULL, updated_at=?
         WHERE startup_operation_id=? AND state='provider_bound' AND resource_version=?`,
        [safeSummary(error?.message), nextVersion, now,
          operation.startup_operation_id, operation.resource_version]
      );
      requireSingleRowChange(this.store, "Initial Turn failure lost its startup claim.");
      this.#insertAudit(operation, "startup.initial_turn_dispatch_failed",
        operation.resource_version, nextVersion, { errorCode: "START_INITIAL_TURN_FAILED" });
    });
    this.store.scheduleSave();
  }

  #takeLease(operation) {
    const now = this.clock();
    let taken = false;
    this.store.runInTransaction(() => {
      const current = this.#operation(operation.startup_operation_id);
      if (!current || !ACTIVE_STATES.has(current.state)) return;
      if (current.lease_expires_at && current.lease_expires_at > now && current.lease_owner !== this.leaseOwner) return;
      this.store.db.run(
        `UPDATE project_session_startup_operations SET lease_owner=?, lease_expires_at=?, attempt=attempt+1,
         resource_version=resource_version+1, updated_at=? WHERE startup_operation_id=? AND resource_version=?`,
        [this.leaseOwner, expiresAt(now, this.leaseTtlMs), now,
          current.startup_operation_id, current.resource_version]
      );
      taken = true;
      if (current.lease_owner && current.lease_owner !== this.leaseOwner) {
        this.#insertAudit(current, "startup.lease_taken_over", current.resource_version, current.resource_version + 1, {
          previousLeaseOwner: current.lease_owner
        });
      }
    });
    if (taken) this.store.scheduleSave();
    return taken;
  }

  #leaseOwned(operation) {
    return operation.lease_owner === this.leaseOwner && (!operation.lease_expires_at || operation.lease_expires_at > this.clock());
  }

  #readyView(operation, idempotentReplay) {
    const row = this.store.selectOne(
      `SELECT r.receipt_json, r.receipt_hash FROM project_session_startup_receipts r
       JOIN project_session_startup_bindings b ON b.startup_operation_id=r.startup_operation_id
         AND b.provider_binding_id=r.provider_binding_id AND b.binding_generation=r.binding_generation
       JOIN logical_sessions l ON l.logical_session_id=b.logical_session_id AND l.session_kind='worker'
         AND l.logical_session_id=b.worker_session_id AND l.project_id=b.project_id AND l.deleted_at IS NULL
       JOIN provider_thread_bindings p ON p.logical_session_id=l.logical_session_id AND p.provider_thread_id=l.active_thread_id
         AND p.state='active' AND p.routing_version=l.routing_version AND p.provider_session_id IS NOT NULL
       WHERE r.startup_operation_id=? AND b.status='ready' AND b.retired_at IS NULL
         AND b.provider_binding_id=? AND l.logical_session_id=? AND l.legacy_session_id=?`,
      [operation.startup_operation_id, operation.provider_binding_id, operation.worker_session_id, operation.legacy_session_id]
    );
    if (!row) throw coded("START_READY_COMMIT_CONFLICT", "Startup receipt or active binding is missing.", 409, false);
    const receipt = parseJson(row.receipt_json, null);
    if (!this.verifyReceipt(receipt) || receipt.receiptHash !== row.receipt_hash
        || receipt.startupOperationId !== operation.startup_operation_id || receipt.providerBindingId !== operation.provider_binding_id
        || receipt.bindingGeneration !== operation.binding_generation || receipt.worktreeId !== operation.worktree_id
        || startupReceiptWorkerId(receipt) !== operation.worker_session_id || receipt.logicalSessionId !== operation.worker_session_id
        || receipt.projectId !== operation.project_id) {
      throw coded("START_READY_COMMIT_CONFLICT", "Persisted startup receipt does not match the operation.", 409, false);
    }
    const session = this.store.getSession(operation.legacy_session_id);
    if (!session || session.awaitingStartupBinding || session.workerSessionId !== operation.worker_session_id) {
      throw coded("START_SESSION_BIND_FAILED", "The startup projection is no longer bound.", 409, false);
    }
    return {
      status: "ready",
      idempotentReplay,
      receipt,
      operation: this.#operationView(operation),
      session,
      task: this.store.getWorkerSession(operation.worker_session_id)
    };
  }

  #pendingView(operation) {
    const effect=this.pendingEffect(operation);
    return {
      status: "pending",
      startupOperationId: operation.startup_operation_id,
      phase: operation.state,
      resourceVersion: operation.resource_version,
      retryAfterMilliseconds: 250,
      reason:effect?"awaiting_effect_receipt":"startup_in_progress",error:null
    };
  }

  #failureView(operation) {
    const compensation = jsonObject(operation.compensation_result_json) ?? {
      status: operation.compensation_state ?? "pending", completedSteps: [], failedStep: null
    };
    return {
      status: "failed",
      startupOperationId: operation.startup_operation_id,
      phase: operation.state,
      resourceVersion: operation.resource_version,
      error: {
        code: operation.error_code ?? "START_FAILED",
        stage: operation.error_stage ?? phaseForState(operation.state),
        retryable: Boolean(operation.error_retryable),
        correlationId: operation.correlation_id,
        message: operation.error_message_redacted ?? "Project Session startup failed."
      },
      compensation
    };
  }

  #operationView(operation) {
    return {
      startupOperationId: operation.startup_operation_id,
      workerSessionId: operation.worker_session_id,
      state: operation.state,
      resourceVersion: operation.resource_version,
      bindingGeneration: operation.binding_generation ?? null
    };
  }

  #inputFor(operation) {
    return {
      workerSessionId: operation.worker_session_id,
      assigneeAgentId: operation.assignee_agent_id,

      providerId: operation.provider_id,
      title: operation.requested_title,
      ...(operation.requested_model ? { model: operation.requested_model } : {}),
      ...(operation.requested_reasoning_level ? { reasoningLevel: operation.requested_reasoning_level } : {}),
      ...(operation.requested_service_tier ? { serviceTier: operation.requested_service_tier } : {}),
      ...(operation.requested_permissions_json && { permissions: JSON.parse(operation.requested_permissions_json) }),
      idempotencyKey: operation.idempotency_key,
      sourceSessionId: operation.source_session_id,
      dispatchInitialTurn: operation.dispatch_initial_turn !== 0,
      ...(operation.initial_prompt ? { initialPrompt: operation.initial_prompt } : {})
    };
  }

  #operation(operationId) {
    return this.store.selectOne(
      "SELECT * FROM project_session_startup_operations WHERE startup_operation_id=?", [operationId]
    );
  }

  #binding(operationId) {
    return this.store.selectOne(
      "SELECT * FROM project_session_startup_bindings WHERE startup_operation_id=?", [operationId]
    );
  }

  #audit(operationId, event, details = {}) {
    const operation = this.#operation(operationId);
    if (!operation) return;
    this.store.runInTransaction(() => this.#insertAudit(
      operation, event, operation.resource_version, operation.resource_version, details
    ));
    this.store.scheduleSave();
  }

  #insertAudit(operation, event, previousResourceVersion, resourceVersion, details) {
    const actorId = operation.source_session_id;
    const directUser = isDirectTaskCreator(actorId);
    this.store.db.run(
      `INSERT INTO project_session_startup_audit (
        audit_id, startup_operation_id, event, actor_logical_session_id, correlation_id,
        previous_resource_version, resource_version, binding_generation, details_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [`startup-audit:${randomUUID()}`, operation.startup_operation_id, event,
        directUser ? null : actorId ?? null, operation.correlation_id,
        previousResourceVersion, resourceVersion, operation.binding_generation ?? null,
        canonicalJson(directUser ? { ...details, actorId } : details ?? {}), this.clock()]
    );
  }

}
export function canonicalStartupJson(value) {
  return canonicalJson(value);
}

export function startupContextHash(snapshot) {
  return sha256(canonicalJson(snapshot));
}

function normalizeAllocation(input, operation) {
  if (!input || typeof input !== "object") throw coded("START_WORKTREE_INVENTORY_MISMATCH", "Worktree allocation is missing.", 409, true);
  const head = input.headIdentity ?? (input.isDetached
    ? { kind: "detached", commitOid: input.headOid }
    : { kind: "branch", branch: input.branchName });
  const headIdentity = head.kind === "detached"
    ? { kind: "detached", commitOid: fullOid(head.commitOid, "detachedCommitOid") }
    : { kind: "branch", branch: requiredText(head.branch, "branch") };
  const sourceCommitOid = fullOid(input.sourceCommitOid ?? input.headOid, "sourceCommitOid");
  return {
    repositoryId: namespaced(input.repositoryId ?? operation.repository_id, "repository:", "repositoryId"),
    worktreeId: namespaced(input.worktreeId, "worktree:", "worktreeId"),
    canonicalWorktreePath: canonicalPath(input.canonicalWorktreePath ?? input.canonicalPath ?? input.path),
    headIdentity,
    sourceCommitOid,
    sourceTreeOid: fullOid(input.sourceTreeOid, "sourceTreeOid"),
    baseRef: optionalText(input.baseRef),
    ...(input.baseContext ? { baseContext:input.baseContext } : {}),
    repositoryInventoryVersion: requiredText(input.repositoryInventoryVersion ?? input.inventoryVersion, "repositoryInventoryVersion"),
    workspaceResourceVersion: positiveInteger(input.workspaceResourceVersion ?? 1, "workspaceResourceVersion"),
    createdByStartupOperationId: requiredText(input.createdByStartupOperationId ?? operation.startup_operation_id, "createdByStartupOperationId"),
    reused: input.reused === true
  };
}

function compensationFor(operation) {
  const previous = jsonObject(operation.compensation_result_json);
  if (!previous) return { attempted: false, result: "not_required", completedSteps: [], failedStep: null };
  return {
    attempted: true,
    result: previous.status === "manual_required" ? "manual_required" : "completed",
    completedSteps: previous.completedSteps ?? [],
    failedStep: previous.failedStep ?? null
  };
}

function phaseFailure(error, fallbackCode, stage) {
  if (!error || typeof error !== "object") error = new Error(String(error));
  const actionable = new Set(["PARENT_WORKTREE_DIRTY", "TASK_HIERARCHY_BUSY", "PARENT_WORKTREE_REQUIRED",
    "TASK_PARENT_UNAVAILABLE", "TASK_DELIVERY_BINDING_CHANGED", "TASK_PARENT_INVALID", "TASK_HIERARCHY_CHANGED"]);
  if (!String(error.code ?? "").startsWith("START_") && !actionable.has(error.code)) {
    error.causeCode = error.code ?? null;
    error.code = fallbackCode;
  }
  error.stage ??= stage;
  error.statusCode ??= 409;
  error.retryable ??= !["TASK_PARENT_INVALID", "TASK_PARENT_UNAVAILABLE", "TASK_DELIVERY_BINDING_CHANGED", "PARENT_WORKTREE_REQUIRED"].includes(error.code);
  return error;
}

function phaseForState(state) {
  return ({
    allocated: "worktree_preparation",
    worktree_prepared: "session_creation",
    session_bound: "provider_binding",
    provider_bound: "ready_commit",
    compensating: "compensation"
  })[state] ?? "startup";
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function sha256Text(value, field) {
  const result = requiredText(value, field).toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(result)) {
    throw coded("START_PROVIDER_BINDING_FAILED", `${field} must be a SHA-256 digest.`, 409, true);
  }
  return result;
}

function canonicalPath(value) {
  const path = requiredText(value, "canonicalWorktreePath");
  if (!isAbsoluteWorkspacePath(path)) throw coded("START_WORKTREE_INVENTORY_MISMATCH", "Worktree path must be absolute.", 409, false);
  return resolve(path);
}

function fullOid(value, field) {
  const oid = requiredText(value, field);
  if (!/^[0-9a-f]{40,64}$/i.test(oid)) {
    throw coded("START_SOURCE_IDENTITY_UNAVAILABLE", `${field} must be a full commit/tree OID.`, 409, false);
  }
  return oid.toLowerCase();
}

function namespaced(value, prefix, field) {
  const text = requiredText(value, field);
  if (!text.startsWith(prefix) && !(prefix === "project:" && text.startsWith("work:"))) throw coded("START_REFERENCE_INVALID", `${field} must use the ${prefix} namespace.`, 400, false);
  return text;
}

function requiredText(value, field) {
  const result = typeof value === "string" ? value.trim() : "";
  if (!result) throw coded("START_REFERENCE_INVALID", `${field} is required.`, 400, false);
  return result;
}

function optionalText(value) {
  const result = typeof value === "string" ? value.trim() : "";
  return result || null;
}

function positiveInteger(value, field) {
  const result = Number(value);
  if (!Number.isInteger(result) || result < 1) throw coded("START_REFERENCE_INVALID", `${field} must be a positive integer.`, 400, false);
  return result;
}

function jsonObject(value) {
  if (!value) return null;
  try { return typeof value === "string" ? JSON.parse(value) : value; } catch { return null; }
}

function expiresAt(now, milliseconds) {
  return new Date(new Date(now).getTime() + milliseconds).toISOString();
}

function stableErrorCode(error) {
  const code = typeof error?.code === "string" ? error.code.trim() : "";
  return code && /^[A-Z0-9_]+$/.test(code) ? code : "START_FAILED";
}

function safeSummary(message) {
  return String(message ?? "Project Session startup failed.")
    .replace(/(token|secret|password|authorization)\s*[=:]\s*\S+/gi, "$1=[redacted]")
    .replace(/\s+/g, " ").trim().slice(0, 1000);
}

function coded(code, message, statusCode = 409, retryable = false, extra = {}) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  error.retryable = retryable;
  Object.assign(error, extra);
  return error;
}

function requireSingleRowChange(store, message) {
  if (store.db.getRowsModified() === 1) return;
  throw coded("START_READY_COMMIT_CONFLICT", message, 409, true);
}

export const projectSessionStartupDomainHandlers = Object.freeze({
  readStartupReservation,
  readProjectSessionStartupOperation(store, context, ...args) { return new ProjectSessionStartupDatabase(store, context).readOperation(...args); },
  readProjectSessionStartupBinding(store, context, ...args) { return new ProjectSessionStartupDatabase(store, context).readBinding(...args); },
  readProjectSessionStartupReceipt(store, context, ...args) { return new ProjectSessionStartupDatabase(store, context).getReceipt(...args); },
  readProjectSessionStartupSessionBinding(store, context, ...args) { return new ProjectSessionStartupDatabase(store, context).getSessionBinding(...args); },
  readProjectSessionStartupReady(store, context, ...args) { return new ProjectSessionStartupDatabase(store, context).readyView(...args); },
  listActiveWorkerSessionStartups(store, context, ...args) { return new ProjectSessionStartupDatabase(store, context).listActive(...args); },
  listRecoverableProjectSessionStartups(store, context, ...args) { return new ProjectSessionStartupDatabase(store, context).listRecoverable(...args); },
  assertProjectSessionStartupActive(store, context, ...args) { return new ProjectSessionStartupDatabase(store, context).assertActive(...args); },
  verifyProjectSessionStartupSession(store, context, ...args) { return new ProjectSessionStartupDatabase(store, context).verifiedSession(...args); },
  allocateProjectSessionStartup(store, context, ...args) { return new ProjectSessionStartupDatabase(store, context).allocate(...args); },
  allocateProjectSessionProviderBinding(store, context, ...args) { return new ProjectSessionStartupDatabase(store, context).allocateBinding(...args); },
  recordProjectSessionWorktreePrepared(store, context, ...args) { return new ProjectSessionStartupDatabase(store, context).recordWorktree(...args); },
  recordProjectSessionSessionBound(store, context, ...args) { return new ProjectSessionStartupDatabase(store, context).recordSession(...args); },
  acceptProjectSessionProviderProof(store, context, ...args) { return new ProjectSessionStartupDatabase(store, context).recordProof(...args); },
  recordProjectSessionProviderActivation(store, context, ...args) { return new ProjectSessionStartupDatabase(store, context).recordActivation(...args); },
  commitProjectSessionStartupReady(store, context, ...args) { return new ProjectSessionStartupDatabase(store, context).commitReady(...args); },
  takeProjectSessionStartupLease(store, context, ...args) { return new ProjectSessionStartupDatabase(store, context).takeLease(...args); },
  readPendingProjectSessionStartupEffect(store,context,operation){return new ProjectSessionStartupDatabase(store,context).pendingEffect(operation);},
  reconcileAbandonedStartupEffect(store,context,...args){return new ProjectSessionStartupDatabase(store,context).reconcileAbandoned(...args);},
  claimProjectSessionStartupEffect(store, context, ...args) { return new ProjectSessionStartupDatabase(store, context).claimEffect(...args); },
  resolveProjectSessionStartupEffect(store, context, ...args) { return new ProjectSessionStartupDatabase(store, context).resolveEffect(...args); },
  recordProjectSessionInitialTurnReceipt(store, context, ...args) { return new ProjectSessionStartupDatabase(store, context).recordInitialTurn(...args); },
  recordProjectSessionInitialTurnFailure(store, context, ...args) { return new ProjectSessionStartupDatabase(store, context).recordKnownFailure(...args); },
  beginProjectSessionCompensation(store, context, ...args) { return new ProjectSessionStartupDatabase(store, context).beginCompensation(...args); },
  releaseProjectSessionCompensationSession(store, context, ...args) { return new ProjectSessionStartupDatabase(store, context).releaseCompensationSession(...args); },
  completeProjectSessionCompensation(store, context, ...args) { return new ProjectSessionStartupDatabase(store, context).completeCompensation(...args); },
  authorizeProjectSessionStartup: (store, input) => authorizeStartupDatabase(store,input),
  readWorkerSessionStartupRecoveryScope: (store, workerSessionId, sourceSessionId) => readRecoveryScope(store,workerSessionId,sourceSessionId)
});

export function authorizeStartupDatabase(store,input) {
    const command = decodeProjectSessionStartCommand(input);
    const task = store.getWorkerSession(command.workerSessionId);
    if (!task) throw startContractError("TASK_NOT_FOUND", "Task was not found.");
    authorizeWorkerSessionSource(store, task, command.sourceSessionId, command);
    const project = store.getProject(task.project_id);
    if (!project || project.status !== "active") throw startContractError("TASK_OUTSIDE_PROJECT", "Worker Project is unavailable.");
    if (task.archived || task.deleted_at || task.session_kind !== "worker" || task.lifecycle_state === "done"
        || task.id !== command.workerSessionId || store.records.coordinationDelegation.hasShadow(task.id)
        || store.records.coordinationDelegation.hasRequest(task.id)) {
      throw startContractError("START_TASK_STATE_CHANGED", "Worker Session is unavailable.");
    }
    if (!store.selectOne("SELECT 1 FROM agents WHERE agent_id=? AND status<>'inactive'", [command.assigneeAgentId])) {
      throw startContractError("AGENT_NOT_FOUND", "Assignee Role is unavailable.");
    }
    if (task.role_id && task.role_id !== command.assigneeAgentId) {
      throw startContractError("START_TASK_STATE_CHANGED", "Worker Session Role changed.");
    }
    const forkRequestId = authorizeForkStartup(store, task, command);
    const workspaceContext = store.getWorkerSessionWorkspaceContext(task);
    const repositoryId = workspaceContext?.repository?.id;
    if (!workspaceContext?.workspace) {
      throw startContractError("WORKSPACE_NOT_FOUND", "Project Workspace was not found.");
    }
    const workspaceRootPath = workspaceContext.workspace.canonicalRootPath
      ?? workspaceContext.workspace.rootPath
      ?? null;
    const executionStrategy = repositoryId ? "gitWorktree" : "managedSandbox";
    if (forkRequestId && !repositoryId) throw startContractError("FORK_WORKSPACE_UNSUPPORTED", "Worker Session forks require a Git Worktree.");
    if (!repositoryId && (!workspaceRootPath || workspaceContext.workspace.status !== "ready")) {
      throw startContractError("WORKSPACE_UNAVAILABLE", "Non-Git Workspace is not ready for managed Sandbox execution.");
    }
    return { ...command, projectId:task.project_id, repositoryId, workspaceId:workspaceContext.workspace.workspaceId,
      workspaceRootPath, workspaceUpdatedAt:workspaceContext.workspace.updatedAt, executionStrategy, taskTitle:task.title,
      // Only use the server-captured intent. Delegated callers cannot supply
      // permission fields in their startup command.
      ...(!isDirectTaskCreator(command.sourceSessionId) && task.creation_intent_json && {
        delegatedPermissions: JSON.parse(task.creation_intent_json).runtime?.permissions
      }),
      ...(forkRequestId && { forkRequestId }), creationScene: taskCreationScene(task) };
}
// The direct user is supplied by a trusted transport. A source Session
// acquires scope through its binding, delegation or exact creation record.
function authorizeWorkerSessionSource(store, task, sourceSessionId, command) {
  if (isDirectTaskCreator(sourceSessionId)) return;
  const logical = store.getLogicalSession(sourceSessionId) ?? store.getLogicalSessionByLegacySessionId(sourceSessionId);
  const session = logical?.legacySessionId && store.getSession(logical.legacySessionId);
  const binding = logical?.activeBinding;
  if (!session || logical.archived || logical.transitionState || session.archived || session.deletedAt
      || binding?.state !== "active" || binding.routingVersion !== logical.routingVersion) {
    throw startContractError("SOURCE_SESSION_NOT_FOUND", "The source Session is not active.");
  }
  if (task.project_id !== session.projectId || task.project_id !== logical.projectId
      || logical.sessionKind !== session.sessionKind || logical.agentId !== session.agentId) {
    throw startContractError("TASK_OUTSIDE_PROJECT", "Worker Session is outside the source Session scope.");
  }
  if (session.sessionKind === "projectChat") return;
  let delegation;
  coordinationExecutionPolicy(store, logical.logicalSessionId, value => { delegation = value; });
  const ownerId = delegation?.workerSessionId ?? logical.logicalSessionId;
  const owner = session.sessionKind === "worker" && store.getWorkerSession(ownerId);
  if (!owner || owner.archived || owner.deletion_status || owner.project_id !== task.project_id
      || session.workerSessionId !== ownerId || owner.role_id !== session.agentId
      || (delegation ? delegation.mainSessionId !== ownerId : owner.legacy_session_id !== session.id)
      || (ownerId !== task.id && ownerId !== task.parent_logical_session_id
        && !isIndependentCreationStartup(store, task, logical.logicalSessionId, ownerId, command))) {
    throw startContractError("TASK_OUTSIDE_PROJECT", "Worker Session is outside the source Session scope.");
  }
}

// Independent creation grants only the recorded startup, never control over a peer.
function isIndependentCreationStartup(store, task, creatorId, ownerId, command) {
  if (!command || command.dispatchInitialTurn || command.sourceSessionId !== creatorId
      || task.creation_state !== "pending" || task.parent_logical_session_id || task.active_thread_id
      || task.created_by_session_id !== creatorId || !task.idempotency_key
      || command.idempotencyKey !== `task-create:${task.idempotency_key}`) return false;
  const intent = jsonObject(task.creation_intent_json);
  const origin = store.getWorkerSessionCreationOrigin(task.id);
  return origin?.originType === "session" && origin.creatorSessionId === creatorId
    && origin.creationContextWorkerSessionId === ownerId && origin.operationId === task.idempotency_key
    && Boolean(origin.creationContextMessageId) && origin.creationContextMessageId === intent?.request?.eventId
    && intent.startupCommand && canonicalJson(intent.startupCommand) === canonicalJson(command);
}

function readRecoveryScope(store, workerSessionId, sourceSessionId) {
    const task = store.getWorkerSession(workerSessionId);
    if (!task) throw startContractError("TASK_NOT_FOUND", "Task was not found.");
    authorizeWorkerSessionSource(store, task, sourceSessionId);
    const operation = store.selectOne(`SELECT * FROM project_session_startup_operations
      WHERE worker_session_id=? ORDER BY rowid DESC LIMIT 1`, [workerSessionId]);
    let cleanupFailure = null;
    if (operation?.state === "failed_manual_cleanup") {
      const result = jsonObject(operation.compensation_result_json);
      const phase = { provider_session_compensated: "compensate_session", worktree_removed: "compensate_worktree" }[result?.failedStep];
      if (phase) {
        const event = store.selectOne(`SELECT json_extract(details_json,'$.evidence.code') AS code
          FROM project_session_startup_audit
          WHERE startup_operation_id=? AND event='startup.effect_resolved'
            AND json_extract(details_json,'$.phase')=?
          ORDER BY created_at DESC, rowid DESC LIMIT 1`, [operation.startup_operation_id, phase]);
        const code = typeof event?.code === "string" && /^[A-Z][A-Z0-9_]{0,79}$/.test(event.code)
          ? event.code : null;
        cleanupFailure = { phase, code };
      }
    }
    const reservation = task.legacy_session_id && readStartupReservation(store, task.legacy_session_id);
    return { task, operation, cleanupFailure, canResumeReservation: Boolean(reservation
      && reservation.startupOperationId === operation?.startup_operation_id
      && !store.selectOne("SELECT 1 FROM session_fork_operations WHERE target_session_id=?", [task.id])) };
  }
