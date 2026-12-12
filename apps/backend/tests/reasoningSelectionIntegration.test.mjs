import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { createCodexSessionCommands } from "../src/adapters/codexSessionCommands.mjs";
import { AgentProviderRegistry } from "../src/agent-provider/agentProviderRegistry.mjs";
import { createCodexAcpProvider } from "../src/agent-provider/providers/codexAcpProvider.mjs";
import { AGENT_PROVIDER_CAPABILITIES as C } from "../src/agent-provider/contracts.mjs";
import { SessionApplicationService } from "../src/agent-provider/sessionApplicationService.mjs";
import { ClientSessionAPI } from "../src/application/clientSessionAPI.mjs";
import { codexTurnRuntimeConfig } from "../src/utils/codexRuntimeConfig.mjs";
import { openAcpConversation } from "../src/adapters/acpConversation.mjs";

test("Codex rejects a changed or missing effort acknowledgement before committing", async () => {
  for (const currentValue of ["medium", null]) {
    const option = { id: "reasoning_effort", category: "thought_level", currentValue: "low" };
    const conversation = await openAcpConversation({ providerId: "codex-app-server" }, { cwd: tmpdir() }, async () => ({
      handshake: {}, close() {}, agent: { request: async method => method === "session/new"
        ? { sessionId: "isolated", configOptions: [option] }
        : { configOptions: currentValue ? [{ ...option, currentValue }] : [] } }
    }));
    await assert.rejects(conversation.configure("thought_level", "high"), { code: "REASONING_CONFIGURATION_UNCONFIRMED" });
    conversation.close();
  }
});

test("Codex selection survives SQLite reopen and failed writes leave the last effective choice intact", async t => {
  const folder = await mkdtemp(join(tmpdir(), "corptie-reasoning-"));
  const paths = { dbPath: join(folder, "state.sqlite"), configPath: join(folder, "config.json") };
  let store = new CorptieStore(paths);
  t.after(async () => {
    await store.close();
    await rm(folder, { recursive: true, force: true });
  });
  await store.initialize();
  const id = "codex:reasoning-test";
  const providerId = "codex-app-server";
  store.upsertSession({ id, title: "Reasoning", agent: "Codex", status: "complete",
    updatedAt: new Date().toISOString(), external: { provider: providerId, threadId: "reasoning-test" } });
  const levels = ["low", "medium", "high", "xhigh", "max", "ultra"];
  const catalog = { currentModel: "model", models: [{ id: "model", name: "Model", reasoningLevels: levels }] };
  let locked = false;
  const registry = new AgentProviderRegistry([createCodexAcpProvider({
    listModels: () => catalog,
    switchReasoning(reference, level) {
      const commands = createCodexSessionCommands({ store, now: () => new Date().toISOString(),
        upsertManagedCodexSession: session => store.upsertSession(session) });
      return commands.updateCodexProviderConfiguration(reference, { currentReasoningLevel: level });
    }
  }, { capabilities: [C.MODEL_LIST, C.REASONING_SWITCH] })]);
  const service = new SessionApplicationService({ registry, resolveSessionReference: () => ({
    providerId, sessionId: id, providerSessionId: "reasoning-test", session: store.getSession(id)
  }) });
  const client = new ClientSessionAPI({ store, imageUploads: {}, messageStore: { initializeReliableMessageSchema: async () => {} },
    readSession: () => ({ sessionId: id, session: store.getSession(id) }),
    actions: session => registry.decorateSession(providerId, {
      ...session, capabilities: { canSwitchReasoning: !locked }
    }).actions,
    composer: { read: key => service.listModelsForSession(key), update: (key, _, value) => service.switchReasoning(key, value) }
  });
  const set = reasoningLevel => client.configuration({}, id, { reasoningLevel });
  for (const level of levels) {
    assert.equal((await set(level)).currentReasoningLevel, level);
    assert.equal((await client.capabilities({}, id)).currentReasoningLevel, level);
  }
  await assert.rejects(set("missing"), { code: "UNSUPPORTED_REASONING_LEVEL" });
  locked = true;
  assert.equal((await client.configuration({}, id)).switchReasoning.reason, "SESSION_CONFIGURATION_LOCKED");
  await assert.rejects(set("low"), { code: "SESSION_CONFIGURATION_LOCKED" });
  locked = false;
  catalog.models = [];
  await assert.rejects(set("low"), { code: "REASONING_OPTIONS_UNAVAILABLE" });
  await store.save();
  await store.close();
  store = new CorptieStore(paths);
  await store.initialize();
  assert.equal((await client.configuration({}, id)).currentReasoningLevel, "ultra");
  assert.equal(codexTurnRuntimeConfig(store.getSession(id), { reasoningEffort: "medium" }).reasoningEffort, "ultra");
});
