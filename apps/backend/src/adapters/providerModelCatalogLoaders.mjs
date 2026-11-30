import { connectAcpAgent } from "./acpConnection.mjs";
import { openAcpSession } from "./acpSession.mjs";

function choices(option) {
  return (option?.options ?? []).flatMap(entry => entry.options ?? [entry]);
}

export function acpModelCatalog(setup) {
  const options = setup.configOptions ?? [];
  const selector = options.find(option => option.category === "model");
  const effort = options.find(option => option.category === "thought_level");
  const selected = selector?.currentValue ?? setup.models?.currentModelId ?? null;
  const entries = selector ? choices(selector) : (setup.models?.availableModels ?? [])
    .map(model => ({ ...model, value: model.modelId }));
  return {
    currentModel: selected,
    currentReasoningLevel: effort?.currentValue ?? null,
    models: entries.map(model => ({
      id: model.value, name: model.name, description: model.description ?? "",
      defaultReasoningLevel: model.value === selected ? effort?.currentValue ?? null : null,
      reasoningLevels: model.value === selected ? choices(effort).map(option => option.value) : [],
      serviceTiers: model.value === selected && options.some(option => option.id === "fast-mode"
        && option.category === "speed") ? [{ id: "priority", name: "Fast" }] : []
    }))
  };
}

export function createProviderModelCatalogLoaders({
  defaultWorkspacePath, codexCommand, codexEnvironment, claudeCommand, claudeEnvironment,
  connect = connectAcpAgent
}) {
  const cache = new Map();
  const generations = new Map();
  async function load(providerId, executable, env, options = {}) {
    const generation = generations.get(providerId) ?? 0;
    const accountDir = providerId === "claude-sdk" ? env.CLAUDE_CONFIG_DIR : env.CODEX_HOME;
    const saved = cache.get(providerId);
    if (!options.refresh && saved?.accountDir === accountDir && saved?.executable === executable
        && Date.now() - saved.loadedAt < 300_000) return saved.payload;
    const cwd = defaultWorkspacePath();
    const connection = await connect({ providerId, cwd, env, executable, onUpdate() {} });
    try {
      const capabilities = connection.handshake.agentCapabilities?.sessionCapabilities;
      const session = capabilities?.options ? null : await openAcpSession(connection, { cwd });
      const setup = session?.setup ?? await connection.agent.request("session/options", { cwd });
      const payload = acpModelCatalog(setup);
      if (session && capabilities?.delete) {
        await connection.agent.request("session/delete", { sessionId: session.id });
      }
      if ((generations.get(providerId) ?? 0) === generation) {
        cache.set(providerId, { accountDir, executable, payload, loadedAt: Date.now() });
      }
      return payload;
    } finally {
      connection.close();
    }
  }
  return {
    loadCodexModels: options => load("codex-app-server", codexCommand(), codexEnvironment(), options),
    loadClaudeModels: options => load("claude-sdk", claudeCommand(), claudeEnvironment(), options),
    invalidateProviderModels(providerId) {
      generations.set(providerId, (generations.get(providerId) ?? 0) + 1);
      cache.delete(providerId);
    }
  };
}
