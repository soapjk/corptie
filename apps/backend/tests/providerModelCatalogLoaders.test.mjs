import assert from "node:assert/strict";
import test from "node:test";
import { acpModelCatalog, createProviderModelCatalogLoaders } from "../src/adapters/providerModelCatalogLoaders.mjs";

test("ACP catalog discovery uses the selected account and releases each discovery session", async () => {
  const calls = [];
  let home = "/accounts/a";
  const loaders = createProviderModelCatalogLoaders({
    codexCommand: () => "/runtime/codex", codexEnvironment: () => ({ CODEX_HOME: home }),
    claudeCommand: () => "/runtime/claude", claudeEnvironment: () => ({ CLAUDE_CONFIG_DIR: home }),
    defaultWorkspacePath: () => "/workspace",
    connect: async options => {
      calls.push(options);
      return {
        handshake: { agentCapabilities: { sessionCapabilities: { delete: {} } } },
        close: () => calls.push("close"),
        agent: { request: async (method, params) => {
          calls.push({ method, params });
          if (method === "session/delete") return {};
          return { sessionId: "discovery", configOptions: [
            { category: "model", currentValue: "alias", options: [{ group: "gateway",
              options: [{ value: "alias", name: "Gateway Model" }] }] },
            { category: "thought_level", currentValue: "medium", options: [{ value: "medium" }] }
          ] };
        } }
      };
    }
  });
  const first = await loaders.loadCodexModels();
  assert.equal(calls[0].clientCapabilities._meta.jetbrains.air.version, 1);
  assert.equal(first.currentModel, "alias");
  assert.deepEqual(first.models[0].reasoningLevels, ["medium"]);
  assert.equal(await loaders.loadCodexModels(), first);
  assert.equal(calls.length, 4);
  home = "/accounts/b";
  await loaders.loadCodexModels();
  assert.equal(calls[4].env.CODEX_HOME, home);
  await loaders.loadClaudeModels();
  assert.equal(calls[8].env.CLAUDE_CONFIG_DIR, home);
  assert.deepEqual(calls[10], { method: "session/delete", params: { sessionId: "discovery" } });
  assert.equal(calls[11], "close");
});

test("paired catalog identities rotate on invalidation and server replacement", () => {
  const loaders = createProviderModelCatalogLoaders({});
  const first = loaders.modelCatalogScope("first");
  const second = loaders.modelCatalogScope("second");
  assert.notEqual(first, second);
  assert.equal(loaders.modelCatalogScope("first"), first);
  loaders.invalidateProviderModels("first");
  assert.notEqual(loaders.modelCatalogScope("first"), first);
  assert.equal(loaders.modelCatalogScope("second"), second);
  assert.notEqual(createProviderModelCatalogLoaders({}).modelCatalogScope("second"), second);
});

test("Codex model metadata supplies only the matching model's supported strengths", () => {
  const catalog = acpModelCatalog({ configOptions: [
    { category: "model", currentValue: "default", options: [
      { value: "default", name: "Default" },
      { value: "other", name: "Other", _meta: { jetbrains: { air: { reasoningEfforts: {
        values: ["low", "high", "high", "", { secret: "private" }], recommended: "high"
      } } } } },
      { value: "empty", name: "Empty" }
    ] },
    { category: "thought_level", currentValue: "medium", options: [{ value: "medium" }] }
  ] });
  assert.deepEqual(catalog.models.map(row => row.reasoningLevels), [["medium"], ["low", "high"], []]);
  assert.deepEqual(catalog.models.map(row => row.defaultReasoningLevel), ["medium", "high", null]);
  assert.ok(!JSON.stringify(catalog).includes("private"));
});
