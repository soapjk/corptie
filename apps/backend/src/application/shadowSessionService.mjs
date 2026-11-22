import { randomUUID } from "node:crypto";
import { AsyncCoordinationPort, installCoordinationMethods } from "./asyncCoordinationServices.mjs";

export const SHADOW_SCOPE = Object.freeze(["read_children", "dispatch_children", "review_results", "deliver_children", "reclaim_children", "publish_reports"]);
const fault = code => Object.assign(new Error(code), { code, statusCode: 409 });

export class ShadowSessionService extends AsyncCoordinationPort {
  constructor({ store, createSession, deleteSession = null, recoverSession = null, recoveryDelaysMs = [1000, 5000, 15000] }) {
    super({ store });
    Object.assign(this, { createSession, deleteSession, recoverSession, recoveryDelaysMs });
    this.creating = new Map(); this.recovering = new Map(); this.retryTimers = new Map(); this.retryAttempts = new Map();
  }
  async requestRecovery(mainId, { force = false } = {}) {
    if (this.recovering.has(mainId)) return this.recovering.get(mainId);
    if (force) {
      clearTimeout(this.retryTimers.get(mainId)); this.retryTimers.delete(mainId); this.retryAttempts.delete(mainId);
      await this.retryAfterLifecycleChange(mainId);
    }
    const current = await this.inspect(mainId);
    if (!force && current.row?.last_error && current.row.state === "failed") return null;
    const flight = this.ensure(mainId).then(async row => {
      this.retryAttempts.delete(mainId); await this.onRecovered?.(mainId); return row;
    }).catch(error => {
      // A timeout may have created a Session. Only a proven pre-effect refusal
      // can enter the transient retry schedule; unknown outcomes stay durable.
      const attempt = this.retryAttempts.get(mainId) ?? 0;
      if (error.effectNotStarted === true && /ETIMEDOUT|ECONNRESET|ECONNREFUSED|EPIPE|RATE_LIMIT|PROVIDER_TIMEOUT/.test(String(error.code))
        && attempt < this.recoveryDelaysMs.length) {
        this.retryAttempts.set(mainId, attempt + 1);
        const timer = setTimeout(() => {
          this.retryTimers.delete(mainId);
          void this.requestRecovery(mainId, { force: true }).catch(() => {});
        }, this.recoveryDelaysMs[attempt]);
        timer.unref?.(); this.retryTimers.set(mainId, timer);
      }
      return null;
    }).finally(() => this.recovering.delete(mainId));
    this.recovering.set(mainId, flight);
    return flight;
  }
  dispose() { for (const timer of this.retryTimers.values()) clearTimeout(timer); this.retryTimers.clear(); }
  ensure(mainId) {
    if (this.creating.has(mainId)) return this.creating.get(mainId);
    const flight = this.create(mainId).then(async row => { await this.decisions?.recoverLegacy(mainId); return row; })
      .finally(() => this.creating.delete(mainId));
    this.creating.set(mainId, flight);
    return flight;
  }
  async create(mainId) {
    const prepared = await this.store.command("prepareCoordinationShadowCreation", [mainId]);
    if (prepared.ready) return prepared.row;
    let effect = prepared.effect;
    if (effect.phase === "rejected") effect = await this.store.command("retryRejectedCoordinationEffect", [effect.effectId]);
    if (effect.phase === "completed") return this.forMain(mainId);
    if (effect.phase !== "pending") throw fault("SHADOW_CREATION_OUTCOME_UNKNOWN");
    const claimed = await this.store.command("claimCoordinationEffect", [effect.effectId]);
    if (!claimed) {
      const current = await this.inspect(mainId);
      if (current.status === "ready") return current.row;
      throw fault("SHADOW_CREATION_IN_PROGRESS");
    }
    return this.executeCreationEffect(claimed.input, { effectId: claimed.effectId, claimId: claimed.claimId });
  }
  async executeCreationEffect(input, { effectId, claimId }) {
    let created;
    try {
      if (input.mode === "recover") {
        if (!this.recoverSession) throw Object.assign(fault("SHADOW_BINDING_UNAVAILABLE"), { effectNotStarted: true });
        await this.recoverSession(input.previousShadowId);
      } else {
        if (!this.createSession) throw Object.assign(fault("SHADOW_CREATION_UNAVAILABLE"), { effectNotStarted: true });
        created = await this.createSession(input.providerId, input.sessionInput, {...input.sourceContext,
          deferToolHostFinalization:true, previousShadowId:input.previousShadowId ?? null});
      }
    } catch (error) {
      await this.store.command("failCoordinationShadowCreation", [effectId, { claimId,
        errorCode: error.code ?? "SHADOW_CREATION_FAILED", effectNotStarted: error.effectNotStarted === true }]);
      throw error;
    }
    try {
      return await this.store.command("commitCoordinationShadowCreation", [effectId, { claimId, sessionId: created?.id ?? null }]);
    } catch (error) {
      // Read the durable receipt after an uncertain reply. Never repeat the
      // Provider request or delete a Session that may already be bound.
      if (error.code === "STORE_WRITE_OUTCOME_UNKNOWN") {
        const receipt = await this.store.query("readCoordinationEffect", [effectId]);
        if (receipt?.phase === "completed") return this.forMain(input.mainId);
      }
      throw error;
    }
  }
  async executeDeletionEffect(input) {
    const current = await this.store.query("readCoordinationShadowDeletionAuthority", [input]);
    if (!current) return;
    if (!this.deleteSession) throw Object.assign(fault("SHADOW_DELETION_UNAVAILABLE"), { effectNotStarted: true });
    return this.deleteSession(current.sessionId, current);
  }
  async readyRecipient(mainId) {
    let result = await this.resolveRecipient(mainId);
    if (result.status === "recovering") { await this.ensure(mainId); result = await this.resolveRecipient(mainId); }
    if (result.status !== "ready") throw fault(result.reason ?? "SHADOW_SESSION_PREPARING");
    return result;
  }
  title(mainId) { return `影子会话_${mainId.replace(/[^a-zA-Z0-9_-]/g, "_")}_${randomUUID().slice(0, 8)}`; }
  admit(mainId, turnId, body, source, _mailbox) {
    return this.store.command("coordinationShadowAdmit", [mainId, turnId, body, source]);
  }
  async deliverRequest(requestId, _mailbox) {
    const request = await this.store.query("readCoordinationShadowRequest", [requestId]);
    if (!request) return;
    await this.readyRecipient(request.main_session_id);
    return this.store.command("coordinationShadowDeliverRequest", [requestId]);
  }
  reconcileMailbox(_mailbox, mainId) { return this.store.command("coordinationShadowReconcileMailbox", [mainId]); }
  recover(_mailbox, mainId = null) { return this.store.command("coordinationShadowRecover", [mainId]); }
  async recoverRequests(_mailbox, mainId, cursor = null) {
    const rows = await this.store.query("coordinationShadowPendingRequests", [mainId, cursor]);
    for (let offset = 0; offset < rows.length; offset += 4) {
      await Promise.allSettled(rows.slice(offset, offset + 4).map(row => this.deliverRequest(row.request_id)));
    }
    if (rows.length === 100) await this.store.command("scheduleCoordinationShadowRequests", [mainId, rows.at(-1)]);
    return { processed: rows.length };
  }
  async deliver(input) {
    await this.store.command("admitCoordinationShadowDelivery", [input]);
    return this.deliverChild?.(input.taskId);
  }
  async answer(mainId, reportId, body, sourceTurnId, _mailbox) {
    await this.readyRecipient(mainId);
    return this.store.command("coordinationShadowAnswer", [mainId, reportId, body, sourceTurnId]);
  }
  async deliveryBlocked(operation, _mailbox) {
    const context = await this.store.query("readCoordinationDeliveryShadowOwner", [operation.operationId]);
    if (!context) return;
    await this.readyRecipient(context.mainId);
    return this.store.command("coordinationShadowDeliveryBlocked", [operation.operationId]);
  }
  restoreUnstartedDeliveryNotice(row, _mailbox) {
    return this.store.command("coordinationShadowRestoreUnstartedDeliveryNotice", [row]);
  }
}
installCoordinationMethods(ShadowSessionService, "shadow");
