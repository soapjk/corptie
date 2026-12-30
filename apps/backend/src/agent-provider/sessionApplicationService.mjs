import { unsupportedAudio } from "../application/voiceClip.mjs";
import { providerFileMessage } from "../application/conversationFile.mjs";
import { logError } from "../utils/errorDiagnostics.mjs";
import { randomUUID } from "node:crypto";
import { usesFixedToolGateway } from "./toolSchemaCapabilities.mjs";
import { logSessionMessageLatency } from "../utils/sessionMessageLatency.mjs";
import { AGENT_PROVIDER_CAPABILITIES, AgentProviderNotFoundError, AgentProviderCapabilityError, providerSupports, validateConversationSendReceipt } from "./contracts.mjs";
import { measureStartup } from "../utils/startupTiming.mjs";
import { SingleFlight } from "../utils/singleFlight.mjs";
import { SessionContextDelivery } from "../application/sessionContextDelivery.mjs";
import { validateEntityName } from "../domain/projectTaskValidation.mjs";
import { SESSION_COMMAND_CATALOG, validateSessionCommand, sessionCommandAvailability,
  sessionCommandPermissions, sessionCommandError } from "../commands/sessionCommandCatalog.mjs";

export class SessionNotFoundError extends Error {
  constructor(sessionId) {
    super(`Session not found: ${sessionId}`);
    this.name = "SessionNotFoundError";
    this.code = "SESSION_NOT_FOUND";
    this.sessionId = sessionId;
  }
}

export class SessionApplicationService {
  constructor(options = {}) {
    this.registry = options.registry;
    this.eraseSession = options.eraseSession;
    this.prepareProviderHistory = options.prepareProviderHistory;
    this.updateHistoryDelivery = options.updateHistoryDelivery;
    this.resolveExecutionPolicy = options.resolveExecutionPolicy ?? (() => null);
    this.coordinationTurns = options.coordinationTurns ?? null;
    this.goalCommand = options.goalCommand;
    this.resolveCreationDefaults = options.resolveCreationDefaults ?? ((providerId, input) => ({ providerId, input }));
    this.resolveSessionReference = options.resolveSessionReference;
    this.resolveSessionBinding = options.resolveSessionBinding ?? null;
    this.bindCreatedSession = options.bindCreatedSession ?? null;
    this.removeSessionBinding = options.removeSessionBinding ?? null;
    this.resolveRenameReference = options.resolveRenameReference ?? (id => this.referenceFor(id));
    this.persistRenamedSession = options.persistRenamedSession ?? null;
    this.persistModelSelection = options.persistModelSelection ?? null;
    this.persistPermissions = options.persistPermissions;
    this.publishedContexts = options.publishedContexts;
    this.ordinaryContexts = new WeakMap();
    this.resolveMessageContext = options.resolveMessageContext ?? null;
    this.standaloneMemoryAudit = options.standaloneMemoryAudit;
    this.observeMemoryDispatch = options.observeMemoryDispatch ?? null;
    this.assertMessageDispatchAllowed = options.assertMessageDispatchAllowed ?? null;
    this.recoverUnavailableSession = options.recoverUnavailableSession ?? null;
    this.toolHostService = options.toolHostService ?? null;
    this.toolMaterializationPort = options.toolMaterializationPort ?? null;
    this.resolveRequiredToolDomains = options.resolveRequiredToolDomains ?? (() => []);
    this.observeLifecycle = options.observeLifecycle ?? (() => {});
    this.toolReadinessFlights = new SingleFlight();
    this.contextDelivery = new SessionContextDelivery();
    if (!this.registry) throw new TypeError("SessionApplicationService requires an Agent Provider Registry.");
    if (typeof this.resolveSessionReference !== "function") {
      throw new TypeError("SessionApplicationService requires resolveSessionReference().");
    }
  }

  listModels(providerId, context = {}) {
    try {
      return this.registry.invoke(
        providerId,
        AGENT_PROVIDER_CAPABILITIES.MODEL_LIST,
        context
      );
    } catch (error) {
      // Unknown providers must not crash the process. Frontends may still
      // request models for a legacy / unregistered provider id; degrade to an
      // empty model list so the caller can fall back gracefully.
      if (error instanceof AgentProviderNotFoundError) {
        return { models: [], currentModel: null, currentReasoningLevel: null };
      }
      throw error;
    }
  }

  async listModelsForSession(sessionId, context = {}) {
    const reference = await this.referenceFor(sessionId);
    const catalog = await this.listModels(reference.providerId, context);
    const session = reference.metadata?.session ?? null;
    const currentModel = session?.external?.currentModel ?? catalog?.currentModel ?? null;
    const models = Array.isArray(catalog?.models) ? catalog.models : [];
    const modelDefault = models.find(model => model.id === currentModel)?.defaultReasoningLevel;
    return {
      providerId: reference.providerId,
      providerName: this.registry.get(reference.providerId).descriptor.displayName,
      models,
      defaultModel: catalog?.currentModel ?? null,
      defaultReasoningLevel: catalog?.currentReasoningLevel ?? null,
      currentModel,
      currentServiceTier: session?.external?.currentServiceTier ?? null,
      currentReasoningLevel: session?.external?.currentReasoningLevel ?? modelDefault
        ?? (currentModel === catalog?.currentModel ? catalog?.currentReasoningLevel ?? null : null)
    };
  }

  // Keep process-local objects out of the Tool Host, policy and Store contracts.
  async createSession(providerId, input = {}, { startupTiming, runtimeWarmup, ...context } = {}) {
    if (context.forkSource && context.forkSource.reference?.providerId !== providerId) {
      throw new TypeError("A conversation fork must retain its Provider.");
    }
    // Rebinding/recovery reuses an existing product title; it is not a rename.
    if (context.deferSessionBinding !== true && input.title !== undefined) {
      validateEntityName(input.title, "title", "Chat");
    }
    if (Object.prototype.hasOwnProperty.call(input, "avatarPath")) {
      const error = new TypeError("Session avatars are not supported; sessions inherit their Agent avatar.");
      error.code = "SESSION_AVATAR_UNSUPPORTED";
      throw error;
    }
    // All new product Sessions share this policy. Forks retain source runtime.
    if (!context.forkSource) ({ providerId, input } = await measureStartup(startupTiming, "session.resolve-defaults", () => this.resolveCreationDefaults(providerId, input, context)));
    await this.resolveExecutionPolicy({ context });
    const provider = this.registry.get(providerId);
    context.signal?.throwIfAborted();
    const preparedInput = typeof provider.prepareSessionInput === "function"
      ? await measureStartup(startupTiming, "session.prepare-input", () => provider.prepareSessionInput(input, context))
      : input;
    // Reserve the route identity before the Provider can request its MCP list.
    // The existing route transaction activates it only after a successful bind.
    const reserve = !context.deferSessionBinding && context.actorId && this.bindCreatedSession
      && this.toolHostService && usesFixedToolGateway(this.registry, providerId);
    if (reserve) context = { ...context, reservedBindingId: `binding:${randomUUID()}` };
    return this.#createAndBind(providerId, preparedInput, context, startupTiming, runtimeWarmup);
  }

