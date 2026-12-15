import { logError } from "../utils/errorDiagnostics.mjs";
import { AGENT_PROVIDER_CAPABILITIES, AgentProviderNotFoundError } from "../agent-provider/contracts.mjs";
import { performance } from "node:perf_hooks";
import { BackgroundOperationQueue } from "./backgroundOperationQueue.mjs";
import { FOUNDATION_API_ID, FOUNDATION_PURPOSES, invokeFoundationAPI } from "./foundationModelSettings.mjs";

export class BackgroundAgentUnavailableError extends Error {
  constructor() {
    super("No registered Agent Provider supports hidden background prompts.");
    this.name = "BackgroundAgentUnavailableError";
    this.code = "BACKGROUND_AGENT_UNAVAILABLE";
  }
}

export class BackgroundAgentService {
  constructor(options = {}) {
    this.registry = options.registry;
    this.defaultProviderId = options.defaultProviderId ?? null;
    this.getModelSettings = options.getModelSettings ?? (() => ({ mode: "default" }));
    this.onCompletionDelivery = options.onCompletionDelivery ?? null;
    this.onOperationEvent = options.onOperationEvent ?? (() => {});
    // provider-neutral Agent 上下文解析器：resolveAgentContext(agentId, { intent }) → { agent, instructions }。
    // 由组合根注入（agentContextService），BackgroundAgentService 不依赖具体 Provider 或 store。
    this.resolveAgentContext = options.resolveAgentContext ?? null;
    // provider-neutral provider id 规范化器：resolveProviderId(providerTagOrId) → registryId | null。
    // Provider belongs to the invoking Session/background operation, never to the Agent resource bundle.
    this.resolveProviderId = options.resolveProviderId ?? null;
    this.isEnabled = options.isEnabled ?? (() => true);
    this.queue = options.queue ?? new BackgroundOperationQueue({ concurrency: 6, interactiveReserve: 4, backgroundReserve: 2, perOwnerLimit: 3 });
    this.activeControllers = new Map();
    this.activePurposes = new Map();
    if (!this.registry) throw new TypeError("BackgroundAgentService requires an Agent Provider Registry.");
  }

