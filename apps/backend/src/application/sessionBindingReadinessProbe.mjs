import { SessionPreparationCoordinator } from "./sessionPreparationCoordinator.mjs";
import { sessionReadinessStamp } from "./sessionReadinessStamp.mjs";
import { isMissingProviderSession } from "./automaticSessionRecovery.mjs";

const VERIFYING = Object.freeze({
  state: "not_ready",
  reasonCode: "BINDING_RUNTIME_VERIFYING",
  message: "The Provider Session binding is being verified.",
  retryable: true
});

export class SessionBindingReadinessProbe {
  constructor(options = {}) {
    this.resolveReference = options.resolveReference;
    this.probe = options.probe;
    this.readRuntimeEpoch = options.readRuntimeEpoch;
    this.recoverMissing = options.recoverMissing;
    this.onChanged = options.onChanged ?? (() => {});
    this.states = new Map();
    this.logicalIds = new Map();
    this.routeWrites = new Map();
    this.inFlight = new Map();
    this.messagePreparations = new Map();
    this.openSessions = new Set();
    this.ordinaryMessageEpoch = options.ordinaryMessageEpoch;
    this.assertOrdinarySendAllowed = options.assertOrdinarySendAllowed;
    this.observed = options.observed ?? (() => true);
    this.canWarm = options.canWarm ?? (() => true);
    if (typeof this.resolveReference !== "function" || typeof this.probe !== "function") {
      throw new TypeError("Session binding readiness requires resolveReference() and probe().");
    }
    this.preparations = new SessionPreparationCoordinator({
      resolveReference: this.resolveReference,
      verify: sessionId => this.verify(sessionId, { prepareUnprompted: true }),
      reconcile: sessionId => this.verify(sessionId, { reconcileOnly: true }),
      invalidate: reference => this.invalidateBinding(reference, { preservePreparation: true }),
      onChanged: this.onChanged,
      persistence: options.preparationPersistence,
      ...options.preparationLimits
    });
  }

  readiness(logicalSessionId, bindingId) {
    const record = this.states.get(logicalSessionId);
    if (!record || record.bindingId !== bindingId) return undefined;
    return record.readiness;
  }

  activeReference(sessionId) {
    const record = this.states.get(sessionId) ?? this.states.get(this.logicalIds.get(sessionId));
    return record?.readiness === null && this.#runtimeCurrent(record.reference) ? record.reference : null;
  }

  activeProviderReference(providerId, providerSessionId) {
    for (const record of this.states.values()) {
      const reference = record.reference;
      if (record.readiness === null && reference.providerId === providerId &&
          reference.providerSessionId === providerSessionId && this.#runtimeCurrent(reference)) return reference;
    }
    return null;
  }

  #runtimeCurrent(reference) {
    return !this.readRuntimeEpoch || this.readRuntimeEpoch(reference) === reference.readinessRuntimeEpoch;
  }

