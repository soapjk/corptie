import { AgentProviderRegistry } from "../agentProviderRegistry.mjs";
import {
  codexToolHostAttachment,
  createCodexAcpProvider
} from "../providers/codexAcpProvider.mjs";
import { claudeToolHostAttachment } from "../providers/claudeAcpProvider.mjs";

export function createAgentProviderRuntimeRegistry(options = {}) {
  const providers = [
    requiredProvider(options.claudeProvider, "claudeProvider"),
    createCodexAcpProvider(options.codexOperations ?? {}, {
      metadata: options.codexMetadata ?? {}
    }),
    ...materializeAdditionalProviders(options.additionalProviders, options.providerContext)
  ];

  return new AgentProviderRegistry(providers, {
    defaultProviderId: options.defaultProviderId ?? "codex-app-server"
  });
}

export { claudeToolHostAttachment, codexToolHostAttachment };

function requiredProvider(provider, name) {
  if (!provider) throw new TypeError(`Agent Provider bootstrap requires ${name}.`);
  return provider;
}

function materializeAdditionalProviders(additionalProviders, context = {}) {
  if (additionalProviders == null) return [];
  if (!Array.isArray(additionalProviders)) {
    throw new TypeError("Agent Provider bootstrap additionalProviders must be an array.");
  }
  return additionalProviders.map((entry, index) => {
    const provider = typeof entry === "function" ? entry(context ?? {}) : entry;
    if (!provider || typeof provider !== "object") {
      throw new TypeError(`Agent Provider bootstrap entry ${index} did not produce a Provider.`);
    }
    return provider;
  });
}
