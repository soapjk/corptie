import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { connectAcpAgent } from "./acpConnection.mjs";
import { openAcpSession } from "./acpSession.mjs";
import { codexFastModeOption } from "../utils/codexRuntimeConfig.mjs";

function choices(option) {
  return (option?.options ?? []).flatMap(entry => entry.options ?? [entry]);
}

function reasoningFor(model, selected, effort) {
  // Codex ACP exposes per-model choices separately from the session's live selector.
  const metadata = model._meta?.jetbrains?.air?.reasoningEfforts;
  const live = model.value === selected && effort;
  const values = live ? choices(effort).map(option => option.value) : metadata?.values;
  const reasoningLevels = [...new Set((Array.isArray(values) ? values : [])
    .filter(value => typeof value === "string" && value.trim()).map(value => value.trim()))];
  const preferred = live ? effort.currentValue : metadata?.recommended;
  return { reasoningLevels, defaultReasoningLevel: reasoningLevels.includes(preferred) ? preferred : null };
}

export function acpModelCatalog(setup) {
  const options = setup.configOptions ?? [];
  const selector = options.find(option => option.category === "model");
  const effort = options.find(option => option.category === "thought_level");
  const selected = selector?.currentValue ?? setup.models?.currentModelId ?? null;
  // session/options advertises a live speed selector only for its own model.
  // Other models carry the same native capability in the pinned adapter's metadata.
  const selectedSupportsFast = Boolean(codexFastModeOption(options));
  const entries = selector ? choices(selector) : (setup.models?.availableModels ?? [])
    .map(model => ({ ...model, value: model.modelId }));
  return {
    currentModel: selected,
    currentReasoningLevel: effort?.currentValue ?? null,
    models: entries.map(model => ({
      id: model.value, name: model.name, description: model.description ?? "",
      ...reasoningFor(model, selected, effort),
      ...(model._meta?.corptie?.audioInput === true && { audioInput: true }),
      serviceTiers: (model.value === selected ? selectedSupportsFast : model._meta?.corptie?.supportsFast === true)
        ? [{ id: "priority", name: "Fast" }] : []
    }))
  };
}

export function createProviderModelCatalogLoaders({
  defaultWorkspacePath, antigravityCommand, antigravityEnvironment, codexCommand, codexEnvironment, claudeCommand, claudeEnvironment,
  codexAuthentication, connect = connectAcpAgent
}) {
  const cache = new Map();
  const revisions = new Map();
  function modelCatalogScope(providerId) {
    if (!providerId) return null;
    if (!revisions.has(providerId)) revisions.set(providerId, randomUUID());
    return revisions.get(providerId);
  }
  async function load(providerId, executable, env, options = {}, launchArgs, executionAuthentication) {
    const generation = modelCatalogScope(providerId);
    const accountDir = providerId === "claude-sdk" ? env.CLAUDE_CONFIG_DIR : env.CODEX_HOME;
    const saved = cache.get(providerId);
    if (!options.refresh && saved?.accountDir === accountDir && saved?.executable === executable
        && Date.now() - saved.loadedAt < 300_000) return saved.payload;
    // A host used only for Git projects need never have created ~/corptie.
    // Discovery is account-level. Never create a workspace or change the cwd of a real turn.
    const preferred = defaultWorkspacePath();
    let cwd = preferred;
    try {
      if (!(await stat(preferred)).isDirectory()) cwd = homedir();
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
      cwd = homedir();
    }
    const connection = await connect({ providerId, cwd, env, executable,
      ...(executionAuthentication && { executionAuthentication }),
      ...(providerId === "codex-app-server" && {
        clientCapabilities: { _meta: { jetbrains: { air: { version: 1, capabilities: [] } } } }
      }),
      ...(launchArgs && { launchArgs }), onUpdate() {} });
    try {
      const capabilities = connection.handshake.agentCapabilities?.sessionCapabilities;
      const session = capabilities?.options ? null : await openAcpSession(connection, { cwd });
      const setup = session?.setup ?? await connection.agent.request("session/options", { cwd });
      const payload = acpModelCatalog(setup);
      if (session && capabilities?.delete) {
        await connection.agent.request("session/delete", { sessionId: session.id });
      }
      if ((modelCatalogScope(providerId)) === generation) {
        cache.set(providerId, { accountDir, executable, payload, loadedAt: Date.now() });
      }
      return payload;
    } finally {
      connection.close();
    }
  }
  return {
    loadAntigravityModels: async options => load("antigravity", antigravityCommand(),
      await antigravityEnvironment(), options, ["acp"]),
    loadCodexModels: options => load("codex-app-server", codexCommand(), codexEnvironment(), options, undefined, codexAuthentication?.()),
    loadClaudeModels: options => load("claude-sdk", claudeCommand(), claudeEnvironment(), options),
    modelCatalogScope,
    invalidateProviderModels(providerId) {
      revisions.delete(providerId);
      cache.delete(providerId);
    }
  };
}