  async #createAndBind(providerId, preparedInput, context, startupTiming, runtimeWarmup) {
    const hasPreparedToolHost = Object.prototype.hasOwnProperty.call(context, "preparedToolHost");
    if (hasPreparedToolHost && context.deferSessionBinding !== true) {
      throw new TypeError("A prepared Tool Host attachment is only valid for an internal route transition.");
    }
    const { forkSource: _forkSource, ...attachmentContext } = context;
    const bootstrapContext = this.#materializationContext({
      ...attachmentContext,
      ...(context.reservedBindingId ? { providerBindingId: context.reservedBindingId } : {}),
      sessionKind: context.sessionKind ?? preparedInput.sessionKind ?? "legacy"
    });
    const toolHost = hasPreparedToolHost
      ? context.preparedToolHost
      : this.toolHostService
        ? await measureStartup(startupTiming, "session.tool-host.prepare", () => this.toolHostService.prepareSession(providerId, {
            purpose: "session-bootstrap",
            ...bootstrapContext
          }))
        : null;
    const forkSource = context.forkSource ?? null;
    const session = await measureStartup(startupTiming, forkSource ? "session.provider.fork" : "session.provider.create", () => this.registry.invoke(
      providerId,
      forkSource ? AGENT_PROVIDER_CAPABILITIES.SESSION_FORK : AGENT_PROVIDER_CAPABILITIES.SESSION_CREATE,
      toolHost ? { ...preparedInput, toolHost } : preparedInput,
      runtimeWarmup && !forkSource ? { ...context, runtimeWarmup } : context
    ));
    // A broken adapter may return the source itself. Never bind or run
    // creation rollback (which deletes the native thread) against that source.
    if (forkSource && [session.id, session.external?.threadId, session.external?.sessionId].some(
      id => id && [forkSource.reference.providerSessionId, forkSource.reference.sessionId].includes(id))) {
      throw Object.assign(new Error("The Provider did not create an independent thread."), { code: "FORK_IDENTITY_UNVERIFIED" });
    }
    let reference = null;
    try {
      reference = this.bindCreatedSession && context.deferSessionBinding !== true
        ? await measureStartup(startupTiming, "session.store.bind", () => this.bindCreatedSession({ providerId, session, input: preparedInput, context }))
        : null;
    } catch (error) {
      // A database write may have committed despite its missing acknowledgement.
      // Preserve the Provider resource until the durable startup/binding receipt
      // can be reconciled; deleting it here would destroy a valid committed route.
      if (unknownPersistenceOutcome(error)) throw error;
      // A failed bind can leave a persisted projection without an executable
      // route. Remove only this newly created resource, preserving the cause.
      const failedReference = {
        sessionId: context.reservedSessionId ?? session.id,
        providerId,
        providerSessionId: session.external?.sessionId ?? session.external?.threadId ?? session.id
      };
      let providerResult = false;
      try {
        providerResult = await this.registry.invoke(providerId, AGENT_PROVIDER_CAPABILITIES.SESSION_DELETE, failedReference, context);
      } catch (cleanupError) {
        this.observeLifecycle({ type: "SessionCreationCleanupFailed", providerId, sessionId: session.id, errorCode: cleanupError?.code ?? "PROVIDER_CLEANUP_FAILED" });
      }
      if (this.removeSessionBinding) await this.removeSessionBinding({ reference: failedReference, providerResult, context });
      throw error;
    }
    if (context.deferToolHostFinalization !== true && (!context.reservedBindingId
        || reference?.bindingId !== context.reservedBindingId)) {
      try {
        await measureStartup(startupTiming, "session.tool-host.finalize", () => this.#finalizeCreatedSessionTools(providerId, preparedInput, context, reference));
      } catch (error) {
        // Another committed route now owns this logical Session. Never let stale
        // creation cleanup tombstone or detach the replacement binding.
        if (error?.cause?.code === "SESSION_BINDING_CHANGED" || unknownPersistenceOutcome(error)) throw error;
        const failedReference = {
          sessionId: reference?.sessionId ?? session.id,
          logicalSessionId: reference?.logicalSessionId ?? null,
          bindingId: reference?.bindingId ?? reference?.providerBindingId ?? null,
          providerId,
          providerSessionId: reference?.providerSessionId
            ?? session.external?.sessionId
            ?? session.external?.threadId
            ?? session.id
        };
        let providerResult = false;
        try {
          providerResult = await this.registry.invoke(
            providerId,
            AGENT_PROVIDER_CAPABILITIES.SESSION_DELETE,
            failedReference,
            context
          );
        } catch (cleanupError) {
          this.observeLifecycle({
            type: "SessionCreationCleanupFailed",
            providerId,
            sessionId: failedReference.sessionId,
            errorCode: cleanupError?.code ?? "PROVIDER_CLEANUP_FAILED"
          });
        }
        if (this.removeSessionBinding) {
          try {
            await this.removeSessionBinding({ reference: failedReference, providerResult, context });
          } catch (cleanupError) {
            this.observeLifecycle({
              type: "SessionCreationCleanupFailed",
              providerId,
              sessionId: failedReference.sessionId,
              errorCode: cleanupError?.code ?? "LOCAL_BINDING_CLEANUP_FAILED"
            });
          }
        }
        throw error;
      }
    }
    return this.decorateLifecycleSession(providerId, session, reference);
  }

  async #finalizeCreatedSessionTools(providerId, input, context, reference) {
    const actorId = normalizedText(context.actorId ?? input.toolHost?.actorId);
    if (!reference || !this.toolHostService || !actorId) return;
    if (!this.registry.supports(providerId, AGENT_PROVIDER_CAPABILITIES.TOOL_HOST_ATTACH)) return;
    try {
      await this.ensureActiveBindingToolsReady(reference.sessionId, {
        ...context,
        purpose: "session-create-finalization",
        actorId,
        sessionKind: context.sessionKind ?? input.sessionKind ?? "legacy",
        expectedLogicalSessionId: reference.logicalSessionId ?? null,
        expectedProviderBindingId: reference.bindingId ?? reference.providerBindingId ?? null,
        expectedProviderSessionId: reference.providerSessionId ?? null,
        expectedRoutingVersion: reference.routingVersion ?? null,
        ...((reference.providerSessionId
          && (reference.bindingId ?? reference.providerBindingId)
          && reference.routingVersion != null) ? {
          resolvedReference: {
            ...reference,
            providerId: reference.providerId ?? providerId
          }
        } : {}),
        forceProviderResume: true
      });
    } catch (cause) {
      const error = new Error(`Session Tool Host finalization failed: ${cause?.message ?? cause}`);
      error.code = "SESSION_TOOL_MATERIALIZATION_FAILED";
      error.stage = "tool_host_finalization";
      error.cause = cause;
      throw error;
    }
  }

  // A route transition creates only the target Provider thread. The coordinator
  // subsequently binds that thread to the existing logical Session atomically.
  // Running the ordinary bindCreatedSession hook here would incorrectly create
  // a second logical Session and collide with the original canonical name.
  async createSessionForRouteTransition(providerId, input = {}, context = {}) {
    return this.createSession(providerId, input, {
      ...context,
      deferSessionBinding: true
    });
  }

  async resumeSession(sessionId, context = {}) {
    this.invalidateSessionContext(sessionId);
    const ready = await this.ensureActiveBindingToolsReady(sessionId, {
      ...context,
      purpose: normalizedText(context.purpose) ?? "session-resume",
      forceProviderResume: true
    });
    return this.decorateLifecycleSession(ready.reference.providerId, ready.providerSession, ready.reference);
  }

  async ensureActiveBindingToolsReady(sessionId, context = {}) {
    const reference = context.resolvedReference
      ? normalizeSessionReference(context.resolvedReference, sessionId)
      : await this.referenceFor(sessionId);
    assertWorkerSessionNotArchived(reference);
    assertExpectedBinding(reference, context);
    const executionPolicy = await this.resolveExecutionPolicy({ reference, context });
    const storedSession = reference.metadata?.session ?? context.before ?? null;
    const actorId = normalizedText(storedSession?.agentId) ?? normalizedText(context.actorId);
    const {
      expectedLogicalSessionId: _expectedLogicalSessionId,
      expectedProviderBindingId: _expectedProviderBindingId,
      expectedProviderSessionId: _expectedProviderSessionId,
      expectedRoutingVersion: _expectedRoutingVersion,
      resolvedReference: _resolvedReference,
      forceProviderResume: _forceProviderResume,
      ...providerContext
    } = context;
    const fixed = usesFixedToolGateway(this.registry, reference.providerId);
    if (fixed && !context.forceProviderResume) {
      const current = await this.referenceFor(reference.requestedSessionId ?? reference.sessionId);
      assertSameBinding(reference, current);
      assertSameToolScope(reference, current);
      return { reference: current, providerSession: current.metadata?.session ?? storedSession, materialization: null };
    }
    const readinessContext = this.#materializationContext({
      providerId: reference.providerId,
      ...providerContext,
      ...(executionPolicy === "delegated-session" && { sessionPurpose: "coordinationShadow" }),
      purpose: normalizedText(context.purpose) ?? "session-tool-readiness",
      actorId,
      sessionId: reference.sessionId,
      logicalSessionId: reference.logicalSessionId ?? null,
      sessionKind: storedSession?.sessionKind ?? context.sessionKind ?? "legacy",
      projectId: normalizedText(storedSession?.projectId) ?? normalizedText(context.projectId),
      workerSessionId: normalizedText(storedSession?.workerSessionId) ?? normalizedText(context.workerSessionId),
      ...(reference.bindingId ? { providerBindingId: reference.bindingId } : {})
    });
    const attachesToolHost = Boolean(this.toolHostService
      && readinessContext.actorId
      && this.registry.supports(
        reference.providerId,
        AGENT_PROVIDER_CAPABILITIES.TOOL_HOST_ATTACH
      ));
    const key = [
      reference.logicalSessionId ?? reference.sessionId,
      reference.bindingId ?? "unbound",
      reference.providerSessionId,
      reference.routingVersion ?? "unversioned",
      normalizedText(readinessContext.actorId) ?? "actorless",
      normalizedText(readinessContext.projectId) ?? "workless",
      normalizedText(readinessContext.workerSessionId) ?? "taskless",
      readinessContext.activeTurn === true ? "active-turn" : "idle-turn",
      readinessContext.sessionKind,
      context.forceProviderResume === true ? "forced-resume" : "readiness",
      attachesToolHost ? "attachment" : "gate",
      ...readinessContext.desiredToolDomains
    ].join("\0");
    const lookupSessionId = reference.requestedSessionId
      ?? reference.logicalSessionId
      ?? reference.sessionId;
    let ownsPreparation = false;
    const ready = await this.toolReadinessFlights.run(key, () => {
      ownsPreparation = true;
      return this.#prepareActiveBindingTools(reference, readinessContext, { ...context, lookupSessionId });
    });
    if (ownsPreparation) return ready;
    // Every joining waiter owns its route/scope fences, even when another lifecycle
    // purpose performed the shared Provider preparation.
    const current = await this.referenceFor(lookupSessionId);
    assertSameBinding(reference, current);
    assertSameToolScope(reference, current);
    assertExpectedBinding(current, context);
    await this.#ensureDomains(readinessContext, readinessContext.desiredToolDomains);
    const finalReference = await this.referenceFor(lookupSessionId);
    assertSameBinding(current, finalReference);
    assertSameToolScope(current, finalReference);
    assertExpectedBinding(finalReference, context);
    return ready;
  }

  async #prepareActiveBindingTools(reference, readinessContext, options) {
    const desiredDomains = readinessContext.desiredToolDomains;
    const canAttach = this.toolHostService
      && readinessContext.actorId
      && this.registry.supports(reference.providerId, AGENT_PROVIDER_CAPABILITIES.TOOL_HOST_ATTACH);
    let preparedMaterialization = null;
    if (options.forceProviderResume !== true) {
      try {
        const materialization = await this.#ensureDomains(readinessContext, desiredDomains);
        const current = await this.referenceFor(options.lookupSessionId ?? reference.sessionId);
        assertSameBinding(reference, current);
        assertSameToolScope(reference, current);
        assertExpectedBinding(current, options);
        return Object.freeze({
          reference: current,
          providerSession: current.metadata?.session ?? null,
          materialization
        });
      } catch (error) {
        if (!canAttach || !providerObservationCanBeRepaired(error)) throw error;
        preparedMaterialization = error.preparedMaterialization ?? null;
      }
    }
    const toolHost = canAttach
      ? await this.toolHostService.prepareSession(reference.providerId, readinessContext, {
        preparedMaterialization
      })
      : null;
    const preparedReference = await this.referenceFor(
      options.lookupSessionId ?? reference.sessionId
    );
    assertSameBinding(reference, preparedReference);
    assertSameToolScope(reference, preparedReference);
    assertExpectedBinding(preparedReference, options);
    let providerSession = reference.metadata?.session ?? null;
    if (toolHost || options.forceProviderResume === true) {
      this.registry.requireCapability(reference.providerId, AGENT_PROVIDER_CAPABILITIES.SESSION_RESUME);
      providerSession = await this.registry.invoke(
        reference.providerId,
        AGENT_PROVIDER_CAPABILITIES.SESSION_RESUME,
        reference,
        toolHost ? { ...readinessContext, toolHost } : readinessContext
      );
    }
    if (toolHost?.materialization?.status === "applying") {
      await this.toolHostService.confirmPreparedSession(toolHost, {
        refresh: async () => {
          const current = await this.referenceFor(options.lookupSessionId ?? reference.sessionId);
          assertSameBinding(reference, current);
          assertSameToolScope(reference, current);
          assertExpectedBinding(current, options);
          providerSession = await this.registry.invoke(reference.providerId,
            AGENT_PROVIDER_CAPABILITIES.SESSION_RESUME, current, { ...readinessContext, toolHost, retryToolRefresh: true });
        }
      });
    }
    const materialization = await this.#ensureDomains(readinessContext, desiredDomains);
    const current = await this.referenceFor(options.lookupSessionId ?? reference.sessionId);
    assertSameBinding(reference, current);
    assertSameToolScope(reference, current);
    assertExpectedBinding(current, options);
    return Object.freeze({
      reference: current,
      providerSession: providerSession ?? current.metadata?.session ?? null,
      materialization
    });
  }

  async prepareExecution(sessionId, context = {}) {
    const reference = await this.referenceFor(sessionId);
    this.registry.requireCapability(
      reference.providerId,
      AGENT_PROVIDER_CAPABILITIES.SESSION_EXECUTION_PREPARE
    );
    const storedSession = reference.metadata?.session ?? null;
    const actorId = normalizedText(context.actorId ?? storedSession?.agentId);
    const materializationContext = this.#materializationContext({
      actorId, providerId: reference.providerId,
      purpose: "session",
      sessionKind: storedSession?.sessionKind ?? context.sessionKind ?? "legacy",
      sessionPurpose: storedSession?.sessionPurpose,
      projectId: storedSession?.projectId ?? context.projectId ?? null,
      workerSessionId: storedSession?.workerSessionId ?? context.workerSessionId ?? null,
      sessionId: reference.sessionId,
      logicalSessionId: reference.logicalSessionId ?? null,
      ...(reference.bindingId ?? reference.providerBindingId
        ? { providerBindingId: reference.bindingId ?? reference.providerBindingId }
        : {})
    });
    try {
      await this.#ensureRequiredDomains(materializationContext);
    } catch (error) {
      if (!providerObservationCanBeRepaired(error)) throw error;
      // Generated MCP receipts may only become observable after resuming the
      // Provider with the prepared attachment. Use the same gate as dispatch.
      const ready = await this.ensureActiveBindingToolsReady(sessionId, {
        expectedProviderBindingId: reference.bindingId ?? reference.providerBindingId
      });
      assertSameBinding(reference, ready.reference);
      assertSameToolScope(reference, ready.reference);
    }
    const toolHost = this.toolHostService && actorId
      ? await this.toolHostService.prepareSession(reference.providerId, materializationContext)
      : null;
    return this.registry.invoke(
      reference.providerId,
      AGENT_PROVIDER_CAPABILITIES.SESSION_EXECUTION_PREPARE,
      reference,
      toolHost
        ? { ...context, ...materializationContext, toolHost }
        : { ...context, ...materializationContext }
    );
  }

  // Readiness belongs to the concrete Session binding, not to its owning Task
  // or to the Provider process as a whole. Every adapter must implement the
  // same probe contract using its own authoritative protocol operation.
  async probeBindingReadiness(sessionId, context = {}, resolvedReference) {
    const reference = resolvedReference ?? await this.referenceFor(sessionId);
    if (context.reconcileOnly === true
        && this.registry.get(reference.providerId).descriptor.metadata?.bindingReadiness?.reconciliation !== "local-proof") {
      return { ready: false, reasonCode: "PROVIDER_RECONCILIATION_UNSUPPORTED" };
    }
    return this.registry.invoke(
      reference.providerId,
      AGENT_PROVIDER_CAPABILITIES.SESSION_BINDING_PROBE,
      reference,
      context
    );
  }

  async deleteSession(sessionId, context = {}) {
    this.invalidateSessionContext(sessionId);
    if (this.eraseSession) return this.eraseSession(sessionId, context, this);
    return this.#deleteSession(sessionId, context, false);
  }

  async compensateStartupSession(sessionId, context) {
    return this.#deleteSession(sessionId, context, false);
  }

  async deleteSessionForWorkerSessionDeletion(sessionId, context = {}) {
    return this.deleteSession(sessionId, context);
  }

  async #ensureRequiredDomains(context) {
    return this.#ensureDomains(context, this.resolveRequiredToolDomains(context));
  }

  async #ensureDomains(context, domains) {
    if (context.sessionPurpose === "coordinationShadow" || usesFixedToolGateway(this.registry, context.providerId)) return null;
    if (!this.toolMaterializationPort) return null;
    const requestedDomains = Array.isArray(domains) ? domains : [];
    const logicalSessionId = normalizedText(context.logicalSessionId ?? context.sessionId);
    if (!logicalSessionId) {
      const error = new Error("Required Tool domains need an authenticated logical Session.");
      error.code = "SESSION_BINDING_CHANGED";
      throw error;
    }
    const boundary = {
      turnExecutionId: context.turnExecutionId ?? context.turnId ?? null,
      purpose: context.purpose,
      activeTurn: context.activeTurn === true,
      ...(context.allowPendingProviderObservation === true
        ? { allowPendingProviderObservation: true }
        : {})
    };
    if (requestedDomains.length > 0) {
      return this.toolMaterializationPort.ensureDomainsApplied(
        logicalSessionId,
        requestedDomains,
        boundary
      );
    }
    return typeof this.toolMaterializationPort.ensureCurrentApplied === "function"
      ? this.toolMaterializationPort.ensureCurrentApplied(logicalSessionId, boundary)
      : null;
  }

  #materializationContext(context = {}) {
    const { forkSource: _forkSource, ...attachmentContext } = context;
    const required = this.resolveRequiredToolDomains(context);
    const desired = Array.isArray(context.desiredToolDomains) ? context.desiredToolDomains : [];
    return {
      ...attachmentContext,
      desiredToolDomains: [...new Set([
        ...desired,
        ...(Array.isArray(required) ? required : [])
      ].map((domain) => normalizedText(domain)).filter(Boolean))].sort()
    };
  }

  // Replacement is allowed only after the caller has proved that the old
  // Provider Session never began execution. In that narrow case, a missing or
  // already-deleted Provider thread must not leave a duplicate local Session
  // behind after its replacement is running.
  async deleteUnusableSession(sessionId, context = {}) {
    return this.#deleteSession(sessionId, context, true);
  }

  async #deleteSession(sessionId, context, removeLocalBindingOnProviderFailure) {
    const reference = await this.referenceFor(sessionId);
    await this.coordinationRequests?.cancelForMain(reference.logicalSessionId);
    let providerResult = false;
    let providerError = null;
    try {
      providerResult = await this.registry.invoke(
        reference.providerId,
        AGENT_PROVIDER_CAPABILITIES.SESSION_DELETE,
        reference,
        context
      );
      if (providerResult === false) {
        throw Object.assign(new Error("The Provider did not delete the Session."), {
          code: "PROVIDER_SESSION_DELETE_REJECTED", statusCode: 409
        });
      }
    } catch (error) {
      if (!removeLocalBindingOnProviderFailure) throw error;
      providerError = error;
    }
    if (this.removeSessionBinding) {
      await this.removeSessionBinding({ reference, providerResult, providerError, context });
    }
    return {
      ok: true,
      deleted: true,
      sessionId: reference.sessionId,
      logicalSessionId: reference.logicalSessionId,
      providerId: reference.providerId,
      ...(removeLocalBindingOnProviderFailure ? {
        providerDeleted: providerError === null && providerResult !== false,
        providerErrorCode: providerError?.code ?? null
      } : {})
    };
  }

  async restartSession(sessionId, context = {}) {
    this.invalidateSessionContext(sessionId);
    const reference = await this.referenceFor(sessionId);
    assertWorkerSessionNotArchived(reference);
    const audit = restartAudit(reference, context);
    this.observeLifecycle({ type: "SessionRestartRequested", ...audit });
    try {
      const result = await this.registry.invoke(
        reference.providerId,
        AGENT_PROVIDER_CAPABILITIES.SESSION_RESTART,
        reference,
        context
      );
      this.observeLifecycle({ type: "SessionRestartInvocationCompleted", ...audit, resultStatus: result?.status ?? null });
      return result;
    } catch (error) {
      if (!this.#canReplaceProviderBinding(error)) {
        this.observeLifecycle({ type: "SessionRestartInvocationFailed", ...audit, errorCode: error?.code ?? "SESSION_RESTART_FAILED" });
        throw error;
      }
      try {
        const recovered = await this.recoverUnavailableSession({
          sessionId,
          reference,
          error,
          context: { ...context, recoveryKind: "restart" }
        });
        const recoveredReference = recovered?.reference ?? await this.referenceFor(sessionId);
        const result = {
          status: "completed",
          recovered: true,
          recoveryAction: "provider_binding_replaced",
          sessionId: recoveredReference.sessionId,
          logicalSessionId: recoveredReference.logicalSessionId,
          providerBindingId: recoveredReference.bindingId,
          routingVersion: recoveredReference.routingVersion
        };
        this.observeLifecycle({ type: "SessionRestartInvocationCompleted", ...audit, resultStatus: result.status, recovered: true });
        return result;
      } catch (recoveryError) {
        this.observeLifecycle({ type: "SessionRestartInvocationFailed", ...audit, errorCode: recoveryError?.code ?? "SESSION_RECOVERY_FAILED" });
        throw recoveryError;
      }
    }
  }

  async canEraseSession(sessionId, providers = []) {
    const reference = await this.referenceFor(sessionId);
    return [...new Set([reference.providerId, ...providers])].every(providerId =>
      providerId && this.registry.supports(providerId, AGENT_PROVIDER_CAPABILITIES.SESSION_DELETE));
  }

  async worktreeProcesses(sessionId, options) {
    const reference = await this.referenceFor(sessionId);
    const capability = AGENT_PROVIDER_CAPABILITIES.SESSION_WORKTREE_PROCESSES;
    if (!this.registry.supports(reference.providerId, capability)) return [];
    return this.registry.invoke(reference.providerId, capability, reference, options);
  }

  async disconnectSession(sessionId, context = {}) {
    this.invalidateSessionContext(sessionId);
    const reference = await this.referenceFor(sessionId);
    return this.registry.invoke(
      reference.providerId,
      AGENT_PROVIDER_CAPABILITIES.SESSION_DISCONNECT,
      reference,
      context
    );
  }

  async renameSession(sessionId, title, context = {}) {
    const reference = await this.resolveRenameReference(sessionId);
    const normalizedTitle = validateEntityName(title, "title", "Chat");
    if (this.persistRenamedSession) return this.persistRenamedSession({ reference, title: normalizedTitle, context });
    return this.registry.invoke(reference.providerId, AGENT_PROVIDER_CAPABILITIES.SESSION_RENAME,
      reference, normalizedTitle, context);
  }

  commandAvailable(reference,descriptor,command) {
    const provider=this.registry.get(reference.providerId).descriptor;
    if (descriptor.name!=="goal" || reference.metadata.session?.sessionKind!=="worker")
      return sessionCommandAvailability(descriptor,provider,command);
    // Worker goals are driven by the host queue. A native /goal command on
    // its own cannot establish a durable pause or a unique continuation.
    if (!this.goalCommand || reference.logicalSessionId!==reference.metadata.session.workerSessionId ||
        reference.metadata.session.superAgentRole==="summary") return false;
    if (command && ["","pause","clear"].includes(command.arguments)) return true;
    return ["CONVERSATION_SEND","CONVERSATION_INTERRUPT","TOOL_HOST_ATTACH"].every(name=>
      this.registry.supports(reference.providerId,AGENT_PROVIDER_CAPABILITIES[name]));
  }

  async listConversationCommands(sessionId) {
    const reference = await this.referenceFor(sessionId);
    assertWorkerSessionNotArchived(reference);
    return SESSION_COMMAND_CATALOG.map(descriptor => {
      const available=this.commandAvailable(reference,descriptor);
      return {
      name: descriptor.name, usage: descriptor.usage, summary: descriptor.summary,
      available, reason: available ? null : "CAPABILITY_UNSUPPORTED",
      requiredPermissions: sessionCommandPermissions({ name: descriptor.name, arguments: "" }),
      requiresConfirmation: descriptor.requiresConfirmation === true
      };
    });
  }

  async validateConversationCommand(sessionId, command) {
    const descriptor = validateSessionCommand(command);
    const reference = await this.referenceFor(sessionId);
    assertWorkerSessionNotArchived(reference);
    if (!this.commandAvailable(reference,descriptor,command)) {
      throw sessionCommandError("CAPABILITY_UNSUPPORTED", "当前会话不支持此命令。", 409);
    }
    return reference;
  }

  async executeCommand(sessionId, command, context = {}) {
    const reference = await this.referenceFor(sessionId);
    const workerGoal=command.name==="goal" && reference.metadata.session?.sessionKind==="worker";
    if (!workerGoal && (await this.coordinationTurns?.enabled(reference) || this.coordinationTurns?.active?.has(reference.sessionId)) && !["help", "model", "reasoning", "rename", "stop"].includes(command.name)) {
      throw Object.assign(new Error("协调模式禁止通过原生命令执行开发，请派发给子任务。"), { code: "COORDINATION_COMMAND_DENIED" });
    }
    assertWorkerSessionNotArchived(reference);
    validateSessionCommand(command);
    await this.assertMessageDispatchAllowed?.(reference, context);
    const args = command.arguments;
    if (workerGoal) {
      if (!this.commandAvailable(reference,{name:"goal"},command))
        throw sessionCommandError("CAPABILITY_UNSUPPORTED","此会话无法保证 Goal 的工具调用和暂停控制，仍可使用普通清单。",409);
      return this.goalCommand({workerSessionId:reference.logicalSessionId,sessionId:reference.sessionId,
        bindingId:reference.bindingId,commandId:context.commandId,sourceType:context.source?.type,
        deviceId:context.source?.deviceId,messageGrantRevision:context.source?.messageGrantRevision,args:args.trim()});
    }
    if (command.name === "help") {
      const commands = await this.listConversationCommands(sessionId);
      return { text: commands.map(item => `${item.usage}：${item.summary}${item.available ? "" : "（当前会话不支持）"}`).join("\n") };
    }
    if (command.name === "model") {
      if (!args) {
        const catalog = await this.listModelsForSession(sessionId);
        return { text: JSON.stringify(catalog, null, 2) };
      }
      await this.switchModel(sessionId, args, context);
      return { text: `模型已切换为 ${args}` };
    }
    if (command.name === "reasoning" || command.name === "rename") {
      if (!args) throw Object.assign(new Error(`/${command.name} 需要参数。`), { statusCode: 400 });
      if (command.name === "rename") await this.renameSession(sessionId, args, context);
      else await this.switchReasoning(sessionId, args, context);
      return { text: `/${command.name} 已应用：${args}` };
    }
    if (command.name === "status") {
      if (args) throw Object.assign(new Error("/status 不接受参数。"), { statusCode: 400 });
      const session = reference.metadata?.session;
      return { text: `Session：${reference.logicalSessionId ?? reference.sessionId}\n模型：${session?.external?.currentModel ?? "默认"}\n状态：${session?.status ?? "未知"}` };
    }
    this.registry.requireCapability(reference.providerId, AGENT_PROVIDER_CAPABILITIES.CONVERSATION_COMMAND);
    // Read/stop/pause operations must not materialize tools or replace a binding
    // underneath a running turn. Only commands that can start work need preparation.
    if (["compact", "review"].includes(command.name)
        || (command.name === "goal" && args && !["pause", "clear"].includes(args))) {
      try {
        await this.prepareExecution(sessionId, context);
      } catch (error) {
        error.commandStage = "command_prepare";
        throw error;
      }
    }
    // Resolve again after preparation: never send control RPCs to a stale binding.
    const prepared = await this.referenceFor(sessionId);
    if (command.name === "compact") this.invalidateSessionContext(sessionId);
    try {
      return await this.registry.invoke(prepared.providerId, AGENT_PROVIDER_CAPABILITIES.CONVERSATION_COMMAND,
        prepared, command, context);
    } catch (error) {
      error.commandStage = "command_execute";
      throw error;
    }
  }

  async prepareOrdinaryMessage(reference) {
    const source = {type:"remote-client"};
    await this.assertMessageDispatchAllowed?.(reference, {source}, reference.preparedMessagePolicy);
    const prepared = await this.resolveMessageContext?.(reference, { source, preparingOrdinary: true,
      directUserIntentContext: null, dispatchAuditRecords: [] });
    if (typeof prepared !== "function") return prepared ?? null;
    const token = {};
    this.ordinaryContexts.set(token, prepared);
    return token;
  }

  sendMessageWithClaim(sessionId, message, context, claim, resolvedReference) {
    return this.sendMessage(sessionId, message, context, claim, resolvedReference);
  }

  async sendMessage(sessionId, message, context = {}, claim = null, resolvedReference = null) {
    const preparedPolicy = resolvedReference?.preparedMessagePolicy;
    // A channel batch already owns its claim. Keep its standalone audit
    // path while reusing the same verified route and prepared context.
    const ordinary = (claim || context.source?.type === "session_channel")
      && preparedPolicy && typeof context.assertDispatchCurrent === "function"
      && context.ordinaryDispatch === resolvedReference?.ordinaryDispatch && context.ordinaryDispatch;
    let reference;
    try {
      reference = resolvedReference ? normalizeSessionReference(resolvedReference, sessionId) : await this.referenceFor(sessionId);
      assertWorkerSessionNotArchived(reference);
      if (!preparedPolicy) {
        await this.assertMessageDispatchAllowed?.(reference, context, preparedPolicy);
      }
    } catch (error) {
      throw withDispatchStateNotSent(error);
    }
    let executionPolicy, coordinated, releaseNativeAdmission;
    const agentTask = context.options?.agentTask;
    const source = agentTask?.source ?? context.source;
    try {
      if (message?.audio && !this.registry.supports(reference.providerId, AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND_AUDIO)) {
        throw unsupportedAudio();
      }
      executionPolicy = preparedPolicy ? preparedPolicy.executionPolicy : await this.resolveExecutionPolicy({ reference, context });
      if (agentTask?.source?.coordinationContinuation) {
        await this.coordinationTurns?.continuationFor?.(reference, { options: { agentTask: {
          operationId: agentTask.operationId, source: { coordinationContinuation: agentTask.source.coordinationContinuation }
        } } });
      }
      const admission = await this.coordinationTurns?.admitMessage(reference, source, context.superAgentEnabled);
      coordinated = admission?.coordinated;
      releaseNativeAdmission = admission?.release;
    } catch (error) {
      throw withDispatchStateNotSent(error);
    }
    if (coordinated) {
      if (preparedPolicy) await this.assertMessageDispatchAllowed?.(reference, context, preparedPolicy);
      await claim?.([]);
      context.assertDispatchCurrent?.();
      return this.coordinationTurns.send(reference, message, context);
    }
    const dispatchAuditRecords = claim || this.standaloneMemoryAudit ? [] : null;
    let stagedIds = [];
    let auditStaged;
    const settleAudit = status => {
      if (!stagedIds.length) return;
      void auditStaged.then(staged => staged && this.standaloneMemoryAudit.settle(reference.sessionId, stagedIds, status))
        .catch(error => logError("session-memory.audit", error, { stage: "settle", sessionId: reference.sessionId }));
    };
    try {
    let published;
    let sessionContext;
    let dispatchReference;
    try {
      const assemblyStartedAt = Date.now();
      logSessionMessageLatency(context.latencyTrace, "context_assembly_started");
      published = await this.publishedContexts?.read(reference, { signal: context.signal });
      const assemble = published?.assemble ?? (ordinary && this.ordinaryContexts.get(ordinary.sessionContext));
      sessionContext = assemble ? await assemble({ ...context, message, dispatchAuditRecords })
        : ordinary ? ordinary.sessionContext : this.resolveMessageContext
        ? await Promise.resolve().then(() => this.resolveMessageContext(reference, { ...context, message, dispatchAuditRecords })).catch((error) => {
          // Context assembly is local; its failure says nothing about Provider health.
          const failure = withDispatchStateNotSent(error);
          failure.stage = "context_assembly";
          throw failure;
        })
        : null;
      logSessionMessageLatency(context.latencyTrace, "context_assembly_completed", { durationMs: Date.now() - assemblyStartedAt });
      dispatchReference = ordinary ? reference : await this.referenceFor(reference.requestedSessionId);
      assertWorkerSessionNotArchived(dispatchReference);
      assertSameBinding(reference, dispatchReference);
      assertSameToolScope(reference, dispatchReference);
      if (ordinary) context.assertDispatchCurrent();
      else await this.assertMessageDispatchAllowed?.(dispatchReference, context, preparedPolicy);
    } catch (error) {
      throw withDispatchStateNotSent(error);
    }
    const contextReceipt = this.contextDelivery.prepare(dispatchReference, sessionContext,
      this.registry.get?.(dispatchReference.providerId)?.descriptor?.metadata?.sessionContextDelivery);
    // Measure this subset before prepare's delta replaces the canonical sections.
    const preferenceAudit = dispatchAuditRecords?.find(record => record.phase === "applicable_preference");
    if (preferenceAudit) {
      const reused = new Set(contextReceipt.context?.contextDelivery?.reusedSectionIds ?? []);
      const sent = sessionContext?.contextSections?.filter(section => section.id.startsWith("preference-") && !reused.has(section.id)) ?? [];
      preferenceAudit.diagnostics.sentPreferenceBytes = Buffer.byteLength(sent.map(section => section.prompt).join("\n\n"));
    }
    sessionContext = contextReceipt.context;
    if (sessionContext?.contextDelivery) {
      for (const record of dispatchAuditRecords ?? []) {
        const prefix = record.phase === "applicable_preference" ? "preference-" : "recall-";
        const reused = sessionContext.contextDelivery.reusedSectionIds.filter(id => id.startsWith(prefix));
        if (reused.length) record.diagnostics = { ...record.diagnostics, reusedSections: reused };
      }
      console.info(`[session-context-delivery] ${JSON.stringify({
        sessionId: dispatchReference.sessionId, providerId: dispatchReference.providerId,
        ...sessionContext.contextDelivery
      })}`);
    }
    if (sessionContext?.contextIntegrity) {
      console.info(`[worker-context-dispatch] ${JSON.stringify({
        sessionId: dispatchReference.sessionId,
        providerId: dispatchReference.providerId,
        workerSessionId: sessionContext.contextIntegrity.workerSessionId,
        taskRevision: sessionContext.contextIntegrity.taskRevision,
        taskDefinitionSha256: sessionContext.contextIntegrity.taskDefinitionSha256,
        corePromptSha256: sessionContext.contextIntegrity.corePromptSha256,
        finalPromptSha256: sessionContext.contextIntegrity.finalPromptSha256,
        contextIntegrityScope: "validated_canonical_context",
        contextDelivery: sessionContext.contextDelivery ?? null,
        finalUtf8Bytes: sessionContext.contextDelivery?.sentUtf8Bytes
          ?? null,
        omittedOptionalArtifacts: sessionContext.contextArtifacts?.omittedCount ?? 0,
        omissionReasons: sessionContext.contextArtifacts?.omissionReasons ?? {}
      })}`);
    }
    let result;
    let historyDelivery = null;
    try {
      // A toggle that raced asynchronous context/tool preparation must not
      // admit one last unrestricted execution.
      if (context.superAgentEnabled === undefined && await this.coordinationTurns?.enabled(dispatchReference, context.options?.agentTask?.source ?? context.source)) {
        contextReceipt.reject();
        await claim?.([]);
        context.assertDispatchCurrent?.();
        return this.coordinationTurns.send(dispatchReference, message, context);
      }
      context.signal?.throwIfAborted();
      if (claim) await claim(dispatchAuditRecords, dispatchReference);
      else if (dispatchAuditRecords?.length) {
        auditStaged = Promise.resolve().then(() => this.standaloneMemoryAudit.stage(reference.sessionId, dispatchAuditRecords))
          .then(() => true, error => {
            logError("session-memory.audit", error, { stage: "stage", sessionId: reference.sessionId });
            return false;
          });
        stagedIds = dispatchAuditRecords.map(record => record.id);
      }
      const range = dispatchReference.metadata?.providerMetadata?.historyHandoff;
      if (range) {
        const delivery = context.idempotencyKey ?? randomUUID();
        let history;
        let claimed;
        try {
          const preparedRange = published?.metadata?.providerMetadata?.historyHandoff;
          if (published && (preparedRange?.after !== range.after || preparedRange?.through !== range.through))
            throw Object.assign(new Error("Provider history boundary changed."), { code: "SESSION_BINDING_CHANGED" });
          history = published ? published.history : await this.prepareProviderHistory(dispatchReference, range);
          claimed = await this.updateHistoryDelivery(dispatchReference.bindingId, delivery, "claim");
        } catch (error) {
          throw withDispatchStateNotSent(error);
        }
        if (claimed) {
          historyDelivery = delivery;
          if (history) sessionContext = { ...sessionContext, prompt: [sessionContext?.prompt, history].filter(Boolean).join("\n\n") };
        }
      }
      context.assertDispatchCurrent?.();
      if (published) context = { ...context, publishedToolOptions: published.toolOptions };
      result = await this.registry.invoke(
        dispatchReference.providerId,
        AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND,
        dispatchReference,
        providerFileMessage(message),
        sessionContext ? { ...context, sessionContext } : context
      );
    } catch (error) {
      if (historyDelivery && error.dispatchState === "not_sent") {
        await this.updateHistoryDelivery(dispatchReference.bindingId, historyDelivery, "unsent");
      }
      contextReceipt.reject();
      settleAudit(error.dispatchState === "not_sent" ? "provider_rejected" : "dispatch_failed");
      if (!dispatchAuditRecords?.length) void this.#recordMemoryDispatch(sessionContext, "provider_rejected");
      throw error;
    }
    // The Provider has returned from dispatch. Keep context admission committed
    // even when its receipt is malformed; rejecting it as unsent can replay work.
    contextReceipt.commit();
    if (!dispatchAuditRecords?.length) void this.#recordMemoryDispatch(sessionContext, "provider_accepted");
    const receipt = validateConversationSendReceipt(result);
    if (receipt.delivery === "accepted") settleAudit("provider_accepted");
    if (historyDelivery && receipt.delivery === "accepted") {
      await this.updateHistoryDelivery(dispatchReference.bindingId, historyDelivery, "accepted");
    }
    if (receipt.delivery === "accepted" && executionPolicy !== "delegated-session") this.#scheduleToolReadinessNotice(dispatchReference, receipt.turnId);
    return { ...receipt,
      sessionId: dispatchReference.sessionId,
      logicalSessionId: dispatchReference.logicalSessionId ?? null,
      providerId: dispatchReference.providerId,
      providerSessionId: dispatchReference.providerSessionId,
      bindingId: dispatchReference.bindingId ?? null,
      routingVersion: dispatchReference.routingVersion ?? null
    };
    } finally { releaseNativeAdmission?.(); }
  }

  #scheduleToolReadinessNotice(reference, turnId) {
    if (!this.toolMaterializationPort || usesFixedToolGateway(this.registry, reference.providerId)) return;
    // After admission, never resume or replace a physical Session as a tool
    // repair side effect. The coordinator advertises which in-turn refreshes
    // are supported; unsupported refreshes produce a notice instead.
    setImmediate(async () => {
      try {
        const current = await this.referenceFor(reference.requestedSessionId);
        assertSameBinding(reference, current);
        assertSameToolScope(reference, current);
        const session = current.metadata?.session ?? {};
        const context = this.#materializationContext({
          purpose: "conversation-tool-advisory", activeTurn: true, allowPendingProviderObservation: true,
          actorId: session.agentId, sessionId: current.sessionId,
          logicalSessionId: current.logicalSessionId, providerBindingId: current.bindingId,
          sessionKind: session.sessionKind, projectId: session.projectId, workerSessionId: session.workerSessionId
        });
        await this.#ensureDomains(context, context.desiredToolDomains);
      } catch (error) {
        try {
          const current = await this.referenceFor(reference.requestedSessionId);
          assertSameBinding(reference, current);
          assertSameToolScope(reference, current);
          this.observeLifecycle({ type: "SessionToolPreparationWarning", sessionId: current.sessionId,
            turnId, bindingId: current.bindingId, errorCode: error?.code ?? "TOOL_PREPARATION_UNAVAILABLE" });
        } catch {
          // A changed/retired binding or failed notice must never affect an
          // already accepted message or produce an unhandled rejection.
        }
      }
    });
  }

  async #recordMemoryDispatch(sessionContext, status) {
    for (const recall of [sessionContext?.memoryRecall, sessionContext?.globalPreferenceRecall]) {
      if (!recall?.id || !recall.memories?.length) continue;
      try {
        await this.observeMemoryDispatch?.(recall, status);
      } catch (error) {
        logError("session-memory.audit", error, {stage:"observe", operation:status});
      }
    }
  }

  invalidateSessionContext(sessionId) {
    this.contextDelivery.invalidate(sessionId);
  }

  observeSessionContextEvent({ event, binding }) {
    const item = event.payload?.item;
    if (event.type === "context.compacted"
      || (item?.type === "contextCompaction" && (item.status == null || item.status === "completed"))
      || ["turn.failed", "turn.cancelled"].includes(event.type)) {
      this.invalidateSessionContext(binding.sessionId);
    }
  }

  #canReplaceProviderBinding(error) {
    return typeof this.recoverUnavailableSession === "function"
      && error?.dispatchState === "not_sent"
      && error?.recoveryAction === "replace_provider_binding";
  }

  async clearConversation(sessionId, context = {}) {
    this.invalidateSessionContext(sessionId);
    const reference = await this.referenceFor(sessionId);
    await this.coordinationRequests?.cancelForMain(reference.logicalSessionId);
    return this.registry.invoke(
      reference.providerId,
      AGENT_PROVIDER_CAPABILITIES.CONVERSATION_CLEAR,
      reference,
      context
    );
  }

  async interrupt(sessionId, context = {}) {
    const reference = context.interruptTarget ?? await this.referenceFor(sessionId);
    const expected = context.expectedExecution;
    if (expected && (reference.bindingId !== expected.bindingId || reference.routingVersion !== expected.routingVersion
      || reference.providerId !== expected.providerId || reference.providerSessionId !== expected.providerSessionId
      || (reference.metadata?.session?.external?.activeTurnId
        && reference.metadata.session.external.activeTurnId !== expected.turnId))) {
      throw Object.assign(new Error("The observed execution was replaced before interruption."), {
        code: "STALE_EXECUTION_OBSERVATION", statusCode: 409
      });
    }
    const coordinated = await this.coordinationTurns?.interrupt(reference);
    if (coordinated) return coordinated;
    return this.registry.invoke(
      reference.providerId,
      AGENT_PROVIDER_CAPABILITIES.CONVERSATION_INTERRUPT,
      reference,
      context
    );
  }

  async respondToApproval(sessionId, approval, context = {}) {
    const reference = await this.referenceFor(sessionId);
    if (context.expectedReference) assertSameBinding(context.expectedReference, reference);
    return this.registry.invoke(
      reference.providerId,
      AGENT_PROVIDER_CAPABILITIES.CONVERSATION_APPROVE,
      reference,
      approval,
      context
    );
  }

  async respondToUserInput(sessionId, input, context = {}) {
    const reference = await this.referenceFor(sessionId);
    if (context.expectedReference) assertSameBinding(context.expectedReference, reference);
    return this.registry.invoke(
      reference.providerId,
      AGENT_PROVIDER_CAPABILITIES.CONVERSATION_USER_INPUT,
      reference,
      input,
      context
    );
  }

  async manageTurnChanges(sessionId, turnId, action, context = {}) {
    const reference = await this.referenceFor(sessionId);
    assertExpectedBinding(reference, context);
    return this.registry.invoke(
      reference.providerId,
      AGENT_PROVIDER_CAPABILITIES.TURN_CHANGES_MANAGE,
      reference,
      requiredText(turnId, "turnId"),
      requiredText(action, "action"),
      context
    );
  }

  async switchModel(sessionId, modelId, context = {}) {
    const reference = await this.referenceFor(sessionId);
    assertExpectedBinding(reference, context);
    const tier = reference.metadata?.session?.external?.currentServiceTier;
    if (tier && tier !== "default") {
      const catalog = await this.listModels(reference.providerId, context);
      if (!catalog?.models?.find(model => model.id === modelId)?.serviceTiers?.some(entry => entry.id === tier)) {
        await this.registry.invoke(reference.providerId, AGENT_PROVIDER_CAPABILITIES.SERVICE_TIER_SWITCH,
          reference, "default", { ...context, modelSelectionReset: true });
      }
    }
    const providerSession = await this.registry.invoke(
      reference.providerId,
      AGENT_PROVIDER_CAPABILITIES.MODEL_SWITCH,
      reference,
      modelId,
      context
    );
    return this.persistModelSelection
      ? await this.persistModelSelection({ reference, modelId, providerSession, context })
      : providerSession;
  }

  async switchReasoning(sessionId, level, context = {}) {
    const reference = await this.referenceFor(sessionId);
    assertExpectedBinding(reference, context);
    const normalizedLevel = requiredText(level, "reasoning level").toLowerCase();
    const currentModel = normalizedText(reference.metadata?.session?.external?.currentModel);
    if (currentModel || reference.providerId === "codex-app-server") {
      const catalog = await this.listModels(reference.providerId, context);
      const modelId = currentModel ?? catalog?.currentModel;
      // A detached or busy Codex session cannot validate until its next turn.
      // Never persist a choice that the active account does not advertise.
      if (reference.providerId === "codex-app-server"
          && !catalog?.models?.find(model => model.id === modelId)?.reasoningLevels?.length) {
        throw Object.assign(new Error("This model has no advertised reasoning levels."), {
          code: "REASONING_OPTIONS_UNAVAILABLE", status: 409
        });
      }
      validateReasoningLevelForModel({
        modelId,
        reasoningLevel: normalizedLevel,
        models: catalog?.models
      });
    }
    return this.registry.invoke(
      reference.providerId,
      AGENT_PROVIDER_CAPABILITIES.REASONING_SWITCH,
      reference,
      normalizedLevel,
      context
    );
  }

  async switchServiceTier(sessionId, tier, context = {}) {
    const reference = await this.referenceFor(sessionId);
    assertExpectedBinding(reference, context);
    assertWorkerSessionNotArchived(reference);
    if (!providerSupports(this.registry.get(reference.providerId), AGENT_PROVIDER_CAPABILITIES.SERVICE_TIER_SWITCH)) {
      throw new AgentProviderCapabilityError(reference.providerId, AGENT_PROVIDER_CAPABILITIES.SERVICE_TIER_SWITCH);
    }
    const current = reference.metadata?.session;
    if (current?.awaitingStartupBinding) {
      throw Object.assign(new Error("Session is not ready."), { code: "SESSION_NOT_READY", statusCode: 409 });
    }
    const value = requiredText(tier, "service tier");
    // Turning Fast off must still work after an account or catalog change.
    if (value !== "default") {
      const catalog = await this.listModels(reference.providerId, context);
      const modelId = current?.external?.currentModel ?? catalog?.currentModel;
      const model = catalog?.models?.find((entry) => entry.id === modelId);
      if (!model?.serviceTiers?.some((entry) => entry.id === value)) {
        throw Object.assign(new Error("This model does not advertise the requested service tier."), { code: "SERVICE_TIER_UNSUPPORTED", statusCode: 409 });
      }
    }
    return this.registry.invoke(reference.providerId, AGENT_PROVIDER_CAPABILITIES.SERVICE_TIER_SWITCH,
      reference, value, context);
  }

  async updatePermissions(sessionId, permissions, context = {}) {
    const reference = await this.referenceFor(sessionId);
    assertExpectedBinding(reference, context);
    return this.registry.invoke(
      reference.providerId,
      AGENT_PROVIDER_CAPABILITIES.PERMISSIONS_UPDATE,
      reference,
      permissions,
      { ...context, commitPermissions: value => this.persistPermissions(reference, value, context.expectedPermissionRevision) }
    );
  }

  async draftAccountUsageScope(providerId) {
    const capability = AGENT_PROVIDER_CAPABILITIES.ACCOUNT_USAGE_SCOPE;
    const canonical = this.registry.resolveId(providerId);
    if (!canonical || !this.registry.supports(canonical, capability)) return null;
    return this.registry.invoke(canonical, capability, { providerId: canonical, providerSessionId: null });
  }

  async accountUsageScope(sessionId, providerHint) {
    const capability = AGENT_PROVIDER_CAPABILITIES.ACCOUNT_USAGE_SCOPE;
    if (providerHint && (!this.registry.resolveId(providerHint) || !this.registry.supports(providerHint, capability))) return null;
    const reference = await this.referenceFor(sessionId);
    if (!this.registry.supports(reference.providerId, capability)) return null;
    return this.registry.invoke(reference.providerId, capability, reference);
  }

  async readAccountUsage(sessionId, context = {}) {
    const reference = await this.referenceFor(sessionId);
    return this.registry.invoke(
      reference.providerId,
      AGENT_PROVIDER_CAPABILITIES.ACCOUNT_USAGE_READ,
      reference,
      context
    );
  }

  async readSessionUsage(sessionId, context = {}) {
    const reference = await this.referenceFor(sessionId);
    return this.registry.invoke(
      reference.providerId,
      AGENT_PROVIDER_CAPABILITIES.SESSION_USAGE_READ,
      reference,
      context
    );
  }

  async referenceFor(sessionId) {
    const normalizedSessionId = typeof sessionId === "string" ? sessionId.trim() : "";
    if (!normalizedSessionId) throw new SessionNotFoundError(String(sessionId ?? ""));
    return normalizeSessionReference(
      await this.resolveSessionReference(normalizedSessionId),
      normalizedSessionId
    );
  }

  decorateLifecycleSession(providerId, session, reference = null) {
    const decorated = this.registry.decorateSession(providerId, reference?.session ?? session);
    const legacySessionId = reference?.sessionId ?? decorated.id ?? null;
    const logicalSessionId = reference?.logicalSessionId ?? null;
    return {
      ...decorated,
      id: legacySessionId,
      sessionId: legacySessionId,
      logicalSessionId,
      publicSessionId: logicalSessionId ?? legacySessionId
    };
  }
}

