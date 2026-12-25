import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAntigravityProvider } from "../src/agent-provider/providers/antigravityProvider.mjs";
import { createProviderModelCatalogLoaders } from "../src/adapters/providerModelCatalogLoaders.mjs";
import { FirstRunSetupService } from "../src/application/firstRunSetupService.mjs";
import { AgentProviderRegistry } from "../src/agent-provider/agentProviderRegistry.mjs";

test("Antigravity probe launches native ACP and receives a streamed response", async t => {
  const dir = await mkdtemp(join(tmpdir(), "fake-agy-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const executable = join(dir, "agy");
  await writeFile(executable, `#!/usr/bin/env node
if (process.argv[2] !== "acp") process.exit(2);
const emit = value => console.log(JSON.stringify({ jsonrpc: "2.0", ...value }));
require("node:readline").createInterface({input: process.stdin}).on("line", line => {
  const {id, method, params} = JSON.parse(line);
  if (method === "initialize") emit({id, result:{protocolVersion:params.protocolVersion, agentCapabilities:{loadSession:true}}});
  if (params?.mcpServers?.length && params.mcpServers[0]?.name !== "corptie") process.exit(3);
  if (method === "session/new" || method === "session/load") emit({id,result:{sessionId:params.sessionId || "session-1",
    models:{currentModelId:"basic",availableModels:[{modelId:"basic",name:"Basic"},{modelId:"pro",name:"Pro"}]}}});
  if (method === "session/set_model") emit(params.modelId === "pro" ? {id,result:{}} : {id,error:{code:-32602,message:"Invalid model"}});
  if (method === "session/prompt") {
    emit({method:"session/update",params:{sessionId:params.sessionId,update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"OK"}}}});
    emit({id,result:{stopReason:"end_turn",usage:{totalTokens:50}}});
  }
});
`, { mode: 0o700 });
  const events = [], live = [];
  const settled = Promise.withResolvers();
  const ingest = async (_reference, event) => {
    assert.deepEqual(live, ["assistant.message.delta","assistant.message.completed","turn.completed"]);
    events.push(event);
    if (event.type.startsWith("turn.")) settled.resolve();
  };
  const { loadAntigravityModels } = createProviderModelCatalogLoaders({
    defaultWorkspacePath: () => dir, antigravityCommand: () => executable, antigravityEnvironment: () => process.env
  });
  const settings = new FirstRunSetupService({
    path: () => join(dir, "setup.json"), hasProjects: () => false, findAssistantSession: () => null,
    providers: [{ id: "antigravity", name: "Google Antigravity", discover: () => executable, configure: async () => {} }]
  });
  const registry = new AgentProviderRegistry([createAntigravityProvider({
    executable: () => settings.command("antigravity", () => executable), ingest, listModels: loadAntigravityModels, publishLive: (_,event) => live.push(event.type),
    attachTools: attachment => attachment
  })], { executionPolicy: { isEnabled: id => settings.isEnabled(id) } });
  const provider = registry.get("antigravity");
  assert.equal(registry.descriptors()[0].executionEnabled, false);
  await settings.saveSettings({ providers: [{ providerId: "antigravity", path: executable, enabled: true }] });
  assert.equal(registry.descriptors()[0].executionEnabled, true);
  const toolHost = { providerAttachment: await provider.attachTools({
    mcpServers: { corptie: { command: process.execPath, args: [] } }, instructions: "Test role"
  }) };
  assert.equal(provider.probeToolSchemaCapabilities().restrictedGateway, true);
  assert.deepEqual((await provider.listModels()).models.map(model => model.id), ["basic", "pro"]);
  const session = await provider.createSession({ cwd: dir, title: "Offline test", toolHost });
  const reference = { providerSessionId: session.external.sessionId };
  t.after(() => provider.disconnectSession(reference));
  assert.equal((await provider.switchModel(reference, "pro")).external.currentModel, "pro");
  const pids = await provider.worktreeProcesses(reference, { path: dir });
  assert.equal(pids.length, 1);
  assert.deepEqual(await provider.worktreeProcesses({ providerSessionId: "other" }, { path: dir }), []);
  const receipt = await provider.send(reference, "Hello");
  await settled.promise;
  assert.equal(events[0].payload.item.text, "OK");
  assert.equal(events[0].payload.item.presentationRole, "final_answer");
  assert.equal(events[0].turnId, receipt.turnId);
  assert.equal(events[1].type, "turn.completed");
  assert.deepEqual(events[1].turnUsage, { total: 50 });
  assert.deepEqual(await provider.worktreeProcesses(reference, { path: dir, release: true }), pids);
  assert.deepEqual(await provider.worktreeProcesses(reference, { path: dir }), []);
  const resumed = await provider.resumeSession({ ...reference, metadata: { session } });
  assert.equal(resumed.external.currentModel, "pro");
  assert.deepEqual(await provider.testConnection({ executable: "/untrusted/from-http" }), { ok: true, provider: "antigravity" });
});

test("missing agy reports an actionable setup error", async () => {
  const provider = createAntigravityProvider({ executable: "/missing-corptie-test-bin/agy" });
  await assert.rejects(provider.testConnection(), { code: "ANTIGRAVITY_CLI_NOT_FOUND" });
});