  #forget(logicalSessionId) {
    const record = this.states.get(logicalSessionId);
    if (record) this.logicalIds.delete(record.sessionId);
    this.states.delete(logicalSessionId);
  }

  async withRouteWrite(logicalSessionId, write) {
    this.routeWrites.set(logicalSessionId, (this.routeWrites.get(logicalSessionId) ?? 0) + 1);
    this.#invalidateAttempts(attempt => (attempt.reference.logicalSessionId ?? attempt.reference.sessionId) === logicalSessionId);
    this.#forget(logicalSessionId);
    try {
      return await write();
    } finally {
      const remaining = this.routeWrites.get(logicalSessionId) - 1;
      if (remaining) this.routeWrites.set(logicalSessionId, remaining);
      else this.routeWrites.delete(logicalSessionId);
    }
  }

  #routeBlocked(reference) {
    return this.routeWrites.has(reference.logicalSessionId ?? reference.sessionId)
      || Boolean(reference.metadata?.logicalRoute?.transitionState);
  }

  dispatchGuard(reference) {
    const session = reference.logicalSessionId ?? reference.sessionId;
    const binding = reference.bindingId ?? reference.providerBindingId ?? reference.providerSessionId;
    const verified = this.states.get(session);
    return () => {
      if (!verified || verified.bindingId !== binding || verified.routingVersion !== reference.routingVersion
          || verified.readiness !== null || this.states.get(session)?.bindingProof !== verified.bindingProof || !this.#runtimeCurrent(verified.reference)) {
        throw Object.assign(new Error("Session binding changed before message submission."), {
          code: "SESSION_BINDING_CHANGED", dispatchState: "not_sent"
        });
      }
    };
  }

  scheduleOpenScopeRefresh() {
    if (!this.openSessions.size) return;
    if (this.refreshTimer) { this.refreshRequested = true; return; }
    this.refreshTimer = setTimeout(async () => {
      try {
        for (const id of this.openSessions) {
          const previous = this.activeReference(id);
          if (!previous || !this.observed(id, previous.logicalSessionId)) { this.openSessions.delete(id); continue; }
          const epoch = this.ordinaryMessageEpoch?.(previous);
          if (epoch === null || (previous.ordinaryScopeEpoch != null && previous.ordinaryScopeEpoch === epoch)) continue;
          try {
            const reference = await this.resolveReference(id, { prepareMessage: true });
            if (this.activeReference(id) === previous && sessionReadinessStamp(previous) === sessionReadinessStamp(reference))
              this.#set(reference, reference.bindingId, null, false);
          } catch (error) {
            if (error.code === "SESSION_NOT_FOUND" && this.activeReference(id) === previous) {
              this.#forget(previous.logicalSessionId ?? id);
              this.openSessions.delete(id);
              continue;
            }
            console.warn("[session-context-refresh]", id, error.code ?? error.name);
          }
        }
      } finally {
        this.refreshTimer = null;
        if (this.refreshRequested) {
          this.refreshRequested = false;
          this.scheduleOpenScopeRefresh();
        }
      }
    }, 100);
    this.refreshTimer.unref();
  }

  async prepareForDispatch(reference) {
    this.assertOrdinarySendAllowed?.(reference);
    const id = reference.sessionId;
    let current = this.activeReference(id);
    if (!this.canWarm(current ?? reference)) {
      if (current?.ordinaryScopeEpoch != null && this.ordinaryMessageEpoch(current) !== current.ordinaryScopeEpoch)
        return this.resolveReference(id, { prepareMessage: true });
      return reference;
    }
    if (!current) {
      const verified = await this.verify(id, { reuseReady: true });
      if (!verified.ready) return reference;
      current = this.activeReference(id);
    }
    if (!current || current.bindingId !== reference.bindingId || current.routingVersion !== reference.routingVersion)
      throw supersededDispatch();
    this.assertOrdinarySendAllowed?.(current);
    const epoch = this.ordinaryMessageEpoch?.(current);
    if (epoch == null || !current.waitingForContext && current.ordinaryScopeEpoch === epoch) return current;
    const assertBinding = this.dispatchGuard(current);
    const prepared = await this.resolveReference(id, { prepareMessage: true });
    this.assertOrdinarySendAllowed?.(prepared);
    const {session, logicalRoute} = prepared.metadata ?? {};
    if (session?.archived || session?.deletedAt || session?.deleting || logicalRoute?.archived || logicalRoute?.deletedAt || logicalRoute?.deleting)
      throw Object.assign(new Error("Session is not available."), {code:"SESSION_NOT_AVAILABLE", statusCode:409, dispatchState:"not_sent"});
    assertBinding();
    if (sessionReadinessStamp(current) !== sessionReadinessStamp(prepared))
      throw supersededDispatch();
    this.#set(prepared, prepared.bindingId, null, false);
    return this.activeReference(id);
  }

  async warmForOpen(sessionId) {
    const cached = this.activeReference(sessionId);
    if (cached) {
      this.openSessions.add(cached.sessionId);
      if (this.ordinaryMessageEpoch && cached.ordinaryScopeEpoch !== this.ordinaryMessageEpoch(cached)) this.scheduleOpenScopeRefresh();
      return { ready: true, cached: true };
    }
    const started = Date.now();
    const result = await this.#prepareMessage(sessionId, { warming: true });
    console.info("[session-open-warmup]", JSON.stringify({ sessionId, startedAtMs: started,
      durationMs: Date.now() - started, ready: result.ready, skipped: result.skipped === true }));
    if (result.ready) this.openSessions.add(this.activeReference(sessionId)?.sessionId ?? sessionId);
    return result;
  }

  #prepareMessage(sessionId, options) {
    const existing = this.messagePreparations.get(sessionId) ?? this.messagePreparations.get(options.logicalSessionId);
    if (existing) return existing;
    const keys = new Set([sessionId]);
    if (options.logicalSessionId) keys.add(options.logicalSessionId);
    const flight = this.#verifyResolved(sessionId, options).finally(() => {
      for (const key of keys) this.messagePreparations.delete(key);
    });
    for (const key of keys) this.messagePreparations.set(key, flight);
    return flight;
  }

  async verify(sessionId, options = {}) {
    if (!options.reuseReady) return this.#verifyResolved(sessionId, options);
    const prepared = await this.#prepareMessage(sessionId, options);
    // A page can skip speculative work. An actual delivery still uses the
    // ordinary verification/recovery contract for that binding.
    if (prepared.skipped || (prepared.needsRecovery && options.triggerDeliveryId)) return this.#prepareMessage(sessionId, options);
    return prepared;
  }

  async #verifyResolved(sessionId, options) {
    const reference = await this.resolveReference(sessionId);
    const logicalSessionId = reference.logicalSessionId ?? reference.sessionId;
    const bindingId = reference.bindingId ?? reference.providerBindingId ?? reference.providerSessionId;
    if (this.#routeBlocked(reference)) return transitionInProgress();
    if (options.warming && (!this.canWarm(reference) || this.readiness(logicalSessionId, bindingId)))
      return { ready: false, skipped: true };
    const stamp = sessionReadinessStamp(reference);
    const key = `${logicalSessionId}:${bindingId}:${stamp}:${options.reconcileOnly === true ? "reconcile" : "verify"}`;
    const cachedReadiness = this.readiness(logicalSessionId, bindingId);
    if (options.reuseReady === true && cachedReadiness === null
        && this.states.get(logicalSessionId)?.stamp === stamp) {
      return Object.freeze({ ready: true, readiness: null, outcome: null, cached: true });
    }
    const existing = this.inFlight.get(key);
    if (existing) return existing.promise;

    // Every dispatch still probes the concrete Provider binding. Once this
    // exact binding has been verified ready, keep that last known presentation
    // state while the repeated safety probe runs; publishing VERIFYING here
    // briefly replaces the macOS composer with its read-only state after every
    // message. A missing, changed, or previously failed binding still exposes
    // VERIFYING until the probe settles.
    if (!options.warming && (cachedReadiness !== null
        || this.states.get(logicalSessionId)?.stamp !== stamp)) {
      // The queued message already exposes preparation. Publishing transient
      // probe changes would persist a session revision at each step.
      this.#set(reference, bindingId, VERIFYING, !options.triggerDeliveryId);
    }
    const attempt = { reference, bindingId, cancelled: false, promise: null };
    const operation = this.#verify(reference, bindingId, attempt, options).finally(() => {
      if (this.inFlight.get(key) === attempt) this.inFlight.delete(key);
    });
    attempt.promise = operation;
    this.inFlight.set(key, attempt);
    return operation;
  }

  invalidateBinding(reference, options = {}) {
    const logicalSessionId = reference?.logicalSessionId ?? reference?.sessionId;
    const bindingId = reference?.bindingId
      ?? reference?.providerBindingId
      ?? reference?.providerSessionId;
    if (!logicalSessionId || !bindingId) return false;
    if (!options.preservePreparation) this.preparations.invalidateWhere(value =>
      (value.logicalSessionId ?? value.sessionId) === logicalSessionId
      && (value.bindingId ?? value.providerBindingId ?? value.providerSessionId) === bindingId);
    this.#invalidateAttempts((attempt) =>
      (attempt.reference.logicalSessionId ?? attempt.reference.sessionId) === logicalSessionId
      && attempt.bindingId === bindingId);
    const current = this.states.get(logicalSessionId);
    if (!current || current.bindingId !== bindingId) return false;
    this.#forget(logicalSessionId);
    this.onChanged(current.sessionId);
    return true;
  }

  invalidateProvider(providerId, options = {}) {
    // A readiness transition alone does not prove a new Provider process epoch.
    this.preparations.invalidateWhere(reference => reference.providerId === providerId,
      { runtimeChanged: options.runtimeChanged === true });
    this.#invalidateAttempts((attempt) => attempt.reference.providerId === providerId);
    for (const [logicalSessionId, record] of this.states) {
      if (record.providerId !== providerId) continue;
      this.#forget(logicalSessionId);
      this.onChanged(record.sessionId);
    }
  }

  #invalidateAttempts(matches) {
    for (const [key, attempt] of this.inFlight) {
      if (!matches(attempt)) continue;
      attempt.cancelled = true;
      this.inFlight.delete(key);
    }
  }

  async #verify(reference, bindingId, attempt, options) {
    const notify = !options.warming && !options.triggerDeliveryId;
    try {
      const outcome = await this.probe(reference.sessionId, {
        purpose: "binding-readiness-probe",
        bindingReadinessProbe: true,
        logicalSessionId: reference.logicalSessionId ?? null,
        providerBindingId: bindingId,
        ...(options.reconcileOnly === true ? { reconcileOnly: true } : {})
      }, reference);
      const current = await this.resolveReference(reference.sessionId, { prepareMessage: outcome?.ready !== false });
      if (this.#routeBlocked(current)) return transitionInProgress();
      if (attempt.cancelled) return supersededVerification();
      const currentBindingId = current.bindingId
        ?? current.providerBindingId
        ?? current.providerSessionId;
      const proved = { ...reference, readinessRuntimeEpoch: outcome?.runtimeEpoch ?? reference.readinessRuntimeEpoch };
      if (currentBindingId !== bindingId || sessionReadinessStamp(proved) !== sessionReadinessStamp(current)) {
        const readiness = unavailable(
          "SESSION_BINDING_CHANGED",
          "The Provider Session binding changed while it was being verified. Please retry."
        );
        if (!options.warming) this.#set(current, currentBindingId, readiness, notify);
        return Object.freeze({ ready: false, readiness });
      }
      if (outcome?.ready === false) {
        const readiness = unavailable(outcome.reasonCode ?? "PROVIDER_RESUME_OUTCOME_UNKNOWN",
          "The previous Provider operation cannot yet be confirmed. No message was resent.");
        if (!options.warming) this.#set(reference, bindingId, readiness, notify);
        return Object.freeze({ ready: false, readiness, outcome: outcome ?? null });
      }
      this.#set(current, bindingId, null, notify);
      return Object.freeze({ ready: true, readiness: null, outcome: outcome ?? null });
    } catch (error) {
      if (attempt.cancelled) return supersededVerification();
      if (options.warming && isMissingProviderSession(error))
        return { ready: false, needsRecovery: true };
      const unprompted = !options.triggerDeliveryId && error?.canRecreateUnprompted === true
        && !reference.metadata?.session?.executionTurn && isMissingProviderSession(error);
      if (unprompted && (!options.prepareUnprompted || error.dispatchState !== "not_sent"
          || !["assistantChat", "projectChat"].includes(reference.metadata?.session?.sessionKind))) {
        const readiness = unavailable(error.code, "首次发送时将重新检查会话。");
        this.#set(reference, bindingId, readiness);
        return { ready: false, needsRecovery: true, readiness };
      }
      if (!options.recoveryAttempted && this.recoverMissing && isMissingProviderSession(error)) {
        this.#set(reference, bindingId, unavailable("BINDING_RECOVERING", "正在准备会话。"), notify);
        try {
          const recovered = await this.recoverMissing({
            reference, error, triggerDeliveryId: options.triggerDeliveryId ?? null,
            ...(unprompted && { prepareUnprompted: true })
          });
          const current = recovered ?? await this.resolveReference(reference.sessionId);
          const nextBindingId = current.bindingId ?? current.providerBindingId ?? current.providerSessionId;
          if (nextBindingId === bindingId) throw Object.assign(new Error("恢复未产生新的会话绑定。"), { code: "SESSION_RECOVERY_INCOMPLETE" });
          const result = await this.#verifyResolved(reference.sessionId, { ...options, recoveryAttempted: true, reconcileOnly: false });
          return Object.freeze({ ...result, recoveredBindingId: nextBindingId });
        } catch (cause) {
          error = cause;
        }
      }
      const readiness = unavailable(
        error?.code ?? "PROVIDER_SESSION_UNAVAILABLE",
        providerUnavailableMessage(error)
      );
      // A transient write must not poison the binding or keep it verifying forever.
      if (!options.warming && error?.code === "SESSION_BUSY") {
        const id = reference.logicalSessionId ?? reference.sessionId;
        if (this.readiness(id, bindingId) === VERIFYING) {
          this.#forget(id);
          if (notify) this.onChanged(reference.sessionId);
        }
      } else if (!options.warming) this.#set(reference, bindingId, readiness, notify);
      return Object.freeze({ ready: false, readiness });
    }
  }

  #set(reference, bindingId, readiness, notify = true) {
    const logicalSessionId = reference.logicalSessionId ?? reference.sessionId;
    const current = this.states.get(logicalSessionId);
    const stamp = sessionReadinessStamp(reference);
    if (current?.bindingId === bindingId && current.readiness === readiness && current.stamp === stamp
        && current.reference?.ordinaryScopeEpoch === reference.ordinaryScopeEpoch
        && current.reference?.ordinaryDispatch?.epoch === reference.ordinaryDispatch?.epoch
        && current.reference?.preparedMessagePolicy?.executionPolicy === reference.preparedMessagePolicy?.executionPolicy) return;
    if (current?.sessionId !== reference.sessionId) this.#forget(logicalSessionId);
    this.logicalIds.set(reference.sessionId, logicalSessionId);
    this.states.set(logicalSessionId, Object.freeze({
      sessionId: reference.sessionId,
      providerId: reference.providerId,
      bindingId,
      routingVersion: reference.routingVersion,
      // A cache refresh can replace the reference while the same verified binding is in use.
      // Invalidation removes the record, so re-verification always creates a new proof.
      bindingProof: readiness === null && current?.readiness === null && current.stamp === stamp
        ? current.bindingProof : Symbol(),
      reference: readiness === null ? reference : null,
      stamp,
      readiness
    }));
    if (notify) this.onChanged(reference.sessionId);
  }
}