export function validateReasoningLevelForModel({ modelId, reasoningLevel, models = [] } = {}) {
  const model = Array.isArray(models)
    ? models.find((candidate) => candidate?.id === modelId)
    : null;
  const levels = Array.isArray(model?.reasoningLevels)
    ? model.reasoningLevels.map((level) => normalizedText(level)?.toLowerCase()).filter(Boolean)
    : [];
  if (levels.length === 0 || levels.includes(reasoningLevel)) return reasoningLevel;
  const error = new RangeError(`Reasoning level ${reasoningLevel} is not supported by model ${modelId}.`);
  error.code = "UNSUPPORTED_REASONING_LEVEL";
  throw error;
}

function normalizeSessionReference(reference, requestedSessionId) {
  const normalizedSessionId = normalizedText(requestedSessionId);
  if (!normalizedSessionId || !reference?.providerId || !reference?.providerSessionId) {
    throw new SessionNotFoundError(normalizedSessionId ?? String(requestedSessionId ?? ""));
  }
  return Object.freeze({
    sessionId: reference.sessionId ?? normalizedSessionId,
    requestedSessionId: reference.requestedSessionId ?? normalizedSessionId,
    logicalSessionId: reference.logicalSessionId ?? null,
    bindingId: reference.bindingId ?? reference.providerBindingId ?? null,
    providerId: reference.providerId,
    providerSessionId: reference.providerSessionId,
    routingVersion: reference.routingVersion ?? null,
    metadata: reference.metadata ?? (reference.session ? { session: reference.session } : {})
  });
}

