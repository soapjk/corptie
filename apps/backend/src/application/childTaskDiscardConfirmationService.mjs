const prefix = "child-discard:";
const fail = (code, message) => { throw Object.assign(new Error(message), { code, statusCode: 409 }); };

// Reuses durable host approval items. No Provider turn, new table, hash or
// approval token supplied by an Agent participates in the user's decision.
export class ChildTaskDiscardConfirmationService {
  constructor({ store, deletion, emitEvent = () => {} }) {
    Object.assign(this, { store, deletion, emitEvent });
    this.inFlight = new Map();
    deletion.requestUserConfirmation = (workerSessionId, input, actor) => this.request(workerSessionId, input, actor);
  }
  owns(id) { return typeof id === "string" && id.startsWith(prefix); }
  async request(workerSessionId, input, actor) {
    const inspection = await this.deletion.inspectParentDiscard(workerSessionId, input, actor);
    const prepared = await this.store.prepareChildDiscard(workerSessionId, input, actor, {
      requiresConfirmation: inspection.requiresConfirmation,
      plan: { worktree: inspection.plan.worktree }
    });
    for (const event of prepared.events ?? []) this.emitEvent(...event);
    if (prepared.delivery) return this.deletion.requestDeliveredChild(workerSessionId, prepared.delivery, actor, inspection.plan);
    return prepared.receipt;
  }
  async respond(reference, input, source) {
    if (source?.type !== "desktop" && !(source?.type === "remote-client" && source.deviceId)) fail("TASK_DELETE_USER_CONFIRMATION_REQUIRED", "必须由已认证的用户界面确认，模型不能批准删除。");
    if (!["approve", "reject"].includes(input.optionId)) fail("INVALID_APPROVAL_OPTION", "请选择确认删除或保留子任务。");
    const key = `${reference.sessionId}:${input.itemId}`;
    const active = this.inFlight.get(key);
    if (active) {
      if (active.optionId !== input.optionId) fail("APPROVAL_IN_PROGRESS", "用户决定正在处理。");
      return active.promise;
    }
    const promise = this.resolve(reference, input, source).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, { optionId: input.optionId, promise });
    return promise;
  }
  async resolve(reference, input, source) {
    const sessionId = reference.sessionId;
    const decision = await this.store.recordChildDiscardDecision({sessionId, logicalSessionId:reference.logicalSessionId}, input, source);
    let item = decision.item;
    if (decision.workerSessionId) {
      const result = await this.deletion.request(decision.workerSessionId, decision.options, decision.actor);
      item = await this.store.finishChildDiscardDecision(sessionId, input.itemId, result.operation?.operationId);
    }
    if (item) this.emitEvent("ChildTaskDiscardConfirmationResolved", { item }, { sessionId });
    return this.store.getSession(sessionId);
  }
  async pendingNotices() {
    try { return await this.store.readChildDiscardNotices(); }
    catch (error) { if (error.code === "STORE_NOT_READY") return []; throw error; }
  }
}
