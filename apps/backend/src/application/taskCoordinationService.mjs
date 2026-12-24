import { AsyncCoordinationPort, AsyncCoordinationProgressService, installCoordinationMethods } from "./asyncCoordinationServices.mjs";

export class TaskCoordinationService extends AsyncCoordinationPort {
  constructor({ store, collaboration, mailbox, deletion, interrupt = null, shadow = null }) {
    super({ store });
    Object.assign(this, { collaboration, mailbox, deletion, interrupt, shadow });
    this.progress = new AsyncCoordinationProgressService({ store });
    this.running = new Map(); this.creationChains = new Map();
  }
  async acceptDispatch(...args) {
    const result = await this.invoke({ kind: "write", method: "taskCoordinationAcceptDispatch" }, args);
    const { interruptTarget, ...receipt } = result;
    if (!interruptTarget) return receipt;
    const { sessionId, turnId } = interruptTarget;
    try {
      await this.interrupt(sessionId, { type: "coordination" }, {
        reason: "child_instruction_replaced", expectedTurnId: turnId, ackOnly: true
      });
      receipt.interruption = { status: "acknowledged", turnId };
    } catch (error) {
      // Mailbox admission already committed. Never resubmit the instruction.
      receipt.interruption = { status: "not_confirmed", turnId, code: error.code ?? "CHILD_INTERRUPT_FAILED" };
    }
    return receipt;
  }
  async recover() {
    let cursor={},processed=0;
    do{const page=await this.store.command('taskCoordinationRecover',[cursor]);processed+=page.processed;cursor=page.nextCursor;}while(cursor);
    return processed;
  }
  runDispatch(id) {
    if (this.running.has(id)) return this.running.get(id);
    const flight = this.execute(id).catch(async error => {
      const current = await this.get(id);
      if (error.committed === true && current?.operation_id) return current;
      const result = await this.store.command("failCoordinationDispatchExecution", [id, {
        code: error.code ?? "DISPATCH_FAILED", message: String(error.message), outcome: error.outcome ?? null, committed:error.committed === true,
        creationPending: error.creationPending === true,
        creationRecovery: error.creationRecovery?.workerSessionId ? { workerSessionId: error.creationRecovery.workerSessionId } : null
      }]);
      if (error.committed === true || error.outcome === "unknown") throw error;
      return result;
    }).finally(() => this.running.delete(id));
    this.running.set(id, flight);
    return flight;
  }
  async retryDispatch(metadata, id) {
    const receipt = await this.store.command("taskCoordinationRetryDispatch",[metadata,id]);
    if (receipt?.coordinationOutcome === "refused") throw Object.assign(new Error(receipt.error.message),receipt.error);
    if (receipt.retryAction === "resume_startup_cleanup") {
      const startup = await this.store.readProjectSessionStartupOperation({}, receipt.startupOperationId);
      await this.deletion.requestFailedStartupCleanup(startup);
    }
    return receipt;
  }
  async createDispatchWorkerSession({ row, request, metadata, runtime, creationAttempt: attempt }) {
    const { roleId, ...creation } = request.creation;
    return this.collaboration.createWorkerSessionAndSession({ ...metadata, coordinationDispatchId: row.dispatch_id }, null, {
      ...creation, agentId: roleId, parentWorkerSessionId: row.parent_worker_session_id, providerId: runtime.providerId,
      idempotencyKey: attempt?.key ?? `coordination:${row.dispatch_id}`
    }, { runtimeConfiguration: runtime, retryStartupOperationId: attempt ? attempt.retryId : request.retryStartupOperationId });
  }
  async execute(id) {
    let prepared = await this.store.command("prepareCoordinationDispatchExecution", [id]);
    if (!prepared) return;
    let created = null;
    if (prepared.mode === "create") {
      const parentId = prepared.row.parent_worker_session_id;
      const prior = this.creationChains.get(parentId);
      // Only a queued creation crossed a sibling's asynchronous work. The
      // first creation can use the preparation it just received.
      const pending = (async () => {
        if (prior) {
          await prior.catch(() => {});
          prepared = await this.store.command("prepareCoordinationDispatchExecution", [id]);
          if (!prepared) return null;
          if (prepared.mode !== "create") return { task: { id: prepared.row.target_worker_session_id } };
        }
        return this.createDispatchWorkerSession(prepared);
      })();
      this.creationChains.set(parentId, pending);
      const cleanup = () => { if (this.creationChains.get(parentId) === pending) this.creationChains.delete(parentId); };
      pending.then(cleanup, cleanup);
      created = await pending;
      if (!created) return;
    }
    return this.store.command("commitCoordinationDispatchExecution", [id, {
      expectedSourceBindingId: prepared.expectedSourceBindingId, targetWorkerSessionId: created?.task?.id ?? null
    }]);
  }
}
installCoordinationMethods(TaskCoordinationService, "dispatch");