function assertExpectedBinding(reference, expected = {}) {
  const mismatched = (expected.expectedLogicalSessionId != null
      && reference.logicalSessionId !== expected.expectedLogicalSessionId)
    || (expected.expectedProviderBindingId != null
      && reference.bindingId !== expected.expectedProviderBindingId)
    || (expected.expectedProviderSessionId != null
      && reference.providerSessionId !== expected.expectedProviderSessionId)
    || (expected.expectedRoutingVersion != null
      && reference.routingVersion !== expected.expectedRoutingVersion);
  if (!mismatched) return;
  const error = new Error("The Provider binding generation changed during Tool Host readiness.");
  error.code = "SESSION_BINDING_CHANGED";
  error.statusCode = 409;
  throw error;
}

function assertSameBinding(expected, current) {
  const matches = current.logicalSessionId === expected.logicalSessionId
    && current.bindingId === expected.bindingId
    && current.providerId === expected.providerId
    && current.providerSessionId === expected.providerSessionId
    && current.routingVersion === expected.routingVersion;
  if (matches) return;
  const error = new Error("The Provider binding generation changed during Tool Host readiness.");
  error.code = "SESSION_BINDING_CHANGED";
  error.statusCode = 409;
  throw error;
}

function assertSameToolScope(expected, current) {
  const expectedSession = expected.metadata?.session ?? null;
  const currentSession = current.metadata?.session ?? null;
  const fields = ["agentId", "projectId", "workerSessionId", "sessionKind"];
  if (fields.every((field) => (
    normalizedText(currentSession?.[field]) === normalizedText(expectedSession?.[field])
  ))) return;
  const error = new Error("The Session Tool authorization scope changed during readiness.");
  error.code = "SESSION_BINDING_CHANGED";
  error.statusCode = 409;
  throw error;
}