function unavailable(code, message) {
  return Object.freeze({ state: "not_ready", reasonCode: code, message, retryable: true });
}

function supersededDispatch() {
  return Object.assign(new Error("Session changed while preparing the message."), { code: "SESSION_BINDING_CHANGED", dispatchState: "not_sent" });
}

function transitionInProgress() {
  return Object.freeze({ ready: false, readiness: unavailable(
    "WORKSPACE_TRANSITION_IN_PROGRESS", "会话正在切换工作区或恢复绑定。"
  ) });
}

function supersededVerification() {
  return Object.freeze({ ready: false, readiness: unavailable(
    "BINDING_VERIFICATION_SUPERSEDED",
    "The Provider runtime changed during verification. Please verify this Session again."
  ) });
}

function providerUnavailableMessage(error) {
  const code = String(error?.code ?? "");
  if (code === "PROVIDER_RPC_TIMEOUT") {
    return "Provider Session verification timed out; the remote result is unknown. Retry verification without resending the message.";
  }
  if ([
    "PROVIDER_SESSION_UNAVAILABLE", "PROVIDER_EMPTY_THREAD_UNRECOVERABLE",
    "SESSION_NOT_FOUND", "THREAD_NOT_FOUND"
  ].includes(code)) {
    return "The Provider Session no longer exists or cannot be reached. Retry or recover this Session.";
  }
  const message = String(error?.message ?? "").replace(/\s+/g, " ").trim();
  return message || "The Provider Session is unavailable. Please retry.";
}
