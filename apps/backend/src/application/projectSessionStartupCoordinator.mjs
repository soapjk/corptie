import { isAbsoluteWorkspacePath } from "../utils/workspacePaths.mjs";
import { canonicalJson, verifyStartupReceipt } from "../contracts/projectSessionStartupReceipt.mjs";
import { AsyncResource } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { decodeProjectSessionStartCommand } from "../contracts/projectSessionStartCommand.mjs";
import { createStartupTiming } from "../utils/startupTiming.mjs";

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

/**
 * Authoritative pre-Turn Project Session startup lifecycle.
 *
 * The Store is the sole source of phase and identity state. The in-memory map
 * only avoids duplicate work inside one process; SQLite claims, leases and CAS
 * transitions remain the cross-process arbiter.
 */
export class ProjectSessionStartupCoordinator {
  constructor(options = {}) {
    this.store = options.store;
    this.authorizeStart = options.authorizeStart;
    this.prepareWorktree = options.prepareWorktree;
    this.inspectWorktree = options.inspectWorktree;
    this.providerProjectSessionPort = options.providerProjectSessionPort;
    this.requestFailedChildCleanup = options.requestFailedChildCleanup;
    this.compensateWorktree = options.compensateWorktree ?? null;
    this.onChanged = options.onChanged ?? (() => {});
    this.onReady = options.onReady ?? (() => {});
    this.clock = options.clock ?? (() => new Date().toISOString());
    this.leaseOwner = options.leaseOwner ?? `startup-worker:${process.pid}:${randomUUID()}`;
    this.leaseTtlMs = options.leaseTtlMs ?? 30_000;
    this.inFlight = new Map();
    for (const method of [
      "authorizeStart", "prepareWorktree", "inspectWorktree"
    ]) {
      if (typeof this[method] !== "function") throw new TypeError(`ProjectSessionStartupCoordinator requires ${method}().`);
    }
    for (const method of ["createSession", "bindWorkspace", "inspectBinding", "activateSession", "compensateSession"]) {
      if (typeof this.providerProjectSessionPort?.[method] !== "function") {
        throw new TypeError(`ProjectSessionStartupCoordinator requires ProviderProjectSessionPort.${method}().`);
      }
    }
    if (!this.store) throw new TypeError("ProjectSessionStartupCoordinator requires a Store.");
    if (typeof this.onReady !== "function") throw new TypeError("ProjectSessionStartupCoordinator onReady must be a function.");
  }

  async start(input = {}, authorization = null, authorizeFork) {
    const fork = typeof input?.idempotencyKey === "string" && input.idempotencyKey.trim().startsWith("fork:");
    if (fork && (!authorization?.forkRequestId || input.idempotencyKey !== `fork:${authorization.forkRequestId}`
        || typeof authorizeFork !== "function" || authorizeFork() !== input.sourceSessionId)) {
      throw coded("FORK_START_FORBIDDEN", "请通过原分支请求重新授权启动。", 403, false);
    }
    const operation = (await this.#allocate(input));
    if (TERMINAL_FAILURE_STATES.has(operation.state)) return this.#failureView(operation);
    const id = operation.startup_operation_id;
    return this.#runOnce(id, () => operation.state === "ready"
      ? this.#finishReady(operation, true)
      : this.#drive(id, fork ? { ...authorization, authorizeFork } : authorization), fork);
  }

  // The receipt commits before tool attachment and first-Turn admission. A
  // retry in that window must join the producer, even if SQLite says ready.
  // Register recovery before its first read so two callers cannot both bump
  // the lease generation. Store claims still arbitrate across processes.
  #runOnce(id, run, fork = false) {
    const running = this.inFlight.get(id);
    if (running) {
      // Generic recovery cannot join a fork producer and obtain its private receipt.
      if (running.fork === fork) return running.promise;
      if (!fork) throw coded("FORK_START_FORBIDDEN", "请通过原分支请求重新授权启动。", 403, false);
      throw coded("FORK_START_PENDING", "正在核对分支启动状态，请重试原请求。", 409, true);
    }
    const promise = Promise.resolve().then(run).finally(() => this.inFlight.delete(id));
    this.inFlight.set(id, { promise, fork });
    return promise;
  }