  async run(input = {}) {
    const config = { ...this.getModelSettings() };
    if (FOUNDATION_PURPOSES.has(input.purpose) && config.mode !== "default") {
      input = { ...input, preferredProviderId: config.mode === "api" ? FOUNDATION_API_ID : config.providerId,
        preferredModel: config.model || null, preferredReasoning: config.reasoning || null,
        allowProviderFallback: false, ...(config.mode === "api" ? { foundationAPI: config } : {}) };
    }
    if (!this.isEnabled()) throw backgroundError("BACKGROUND_EXECUTION_DISABLED", "Background execution is disabled.");
    const operationId = input.operationId ?? `background:${crypto.randomUUID()}`;
    if (this.activeControllers.has(operationId)) throw backgroundError("BACKGROUND_OPERATION_EXISTS", "Operation is already active.");
    const timeoutMs = input.timeoutMs ?? 120_000;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600_000) {
      throw new TypeError("Background timeout must be between 1 and 600000 ms.");
    }
    const queueTimeoutMs = input.queueTimeoutMs ?? 120_000;
    if (!Number.isInteger(queueTimeoutMs) || queueTimeoutMs < 1 || queueTimeoutMs > 600_000) {
      throw new TypeError("Background queue timeout must be between 1 and 600000 ms.");
    }
    const controller = new AbortController();
    const forwardAbort = () => controller.abort(input.signal.reason);
    if (input.signal?.aborted) forwardAbort();
    else input.signal?.addEventListener("abort", forwardAbort, { once: true });
    let timeout = setTimeout(() => controller.abort(backgroundError("BACKGROUND_QUEUE_TIMEOUT", "Background queue wait exceeded its deadline.")), queueTimeoutMs);
    timeout.unref?.();
    this.activeControllers.set(operationId, controller);
    this.activePurposes.set(operationId, input.purpose);
    const queuedAt = performance.now();
    try {
      return await this.queue.run(() => {
        if (!this.isEnabled()) throw backgroundError("BACKGROUND_EXECUTION_DISABLED", "Background execution is disabled.");
        return this.execute({ ...input, operationId, signal: controller.signal,
          timeoutMs,
          queueWaitMs: roundedMilliseconds(performance.now() - queuedAt) });
      }, { signal: controller.signal, priority: input.priority === "interactive" ? 1 : 0,
        owner: input.ownerSessionId ? `${input.ownerSessionId}:${input.priority === "interactive" ? "interactive" : "background"}` : null, onStart: () => {
          clearTimeout(timeout);
          timeout = setTimeout(() => controller.abort(backgroundError("BACKGROUND_TIMEOUT", "Background execution deadline exceeded.")), timeoutMs);
          timeout.unref?.(); input.onStart?.();
        } });
    } finally {
      clearTimeout(timeout);
      input.signal?.removeEventListener("abort", forwardAbort);
      this.activeControllers.delete(operationId);
      this.activePurposes.delete(operationId);
    }
  }

  cancel(operationId) {
    const controller = this.activeControllers.get(operationId);
    if (!controller) return false;
    controller.abort(backgroundError("BACKGROUND_CANCELLED", "Background operation cancelled."));
    return true;
  }

  cancelCapabilityOperations() {
    for (const [id, purpose] of this.activePurposes) {
      if (FOUNDATION_PURPOSES.has(purpose)) this.cancel(id);
    }
  }

  close() {
    this.queue.close();
    for (const operationId of this.activeControllers.keys()) this.cancel(operationId);
  }

  async execute(input = {}) {
    const operationStartedAt = performance.now();
    const permissionProfile = input.permissionProfile ?? "read-only";
    if (input.foundationAPI && permissionProfile !== "read-only") throw new BackgroundAgentUnavailableError();
    // 指定 Agent 只解析资源上下文（systemPrompt + description + per-agent 记忆）。
    // Runtime routing comes exclusively from the invoking Session/request or the background default.
    const agentContext = input.agentId && typeof this.resolveAgentContext === "function"
      ? await this.resolveAgentContext(input.agentId, { intent: input.intent ?? "" })
      : null;
    const agentContextMs = roundedMilliseconds(performance.now() - operationStartedAt);
    const preferredProviderId = input.preferredProviderId ?? null;

    const resolvedProviderId = input.foundationAPI ? FOUNDATION_API_ID : this.resolveProviderId
      ? this.resolveProviderId(preferredProviderId)
      : preferredProviderId;

    input.signal?.throwIfAborted();
    if (input.allowProviderFallback === false && preferredProviderId && !resolvedProviderId) {
      throw new BackgroundAgentUnavailableError();
    }

    if (!input.foundationAPI && (resolvedProviderId ?? this.defaultProviderId)) {
      this.registry.assertExecutionAllowed?.(resolvedProviderId ?? this.defaultProviderId);
    }
    const providerId = input.foundationAPI ? FOUNDATION_API_ID : this.selectProvider(resolvedProviderId, permissionProfile, {
      allowFallback: input.allowProviderFallback !== false,
      executionPolicy: input.executionPolicy ?? "legacy"
    });
    if (input.audio && (providerId !== resolvedProviderId ||
        !this.registry.supports(providerId, AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND_AUDIO))) {
      throw new BackgroundAgentUnavailableError();
    }
    const operationId = input.operationId ?? `background:${crypto.randomUUID()}`;

    const developerInstructions = [
      agentContext?.instructions,
      typeof input.developerInstructions === "string" ? input.developerInstructions.trim() : null
    ].filter(Boolean).join("\n\n");

    const request = Object.freeze({
      purpose: requiredText(input.purpose, "purpose"),
      cwd: requiredText(input.cwd, "cwd"),
      prompt: requiredText(input.prompt, "prompt"),
      allowedRoots: Array.isArray(input.allowedRoots) ? [...input.allowedRoots] : [input.cwd],
      permissionProfile,
      model: input.preferredModel ?? null,
      reasoningEffort: input.preferredReasoning ?? null,
      timeoutMs: input.timeoutMs ?? 120_000,
      developerInstructions: developerInstructions || null,
      historyPolicy: "hidden",
      signal: input.signal,
      executionPolicy: input.executionPolicy ?? "legacy",
      outputSchema: input.outputSchema ?? null,
      images: input.images ?? [], ...(input.audio && { audio: input.audio }), onText: input.onText
    });
    this.onOperationEvent("BackgroundAgentStarted", {
      operationId,
      providerId,
      purpose: request.purpose,
      phases: { agentContextMs }
    });
    const providerStartedAt = performance.now();
    try {
      input.signal?.throwIfAborted();
      const result = input.foundationAPI ? await invokeFoundationAPI(input.foundationAPI, request) : await this.registry.invoke(
        providerId,
        AGENT_PROVIDER_CAPABILITIES.BACKGROUND_PROMPT,
        request
      );
      input.signal?.throwIfAborted();
      const validatedOutput = input.validateOutput ? input.validateOutput(result.text ?? "") : undefined;
      const performanceMeasurement = {
        phases: {
          agentContextMs,
          queueWaitMs: input.queueWaitMs,
          providerInvokeMs: roundedMilliseconds(performance.now() - providerStartedAt)
        },
        totalMs: roundedMilliseconds(performance.now() - operationStartedAt)
      };
      this.onOperationEvent("BackgroundAgentCompleted", {
        operationId,
        providerId,
        purpose: request.purpose,
        ...performanceMeasurement
      });
      await this.deliverCompletion(input, result.text ?? "Background operation completed.", "completed");
      return { ...result, operationId, providerId, historyPolicy: "hidden", validatedOutput, performance: performanceMeasurement };
    } catch (error) {
      logError("background-agent.invoke", error, { operationId, providerId, stage: "invoke" });
      const performanceMeasurement = {
        phases: {
          agentContextMs,
          queueWaitMs: input.queueWaitMs,
          providerInvokeMs: roundedMilliseconds(performance.now() - providerStartedAt)
        },
        totalMs: roundedMilliseconds(performance.now() - operationStartedAt)
      };
      this.onOperationEvent("BackgroundAgentFailed", {
        operationId,
        providerId,
        purpose: request.purpose,
        error: error.message,
        errorCode: error.code ?? null,
        phase: error.phase ?? null,
        timeoutMs: request.timeoutMs,
        ...performanceMeasurement
      });
      await this.deliverCompletion(input, `Background operation failed: ${error.message}`, "failed");
      throw error;
    }
  }

  async deliverCompletion(input, body, phase) {
    if (!input.completionDelivery || !this.onCompletionDelivery) return;
    try {
      await this.onCompletionDelivery({ ...input.completionDelivery, sourceType: "background", sourceId: input.operationId,
        idempotencyKey: `${input.operationId}:${phase}`, body,
        authorization: { ownerLogicalSessionId: input.completionDelivery.recipientSessionId, sourceId: input.operationId } });
    } catch (error) {
      logError("background-agent.completion", error, { operationId: input.operationId, stage: "completion-delivery" });
      this.onOperationEvent("BackgroundCompletionDeliveryFailed", { operationId: input.operationId, error: error.message });
    }
  }

  selectProvider(preferredProviderId = null, permissionProfile = "read-only", { allowFallback = true, executionPolicy = "legacy" } = {}) {
    if (preferredProviderId === FOUNDATION_API_ID && this.getModelSettings().mode === "api" && permissionProfile === "read-only") return FOUNDATION_API_ID;
    const supports = (id) => this.supportsPermissionProfile(id, permissionProfile)
      && (executionPolicy === "legacy" || this.registry.get(id).descriptor.metadata?.backgroundExecutionPolicies?.includes(executionPolicy));
    if (!allowFallback) {
      const providerId = preferredProviderId ?? this.defaultProviderId;
      if (providerId && supports(providerId)) return providerId;
      throw new BackgroundAgentUnavailableError();
    }
    const candidates = [preferredProviderId, this.defaultProviderId]
      .filter(Boolean);
    for (const providerId of candidates) {
      if (supports(providerId)) return providerId;
    }
    const fallback = this.registry.descriptors().find((descriptor) => {
      return supports(descriptor.id);
    });
    if (!fallback) throw new BackgroundAgentUnavailableError();
    return fallback.id;
  }

  supportsPermissionProfile(providerId, permissionProfile) {
    try {
      if (!this.registry.supports(providerId, AGENT_PROVIDER_CAPABILITIES.BACKGROUND_PROMPT)) return false;
    } catch (error) {
      if (error instanceof AgentProviderNotFoundError) return false;
      throw error;
    }
    const profiles = this.registry.get(providerId).descriptor.metadata?.backgroundPermissionProfiles;
    const supported = Array.isArray(profiles) && profiles.length > 0 ? profiles : ["read-only"];
    return supported.includes(permissionProfile);
  }

  capabilityProviderId() {
    const settings = this.getModelSettings();
    return settings.mode === "api" ? FOUNDATION_API_ID : settings.mode === "provider" ? settings.providerId : this.defaultProviderId;
  }
}

function roundedMilliseconds(value) {
  return Math.round(Math.max(0, value) * 100) / 100;
}

function requiredText(value, field) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) throw new TypeError(`Background Agent ${field} is required.`);
  return text;
}

function backgroundError(code, message) { return Object.assign(new Error(message), { code }); }
