import {
  AGENT_PROVIDER_METHOD_BY_CAPABILITY,
  AgentProviderCapabilityError,
  AgentProviderContractError,
  AgentProviderNotFoundError,
  providerSupports,
  validateAgentProvider
} from "./contracts.mjs";
import { withSessionActions } from "./sessionActions.mjs";

export class AgentProviderRegistry {
  constructor(providers = [], options = {}) {
    this.executionPolicy = options.executionPolicy ?? null;
    this.activeExecutions = new Map();
    this.providers = new Map();
    this.providerIdsByIdentity = new Map();
    this.defaultProviderId = normalizedOptionalProviderId(options.defaultProviderId);
    for (const provider of providers) this.register(provider);
    if (this.defaultProviderId) {
      this.defaultProviderId = this.resolveId(this.defaultProviderId);
      if (!this.defaultProviderId) {
        throw new AgentProviderNotFoundError(options.defaultProviderId);
      }
    }
  }

  register(provider) {
    const descriptor = validateAgentProvider(provider);
    const identities = [descriptor.id, ...descriptor.aliases].map(normalizedProviderIdentity);
    for (const identity of identities) {
      const owner = this.providerIdsByIdentity.get(identity);
      if (owner) {
        throw new AgentProviderContractError(`Agent Provider identity is already registered: ${identity}`, {
          providerId: descriptor.id,
          identity,
          existingProviderId: owner
        });
      }
    }
    provider.descriptor = descriptor;
    this.providers.set(descriptor.id, provider);
    for (const identity of identities) this.providerIdsByIdentity.set(identity, descriptor.id);
    return descriptor;
  }

  unregister(providerId) {
    const resolved = this.resolveId(providerId);
    if (!resolved) return false;
    const provider = this.providers.get(resolved);
    if (!provider) return false;
    for (const identity of [provider.descriptor.id, ...provider.descriptor.aliases]) {
      this.providerIdsByIdentity.delete(normalizedProviderIdentity(identity));
    }
    return this.providers.delete(resolved);
  }

  // Re-register an existing Provider after its runtime probe produced a fresh,
  // honest capability snapshot (e.g. OpenClacky bridge handshake). Re-validates
  // the descriptor so the declared capabilities always match the implemented
  // operations and the running instance.
  refreshProvider(provider) {
    const descriptor = validateAgentProvider(provider);
    const resolved = this.resolveId(descriptor.id);
    if (!resolved) {
      return this.register(provider);
    }
    if (resolved !== descriptor.id) {
      throw new AgentProviderContractError(
        `Agent Provider ${descriptor.id} is aliased by another provider.`,
        { providerId: descriptor.id }
      );
    }
    for (const identity of [descriptor.id, ...descriptor.aliases]) {
      const owner = this.providerIdsByIdentity.get(normalizedProviderIdentity(identity));
      if (owner && owner !== descriptor.id) {
        throw new AgentProviderContractError(`Agent Provider identity is already registered: ${identity}`, {
          providerId: descriptor.id,
          identity,
          existingProviderId: owner
        });
      }
    }
    provider.descriptor = descriptor;
    this.providers.set(descriptor.id, provider);
    for (const identity of [descriptor.id, ...descriptor.aliases]) {
      this.providerIdsByIdentity.set(normalizedProviderIdentity(identity), descriptor.id);
    }
    return descriptor;
  }

  get(providerId) {
    const normalized = normalizedProviderId(providerId);
    const resolved = this.resolveId(normalized);
    const provider = resolved ? this.providers.get(resolved) : null;
    if (!provider) throw new AgentProviderNotFoundError(normalized);
    return provider;
  }

  resolveId(providerId, options = {}) {
    const normalized = normalizedOptionalProviderId(providerId);
    if (!normalized) return options.useDefault === true ? this.defaultProviderId : null;
    return this.providerIdsByIdentity.get(normalized) ?? null;
  }

  descriptors() {
    return Array.from(this.providers.values())
      .map((provider) => this.executionPolicy ? { ...provider.descriptor, executionEnabled: this.executionPolicy.isEnabled?.(provider.descriptor.id) ?? true } : provider.descriptor)
      .sort((left, right) => left.id.localeCompare(right.id));
  }

  supports(providerId, capability) {
    return providerSupports(this.get(providerId), capability);
  }

  requireCapability(providerId, capability) {
    const provider = this.get(providerId);
    if (!providerSupports(provider, capability)) {
      throw new AgentProviderCapabilityError(provider.descriptor.id, capability);
    }
    const method = AGENT_PROVIDER_METHOD_BY_CAPABILITY[capability];
    if (!method || typeof provider[method] !== "function") {
      throw new AgentProviderContractError(
        `Agent Provider ${provider.descriptor.id} has no operation for ${capability}.`,
        { providerId: provider.descriptor.id, capability, method: method ?? null }
      );
    }
    return { provider, method };
  }

  // A process-local maintenance operation. Providers without an exact live
  // permission handle remain subject to the normal idle barrier.
  async interruptApprovalTurns() {
    const stops = [...this.providers.values()].flatMap(provider => provider.interruptApprovalTurns?.() ?? []);
    await Promise.all(stops);
    return stops.length;
  }

  assertExecutionAllowed(providerId) {
    this.executionPolicy?.assertAllowed(this.get(providerId).descriptor.id);
  }

  invoke(providerId, capability, ...args) {
    const { provider, method } = this.requireCapability(providerId, capability);
    const policy = this.executionPolicy;
    const startsExecution = new Set(["session.runtime.warmup", "session.create", "session.fork", "session.restart", "conversation.send",
      "conversation.send.image", "conversation.send.audio", "background.prompt", "conversation.command", "tools.computerUse.runtime"]);
    if (policy && startsExecution.has(capability)) {
      policy.assertAllowed(provider.descriptor.id);
      return Promise.resolve().then(() => policy.prepare?.(provider.descriptor.id, capability, args)).then(() => {
        policy.assertAllowed(provider.descriptor.id);
        const id = provider.descriptor.id;
        this.activeExecutions.set(id, (this.activeExecutions.get(id) ?? 0) + 1);
        return Promise.resolve().then(() => provider[method](...args)).finally(() => {
          this.activeExecutions.set(id, Math.max(0, this.activeExecutions.get(id) - 1));
        });
      });
    }
    return provider[method](...args);
  }

  decorateSession(providerId, session) {
    return withSessionActions(session, this.get(providerId).descriptor);
  }

}

function normalizedProviderId(value) {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (!normalized) throw new AgentProviderNotFoundError(String(value ?? ""));
  return normalized;
}

function normalizedProviderIdentity(value) {
  return normalizedProviderId(value).toLowerCase();
}

function normalizedOptionalProviderId(value) {
  const normalized = typeof value === "string" ? value.trim().toLowerCase() : "";
  return normalized || null;
}