  async cancelForWorkerSessionDeletion(workerSessionId) {
    const operations = await this.#database("listActiveWorkerSessionStartups",workerSessionId);
    for (const row of operations) {
      const running = this.inFlight.get(row.startup_operation_id);
      if (running) await running.promise.catch(() => {});
      const operation = (await this.#operation(row.startup_operation_id));
      if (operation && ACTIVE_STATES.has(operation.state)) await this.#failAndCompensate(operation,
        coded("START_CANCELLED_FOR_DELETION", "启动已因删除任务而中断。", 409, false));
    }
  }

  async #assertNotDeleting(operation) { return this.#database("assertProjectSessionStartupActive", operation); }
  async getReceipt(input = {}) { return this.#database("readProjectSessionStartupReceipt", input); }
  async getSessionBinding(logicalSessionId) { return this.#database("readProjectSessionStartupSessionBinding", logicalSessionId); }
  async recover(startupOperationId) {
    const id = requiredText(startupOperationId, "startupOperationId");
    return this.#runOnce(id, () => this.#recover(id));
  }

  async #recover(startupOperationId) {
    const operation = await this.#operation(startupOperationId);
    if (!operation) throw coded("START_REFERENCE_INVALID", "Startup operation was not found.", 404, false);
    if (operation.idempotency_key.startsWith("fork:") && operation.state !== "compensating") {
      if (operation.state === "ready") return this.getReceipt({ startupOperationId });
      throw coded("FORK_START_FORBIDDEN", "请通过原分支请求重新授权启动。", 403, false);
    }
    if (operation.state === "ready") {
      if (operation.dispatch_initial_turn && operation.initial_turn_state !== "accepted") {
        const pending = await this.#database("readPendingProjectSessionStartupEffect", operation);
        if (pending?.phase === "dispatch_initial_turn" && pending.owner !== this.leaseOwner && !startupOwnerAlive(pending.owner)) {
          // Admission uses a stable delivery ID. Release the dead caller's claim and recover that delivery.
          await this.#database("resolveProjectSessionStartupEffect", pending, { recovery: "resume_same_delivery" });
        }
      }
      return this.#finishReady(operation, true);
    }
    if (TERMINAL_FAILURE_STATES.has(operation.state)) {
      await this.#cleanupFailedChild(operation);
      return this.#failureView(operation);
    }
    if (!(await this.#takeLease(operation))) return Promise.resolve(this.#pendingView((await this.#operation(startupOperationId))));
    return this.#drive(startupOperationId);
  }

  async #cleanupFailedChild(operation) {
    if (!this.requestFailedChildCleanup || !TERMINAL_FAILURE_STATES.has(operation.state)) return;
    const task = await this.store.getWorkerSession(operation.worker_session_id);
    if (!task?.parent_logical_session_id || task.creation_state !== "failed" || task.deletion_status === "deleted" ||
        operation.initial_turn_state === "accepted") return;
    try {
      await this.requestFailedChildCleanup(operation);
    } catch (error) {
      console.warn("[failed-child-cleanup]", operation.startup_operation_id, error.code, error.message);
    }
  }

  async recoverInterruptedStarts() {
    const rows=await this.#database("listRecoverableProjectSessionStartups");
    for(const row of rows){
      const resume=()=>this.recover(row.startup_operation_id).catch(()=>{});
      const delay=Date.parse(row.lease_expires_at)-Date.parse(this.clock());
      if(delay>0) setTimeout(resume,delay+1).unref();
      else queueMicrotask(resume);
    }
    return rows.length;
  }
  async acceptProviderProof(proof, effect = null) {
    const result = await this.#database("acceptProjectSessionProviderProof", proof, effect);
    if(result?.refusal) throw Object.assign(new Error(result.refusal.message),result.refusal);
    return result;
  }
  verifyReceipt(receipt) {
    return verifyStartupReceipt(receipt);
  }

  async #drive(operationId, authorization = null) {
    const operation = (await this.#operation(operationId));
    const timing = createStartupTiming({ startupOperationId: operationId, workerSessionId: operation?.worker_session_id,
      providerId: operation?.provider_id, attempt: operation?.attempt });
    return timing.measure("startup.total", span => this.#driveMeasured(operationId, span, authorization));
  }

  async #driveMeasured(operationId, timing, authorization) {
    let operation = (await this.#operation(operationId));
    let runtimeWarmup;
    const controller = new AbortController();
    try {
      if (!operation) throw coded("START_REFERENCE_INVALID", "Startup operation disappeared.", 404, false);
      if (!this.#leaseOwned(operation) && !(await this.#takeLease(operation))) return this.#pendingView((await this.#operation(operationId)));
      operation = await this.#operation(operationId);
      if(operation.attempt>1){
        const effect=await this.#database("readPendingProjectSessionStartupEffect",operation);
        if(effect){
          if(effect.owner===this.leaseOwner ? !(effect.attempt<operation.attempt) : startupOwnerAlive(effect.owner)) return this.#pendingView(operation);
          let recovered=null;
          if(effect.phase==="prepare_worktree"){
            const owned=await this.store.readWorktreeOwnedByStartup(operation.repository_id,operationId);
            if(owned){
              try {
                recovered=await this.inspectWorktree({operation,allocation:{worktreeId:owned.worktree_id,
                  repositoryId:operation.repository_id,reused:true}});
              } catch(error) {
                if(!["START_WORKTREE_INVENTORY_MISMATCH","START_REPOSITORY_UNAVAILABLE","START_BASE_DIVERGED","ENOENT"].includes(error.code)) throw error;
              }
            }
          }
          operation=await this.#database("reconcileAbandonedStartupEffect",operation,effect,recovered);
          if(TERMINAL_FAILURE_STATES.has(operation.state)) {
            this.onChanged("WorkerSessionChanged",{action:"startup-failed",entity:await this.store.getWorkerSession(operation.worker_session_id)});
            await this.#cleanupFailedChild(operation);
            return this.#failureView(operation);
          }
        }
      }
      (await this.#assertNotDeleting(operation));
      const context = authorization ?? await timing.measure("startup.authorize", () => this.authorizeStart(this.#inputFor(operation)));
      operation = (await this.#operation(operationId));

      let sessionContext;
      let allocation = jsonObject(operation.allocation_json);
      if (operation.state === "allocated") {
        context.authorizeFork?.();
        try {
          operation = await this.#runEffect(operation,"prepare_worktree",async()=>{
          sessionContext = this.providerProjectSessionPort.prepareSessionContext?.({
            ...this.#inputFor(operation), projectId: context.projectId, taskTitle: context.taskTitle, startupTiming: timing
          });
          const warm = this.providerProjectSessionPort.runtimeWarmupFor?.(operation.provider_id, context.creationScene);
          // Only a newly reserved directory can start a speculative handshake.
          // Git never waits for it. Session creation still requires verified ownership.
          // Do not propagate the Git writer's reentrant lock into ACP callbacks.
          const onDirectoryReady = warm && AsyncResource.bind(cwd => {
            runtimeWarmup ??= timing.measure("startup.provider.warmup", () => warm({
              cwd, model: operation.requested_model, reasoningLevel: operation.requested_reasoning_level,
              ...(operation.requested_service_tier && { serviceTier: operation.requested_service_tier }),
              ...(context.delegatedPermissions ?? JSON.parse(operation.requested_permissions_json ?? "null")),
              signal: controller.signal
            })).catch(() => null);
          });
          const [prepared] = await Promise.allSettled([timing.measure("startup.worktree.prepare", span => this.prepareWorktree({
            startupOperationId: operationId,
            workerSessionId: operation.worker_session_id,
            repositoryId: operation.repository_id,
            idempotencyKey: operation.idempotency_key,
            startupTiming: span, sessionContext, onDirectoryReady
          })), sessionContext]);
          if (prepared.status === "rejected") throw prepared.reason;
          allocation = prepared.value;
          // prepareWorktree returns the verified allocation. Reinspect stored allocations on recovery.
          allocation = normalizeAllocation(allocation, operation);
          return allocation;
          },(value,effect)=>this.#recordWorktree(operation,value,effect));
        } catch (error) {
          throw phaseFailure(error, "START_WORKTREE_PREPARATION_FAILED", "worktree_preparation");
        }
      } else if (allocation && !(await this.store.getWorkerSession(operation.worker_session_id))?.parent_logical_session_id) {
        allocation = await timing.measure("startup.worktree.reverify", span => this.#verifiedAllocation(operation, allocation, span));
      }

      (await this.#assertNotDeleting(operation));
      let session = operation.legacy_session_id ? (await this.store.getSession(operation.legacy_session_id)) : null;
      if (operation.state === "worktree_prepared") {
        context.authorizeFork?.();
        let logical;
        try {
          if (!session) {
            operation = await this.#runEffect(operation,"create_session",()=>timing.measure("startup.session.create", span => this.providerProjectSessionPort.createSession({
              ...this.#inputFor(operation),
              ...(context.delegatedPermissions && { permissions: context.delegatedPermissions }),
              creationScene: context.creationScene,
              projectId: context.projectId,
              repositoryId: context.repositoryId,
              reservedSessionId: operation.reserved_session_id, taskTitle: context.taskTitle,
              workspace: allocation, sessionContext, runtimeWarmup,
              startupOperationId: operationId,
              trustedContext: this.#trustedSnapshot(operation, allocation), startupTiming: span
            })),async(value,effect)=>{ session=value;return this.#recordSession(operation,value,allocation,effect); });
          }
          logical = (await this.#verifiedLogicalSession(operation, session, allocation));
        } catch (error) {
          throw phaseFailure(error, "START_SESSION_CREATION_FAILED", "session_creation");
        }
        if(operation.state==="worktree_prepared") operation=await this.#recordSession(operation,session,allocation,null);
      } else {
        session = (await this.store.getSession(operation.legacy_session_id));
        (await this.#verifiedLogicalSession(operation, session, allocation));
      }

      (await this.#assertNotDeleting(operation));
      let binding = (await this.#binding(operationId));
      if (operation.state === "session_bound") {
        try {
          if (!binding) { binding = (await this.#allocateProviderBinding(operation, allocation));operation = (await this.#operation(operationId)); }
          let proof = null;
          try {
            proof = await timing.measure("startup.provider.inspect-binding", () => this.providerProjectSessionPort.inspectBinding(
              this.#providerBindingInput(operation, binding, allocation)
            ));
          } catch (error) {
            if (error?.code !== "START_PROVIDER_BINDING_NOT_FOUND") throw error;
          }
          if (!proof) {
            await this.#runEffect(operation,"bind_provider",()=>timing.measure("startup.provider.bind-workspace", () => this.providerProjectSessionPort.bindWorkspace(
              this.#providerBindingInput(operation, binding, allocation),
              { workingDirectory: allocation.canonicalWorktreePath }
            )),(value,effect)=>this.acceptProviderProof(value,effect));
          } else await this.acceptProviderProof(proof);
        } catch (error) {
          throw phaseFailure(error, "START_PROVIDER_BINDING_FAILED", "provider_binding");
        }
        operation = (await this.#operation(operationId));
      }

      if (operation.state === "provider_bound") {
        (await this.#assertNotDeleting(operation));
        try {
          operation = await timing.measure("startup.provider.activate", span => this.#ensureProviderActivated(operation, allocation, span));
        } catch (error) {
          throw phaseFailure(error, "START_PROVIDER_BINDING_FAILED", "provider_activation");
        }
        (await this.#assertNotDeleting(operation));
        const ready = (await this.#commitReady(operation, allocation));
        if (ready.task?.creation_state !== "pending") await this.notifyPublishedStartup(ready);
        return this.#finishReady((await this.#operation(operationId)), ready.idempotentReplay);
      }
      if (operation.state === "ready") return this.#finishReady(operation, true);
      return this.#pendingView(operation);
    } catch (error) {
      controller.abort();
      if(error.code==="START_EFFECT_PENDING" || error.cause?.code==="START_EFFECT_PENDING") return this.#pendingView(operation);
      if(unknownOutcome(error)) throw error;
      operation = (await this.#operation(operationId));
      if (operation?.state === "ready") throw error;
      if (operation?.state === "provider_bound" && error?.stage === "initial_turn") {
        (await this.#recordInitialTurnFailure(operation, error));
        error.startup = {
          ...this.#pendingView((await this.#operation(operationId))),
          turnDispatch: { status: "failed", errorCode: "START_INITIAL_TURN_FAILED" }
        };
        throw error;
      }
      await timing.measure("startup.compensate", () => this.#failAndCompensate(operation, error));
      const failed = await this.#operation(operationId);
      error.startup = this.#failureView(failed);
      await this.#cleanupFailedChild(failed);
      throw error;
    } finally {
      // A connection claimed by createSession has detached from this attempt.
      controller.abort();
    }
  }

  async #allocate(input) { return this.#database("allocateProjectSessionStartup", input); }
  async #verifiedAllocation(operation, input, startupTiming = null) {
    const allocation = normalizeAllocation(input, operation);
    const inspected = normalizeAllocation(
      await this.inspectWorktree({ operation, allocation, startupTiming }), operation
    );
    const fields = [
      "repositoryId", "worktreeId", "canonicalWorktreePath", "sourceCommitOid",
      "sourceTreeOid",
      "createdByStartupOperationId", "baseRef", "reused"
    ];
    if (fields.some((field) => inspected[field] !== allocation[field])
      || canonicalJson(inspected.headIdentity) !== canonicalJson(allocation.headIdentity)) {
      throw coded("START_WORKTREE_INVENTORY_MISMATCH", "Git inventory no longer matches the prepared Worktree allocation.", 409, true);
    }
    if (allocation.createdByStartupOperationId !== operation.startup_operation_id) {
      throw coded("START_WORKTREE_COLLISION", "Prepared Worktree ownership does not belong to this startup operation.", 409, false);
    }
    return allocation;
  }

  async #verifiedLogicalSession(operation, session, allocation) { return this.#database("verifyProjectSessionStartupSession", operation, session, allocation); }
  async #allocateProviderBinding(operation, allocation) { return this.#database("allocateProjectSessionProviderBinding", operation, allocation); }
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

  async #ensureProviderActivated(operation, allocation, startupTiming = null) {
    const binding = await this.#binding(operation.startup_operation_id);
    if (!binding) throw coded("START_PROVIDER_BINDING_FAILED", "Provider binding disappeared before activation.", 409, true);
    if (binding.activation_proof_json) {
      this.#verifiedActivationProof(binding,jsonObject(binding.activation_proof_json),allocation);
      return operation;
    }
    const session=await this.store.getSession(operation.legacy_session_id);
    return this.#runEffect(operation,"activate_provider",()=>this.providerProjectSessionPort.activateSession({
      ...this.#inputFor(operation),...this.#providerBindingInput(operation,binding,allocation),session,
      startupOperationId:operation.startup_operation_id,dispatchInitialTurn:false,
      ...(startupTiming?{startupTiming}:{})
    }),(proof,effect)=>this.#database("recordProjectSessionProviderActivation",operation,allocation,proof,effect));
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

  async #commitReady(operation, allocation) { return this.#database("commitProjectSessionStartupReady", operation, allocation); }
  async #recordWorktree(operation,allocation,effect) {
    return this.#database("recordProjectSessionWorktreePrepared",operation,allocation,effect);
  }
  async #recordSession(operation,session,allocation,effect) {
    return this.#database("recordProjectSessionSessionBound",operation,session.id,allocation,effect);
  }
  #database(method, ...args) {
    return this.store[method]({now:this.clock(),leaseOwner:this.leaseOwner,leaseTtlMs:this.leaseTtlMs},...args);
  }
  async #runEffect(operation,phase,perform,record) {
    const effect=await this.#database("claimProjectSessionStartupEffect",operation,phase);
    let value;
    try { value=await perform(); }
    catch(error) {
      if(unknownOutcome(error)) throw error;
      // Only a definite refusal releases the effect claim. Network/worker
      // ambiguity never authorizes compensation or a second Provider call.
      await this.#database("resolveProjectSessionStartupEffect",effect,{rejected:true,code:error.code??"START_EFFECT_FAILED"});
      throw error;
    }
    try { return await record(value,effect); }
    catch(error) {
      if (phase === "bind_provider" && !unknownOutcome(error)
          && ["START_PROVIDER_CWD_MISMATCH", "START_PROVIDER_CONTEXT_MISMATCH"].includes(error.code)) {
        await this.#database("resolveProjectSessionStartupEffect", effect, { rejected: true, code: error.code });
        throw error;
      }
      // The external effect returned but its evidence did not commit (or its
      // ACK was lost). Preserve the claim even for a local CAS conflict.
      if (unknownOutcome(error)) throw error;
      throw Object.assign(new Error("Startup effect requires reconciliation.", { cause: error }), {
        code: "START_EFFECT_OUTCOME_UNKNOWN", statusCode: 409, retryable: false
      });
    }
  }
  async #failAndCompensate(operation, error) {
    if(unknownOutcome(error)) throw error;
    if(!operation||operation.state==='ready'||TERMINAL_FAILURE_STATES.has(operation.state)) return;
    const current=await this.#database("beginProjectSessionCompensation",operation,errorDTO(error));
    if(!current) return;
    const completedSteps=[];
    let failedStep=null,manualRequired=false,errorCode=current.error_code??stableErrorCode(error);
    const binding=await this.#binding(current.startup_operation_id);
    if(current.legacy_session_id) {
      try {
        await this.#runEffect(current,"compensate_session",async()=>{
          await this.#database("releaseProjectSessionCompensationSession",current);
          return this.providerProjectSessionPort.compensateSession({reservedSessionId:current.reserved_session_id,sessionId:current.legacy_session_id,providerBinding:binding,startupOperationId:current.startup_operation_id,errorCode});
        },(_,effect)=>this.#database("resolveProjectSessionStartupEffect",effect,{compensated:true}));
        if(binding) completedSteps.push("provider_binding_retired");
        completedSteps.push("provider_session_compensated");
      } catch(cause) {
        if(unknownOutcome(cause)) throw cause;
        failedStep="provider_session_compensated";manualRequired=true;
      }
    } else if(binding) {
      await this.#database("releaseProjectSessionCompensationSession",current);
      completedSteps.push("provider_binding_retired");
    }
    const allocation=jsonObject(current.allocation_json);
    if(allocation && allocation.reused!==true && !manualRequired && this.compensateWorktree) {
      try {
        const result=await this.#runEffect(current,"compensate_worktree",()=>this.compensateWorktree({operation:current,allocation}),async(result,effect)=>{
          await this.#database("resolveProjectSessionStartupEffect",effect,{removed:Boolean(result?.removed),manualRequired:Boolean(result?.manualRequired||result?.dirty)});return result;
        });
        if(result?.manualRequired||result?.dirty) { failedStep="worktree_removed";manualRequired=true;if(result?.dirty) errorCode="START_COMPENSATION_DIRTY_WORKTREE"; }
        else if(result?.removed) completedSteps.push("worktree_removed");
      } catch(cause) { if(unknownOutcome(cause)) throw cause;failedStep="worktree_removed";manualRequired=true; }
    } else if (allocation?.reused === true) {
      completedSteps.push("worktree_preserved_verified_reuse");
    } else if (allocation && !manualRequired) {
      failedStep = "worktree_removed";
      manualRequired = true;
    }
    completedSteps.push("task_claim_released");
    await this.#database("completeProjectSessionCompensation",current,{status:manualRequired?'manual_required':'completed',completedSteps,failedStep},errorCode);
    this.onChanged("WorkerSessionChanged",{action:"startup-failed",entity:await this.store.getWorkerSession(current.worker_session_id)});
  }
  async #recordInitialTurnFailure(operation, error) { return this.#database("recordProjectSessionInitialTurnFailure", operation, errorDTO(error)); }
  async #takeLease(operation) { return this.#database("takeProjectSessionStartupLease", operation); }
  #leaseOwned(operation) {
    return operation.lease_owner === this.leaseOwner && (!operation.lease_expires_at || operation.lease_expires_at > this.clock());
  }

  async #readyView(operation, replay) { return this.#database("readProjectSessionStartupReady", operation, replay); }
  async notifyPublishedStartup(ready) {
    await this.providerProjectSessionPort.sessionReady?.({
      startupOperationId: ready.receipt.startupOperationId, session: ready.session,
      providerBindingId: ready.activeProviderBindingId, workerSessionId: ready.receipt.workerSessionId
    }).catch(error => console.warn("[task-start] Tool attachment failed", error.code, error.message));
    this.onChanged("WorkerSessionChanged", { action: "startup-ready", entity: ready.task });
    try {
      void Promise.resolve(this.onReady(ready)).catch(() => {});
    } catch {
      // Ready hooks are advisory background work and must never roll back a
      // committed Project Session or delay its initial Turn.
    }
  }

  async #finishReady(operation, idempotentReplay) {
    if (operation.dispatch_initial_turn === 0) {
      return Promise.resolve({
        ...(await this.#readyView(operation, idempotentReplay)),
        turnDispatch: { status: "deferred", errorCode: null }
      });
    }
    return this.#dispatchInitialTurn(operation, idempotentReplay);
  }

  async #dispatchInitialTurn(operation,idempotentReplay) {
    const ready=await this.#readyView(operation,idempotentReplay);
    if(operation.initial_turn_state==='accepted') return {...ready,turnDispatch:{status:'accepted',errorCode:null}};
    const binding=await this.#binding(operation.startup_operation_id);
    try {
      await this.#runEffect(operation,"dispatch_initial_turn",()=>this.providerProjectSessionPort.activateSession({
        ...this.#inputFor(operation),session:ready.session,receipt:ready.receipt,startupOperationId:operation.startup_operation_id,
        providerBindingId:operation.provider_binding_id,activationProof:jsonObject(binding?.activation_proof_json),dispatchInitialTurn:true
      }),(_,effect)=>this.#database("recordProjectSessionInitialTurnReceipt",operation,effect));
      return {...ready,turnDispatch:{status:'accepted',errorCode:null}};
    } catch(cause) {
      if(cause.code==="START_EFFECT_PENDING") return {...ready,turnDispatch:{status:"pending",errorCode:null}};
      if(unknownOutcome(cause)) throw cause;
      const error=phaseFailure(cause,"START_INITIAL_TURN_FAILED","initial_turn");
      await this.#database("recordProjectSessionInitialTurnFailure",operation,errorDTO(error));
      error.startup={...await this.#readyView(await this.#operation(operation.startup_operation_id),idempotentReplay),turnDispatch:{status:'failed',errorCode:error.code}};
      throw error;
    }
  }
  #pendingView(operation) {
    return {
      status: "pending",
      startupOperationId: operation.startup_operation_id,
      phase: operation.state,
      resourceVersion: operation.resource_version,
      retryAfterMilliseconds: 250,
      error: null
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

  async #operation(id) { return this.#database("readProjectSessionStartupOperation", id); }
  async #binding(id) { return this.#database("readProjectSessionStartupBinding", id); }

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

function startupOwnerAlive(owner) {
  const match=/^startup-worker:(\d+):/.exec(owner);
  if(!match) return false;
  try { process.kill(Number(match[1]),0); return true; }
  catch(error) { return error.code!=="ESRCH"; }
}

function phaseFailure(error, fallbackCode, stage) {
  if(unknownOutcome(error)) return error;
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
  if (!text.startsWith(prefix)) throw coded("START_REFERENCE_INVALID", `${field} must use the ${prefix} namespace.`, 400, false);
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


function unknownOutcome(error) { return error?.outcome==='unknown' || error?.committed === true || ['START_EFFECT_OUTCOME_UNKNOWN','WORKSPACE_EFFECT_OUTCOME_UNKNOWN','ETIMEDOUT','ECONNRESET','ABORT_ERR'].includes(error?.code); }
function errorDTO(error) { return {code:error?.code,message:error?.message,statusCode:error?.statusCode,retryable:error?.retryable,stage:error?.stage,causeCode:error?.causeCode}; }