function providerObservationCanBeRepaired(error) {
  return error?.recoveryAction === "observe_generated_mcp";
}

function withDispatchStateNotSent(error) {
  if (error != null && (typeof error === "object" || typeof error === "function")) {
    if (error.dispatchState === "not_sent") return error;
    try {
      error.dispatchState = "not_sent";
      if (error.dispatchState === "not_sent") return error;
    } catch {
      // Frozen Provider errors are wrapped below without losing their structured fields.
    }
  }
  const wrapped = new Error(error?.message ?? String(error), {
    ...(error instanceof Error ? { cause: error } : {})
  });
  for (const field of ["code", "statusCode", "stage", "recoveryAction", "replacementReason"]) {
    if (error?.[field] != null) wrapped[field] = error[field];
  }
  wrapped.dispatchState = "not_sent";
  return wrapped;
}

function restartAudit(reference, context) {
  return Object.freeze({
    sessionId: reference.sessionId,
    logicalSessionId: reference.logicalSessionId,
    providerId: reference.providerId,
    providerBindingId: reference.bindingId,
    providerSessionId: reference.providerSessionId,
    routingVersion: reference.routingVersion,
    source: normalizedText(context.source) ?? "application",
    actorId: normalizedText(context.actorId),
    actorSessionId: normalizedText(context.actorSessionId),
    idempotencyKey: normalizedText(context.idempotencyKey)
  });
}

function normalizedText(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function assertWorkerSessionNotArchived(reference) {
  if (reference.metadata?.session?.archiveReason !== "taskArchived") return;
  const error = new Error("请先恢复归档 Task，再继续执行。");
  Object.assign(error, { code: "TASK_ARCHIVED", statusCode: 409 });
  throw error;
}

function requiredText(value, field) {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (!normalized) throw new TypeError(`${field} is required.`);
  return normalized;
}

function unknownPersistenceOutcome(error) {
  for (let depth = 0; error && depth < 5; depth++, error = error.cause) {
    if (error.outcome === "unknown" || error.committed === true) return true;
  }
  return false;
}
