import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { acpModelCatalog, createProviderModelCatalogLoaders } from "../src/adapters/providerModelCatalogLoaders.mjs";

test("the installed Codex ACP adapter advertises Fast per model without opening a thread", async t => {
  // Use the real pinned adapter and SDK, with a synthetic stdio app-server.
  const root = await mkdtemp(join(tmpdir(), "corptie-fast-catalog-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const executable = join(root, "codex.cjs");
  await writeFile(executable, `#!/usr/bin/env node
const models = ["selected", "alternate", "ordinary"].map(id => ({
  id, model: id, displayName: id, description: id, isDefault: id === "selected",
  defaultReasoningEffort: "high", supportedReasoningEfforts: [{ reasoningEffort: "high", description: "High" }],
  inputModalities: id === "alternate" ? ["text", "audio"] : ["text"],
  additionalSpeedTiers: id === "ordinary" ? [] : ["fast"]
}));
const replies = {
  initialize: { codexHome: process.env.CODEX_HOME },
  "account/read": { account: null, requiresOpenaiAuth: false },
  "experimentalFeature/list": { data: [] }, "permissionProfile/list": { data: [] },
  "config/read": { config: { model: "selected" }, layers: [], origins: {} },
  "model/list": { data: models, nextCursor: null }
};
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method } = JSON.parse(line);
  if (id == null) return;
  const reply = Object.hasOwn(replies, method) ? { result: replies[method] } : { error: { code: -32601, message: method } };
  console.log(JSON.stringify({ jsonrpc: "2.0", id, ...reply }));
});`, { mode: 0o700 });
  const loader = createProviderModelCatalogLoaders({
    defaultWorkspacePath: () => root, codexCommand: () => executable,
    codexEnvironment: () => ({ PATH: process.env.PATH, HOME: root, CODEX_HOME: root })
  });
  const catalog = await loader.loadCodexModels();
  assert.equal(catalog.currentModel, "selected");
  const fast = [{ id: "priority", name: "Fast" }];
  assert.deepEqual(catalog.models.map(row => row.serviceTiers), [fast, fast, []]);
  assert.deepEqual(catalog.models.map(row => row.audioInput), [undefined, true, undefined]);
  assert.deepEqual(catalog.models[1].reasoningLevels, ["high"]);
});

test("a host without a default workspace can list models without creating a directory or retrying a missing executable", async () => {
  const missing = join(tmpdir(), `corptie-absent-catalog-${process.pid}`, "workspace");
  const calls = [];
  const loader = createProviderModelCatalogLoaders({
    defaultWorkspacePath: () => missing, codexCommand: () => "codex", codexEnvironment: () => ({}),
    connect: async ({ cwd }) => {
      calls.push(cwd);
      if (calls.length > 1) throw Object.assign(new Error("executable missing"), { code: "ENOENT" });
      return {
        handshake: { agentCapabilities: { sessionCapabilities: { options: {} } } },
        agent: { request: async (method, input) => {
          assert.equal(method, "session/options");
          assert.equal(input.cwd, cwd);
          return { models: { currentModelId: "test", availableModels: [{ modelId: "test", name: "Test" }] } };
        } }, close() {}
      };
    }
  });
  const catalog = await loader.loadCodexModels();
  assert.equal(catalog.models[0].id, "test");
  assert.equal(await loader.loadCodexModels(), catalog);
  await assert.rejects(loader.loadCodexModels({ refresh: true }), { code: "ENOENT" });
  assert.deepEqual(calls, [homedir(), homedir()]);
});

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
