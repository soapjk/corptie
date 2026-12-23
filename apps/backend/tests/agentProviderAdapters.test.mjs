import assert from "node:assert/strict";
import test from "node:test";
import { AgentProviderRegistry } from "../src/agent-provider/agentProviderRegistry.mjs";
import { AGENT_PROVIDER_CAPABILITIES } from "../src/agent-provider/contracts.mjs";
import { createClaudeAcpProvider } from "../src/agent-provider/providers/claudeAcpProvider.mjs";
import { createClaudeProviderRuntime } from "../src/agent-provider/bootstrap/claudeProviderBootstrap.mjs";
import { createAgentProviderRuntimeRegistry } from "../src/agent-provider/bootstrap/agentProviderBootstrap.mjs";
import { SessionApplicationService } from "../src/agent-provider/sessionApplicationService.mjs";
import { parseSlashCommand } from "../src/commands/unifiedCommands.mjs";


test("shared catalog and common commands work without a Provider-specific command adapter", async () => {
  const manager = recordingManager();
  const registry = new AgentProviderRegistry([createClaudeAcpProvider(manager)]);
  const service = new SessionApplicationService({ registry, resolveSessionReference: () => ({
    sessionId: "session:claude", providerId: "claude-sdk", providerSessionId: "native:claude",
    metadata: { session: { status: "complete" } }
  }) });
  const commands = await service.listConversationCommands("session:claude");
  assert.equal(commands.find(command => command.name === "goal").available, false);
  assert.equal(commands.find(command => command.name === "status").available, true);
  assert.equal(commands.find(command => command.name === "rename").available, true);
  await assert.rejects(service.validateConversationCommand("session:claude", { name: "goal", arguments: "build" }), { code: "CAPABILITY_UNSUPPORTED" });
  assert.match((await service.executeCommand("session:claude", { name: "status", arguments: "" })).text, /complete/);
  await service.executeCommand("session:claude", { name: "rename", arguments: "new-title" });
  assert.deepEqual(manager.calls, [["rename", "native:claude", "new-title"]]);
});

test("bootstrap does not advertise command execution or service tiers without an implementation", () => {
  const registry = createAgentProviderRuntimeRegistry({
    claudeProvider: createClaudeAcpProvider(recordingManager()),
    codexOperations: recordingCodexOperations()
  });
  assert.equal(registry.supports("codex-app-server", AGENT_PROVIDER_CAPABILITIES.CONVERSATION_COMMAND), false);
  assert.equal(registry.supports("codex-app-server", AGENT_PROVIDER_CAPABILITIES.SERVICE_TIER_SWITCH), false);
  assert.equal(registry.supports("claude-sdk", AGENT_PROVIDER_CAPABILITIES.SERVICE_TIER_SWITCH), false);
});

test("history reconciliation invokes only the registered reader for the bound thread", async () => {
  const capability = AGENT_PROVIDER_CAPABILITIES.TURN_HISTORY_RECONCILE;
  const reference = { providerSessionId: "thread" };
  const history = { items: [{ id: "message", turnId: "native-turn" }] };
  const registry = createAgentProviderRuntimeRegistry({
    claudeProvider: createClaudeAcpProvider(recordingManager()),
    codexOperations: { ...recordingCodexOperations(), send: () => assert.fail("unexpected send"),
      readTurnsForReconciliation(bound) { assert.equal(bound, reference); return history; } }
  });
  assert.equal(registry.supports("codex-app-server", capability), true);
  assert.equal(await registry.invoke("codex-app-server", capability, reference), history);
});

test("production bootstrap advertises and routes the implemented turn status probe", async () => {
  for (const supported of [false, true]) {
    const calls = [];
    const registry = createAgentProviderRuntimeRegistry({
      claudeProvider: createClaudeAcpProvider(recordingManager()),
      codexOperations: { ...recordingCodexOperations(), ...(supported ? {
        probeTurnExecution: async (...args) => { calls.push(args); return { state: "running" }; }
      } : {}) }
    });
    assert.equal(registry.supports("codex-app-server", AGENT_PROVIDER_CAPABILITIES.TURN_EXECUTION_PROBE), supported);
    if (supported) {
      const reference = { providerSessionId: "thread" };
      assert.deepEqual(await registry.invoke("codex-app-server", AGENT_PROVIDER_CAPABILITIES.TURN_EXECUTION_PROBE, reference, "turn"), { state: "running" });
      assert.deepEqual(calls, [[reference, "turn"]]);
    }
  }
});

test("Codex production bootstrap exposes conversation branching only with a fork operation", async () => {
  const calls = [];
  const claudeManager = recordingManager();
  claudeManager.fork = async () => ({ id: "claude:forked" });
  const registry = createAgentProviderRuntimeRegistry({
    claudeProvider: createClaudeAcpProvider(claudeManager),
    codexOperations: {
      ...recordingCodexOperations(),
      forkSession: (input, context) => {
        calls.push([input, context]);
        return { id: "thread:forked" };
      }
    }
  });
  const session = registry.decorateSession("codex-app-server", {
    sessionKind: "worker", status: "complete", archived: false
  });
  assert.equal(registry.supports("codex-app-server", AGENT_PROVIDER_CAPABILITIES.SESSION_FORK), true);
  assert.equal(registry.supports("codex-app-server", AGENT_PROVIDER_CAPABILITIES.SESSION_FORK_WHILE_BUSY), true);
  assert.equal(session.actions.fork.available, true);
  assert.equal(registry.decorateSession("codex-app-server", {
    sessionKind: "worker", status: "running", archived: false
  }).actions.fork.available, true);
  assert.equal(registry.decorateSession("claude-sdk", {
    sessionKind: "worker", status: "running", archived: false
  }).actions.fork.reason, "SESSION_BUSY");
  assert.deepEqual(await registry.invoke("codex-app-server", AGENT_PROVIDER_CAPABILITIES.SESSION_FORK,
    { title: "Branch" }, { forkSource: { point: { turnId: "turn:one" } } }), { id: "thread:forked" });
  assert.equal(calls.length, 1);

  const withoutFork = createAgentProviderRuntimeRegistry({
    claudeProvider: createClaudeAcpProvider(recordingManager()),
    codexOperations: recordingCodexOperations()
  });
  assert.equal(withoutFork.supports("codex-app-server", AGENT_PROVIDER_CAPABILITIES.SESSION_FORK), false);
  assert.equal(withoutFork.supports("codex-app-server", AGENT_PROVIDER_CAPABILITIES.SESSION_FORK_WHILE_BUSY), false);
  assert.equal(withoutFork.decorateSession("codex-app-server", {
    sessionKind: "worker", status: "complete", archived: false
  }).actions.fork.reason, "CAPABILITY_UNSUPPORTED");
});

test("structured plan output is declared only by Providers whose adapters enable it", () => {
  const registry = createAgentProviderRuntimeRegistry({
    claudeProvider: createClaudeAcpProvider(recordingManager()),
    codexOperations: recordingCodexOperations()
  });
  assert.equal(registry.supports("codex-app-server", AGENT_PROVIDER_CAPABILITIES.EXECUTION_PLAN_EVENTS), true);
  assert.equal(registry.supports("claude-sdk", AGENT_PROVIDER_CAPABILITIES.EXECUTION_PLAN_EVENTS), true);
  const disabledClaude = createClaudeAcpProvider(recordingManager(), { structuredPlanEvents: false });
  assert.equal(disabledClaude.descriptor.capabilities.includes(AGENT_PROVIDER_CAPABILITIES.EXECUTION_PLAN_EVENTS), false);
  const disabledRuntime = createClaudeProviderRuntime({ store: {}, structuredPlanEvents: false });
  assert.equal(disabledRuntime.manager.structuredPlanEvents, false);
  assert.equal(disabledRuntime.descriptor.capabilities.includes(AGENT_PROVIDER_CAPABILITIES.EXECUTION_PLAN_EVENTS), false);
  assert.throws(() => createClaudeAcpProvider(disabledRuntime.manager, { structuredPlanEvents: true }),
    /declaration must match/);
});

test("multi-question input dispatches only through a declared Provider capability", async () => {
  const calls = [];
  const registry = createAgentProviderRuntimeRegistry({
    claudeProvider: createClaudeAcpProvider(recordingManager()),
    codexOperations: {
      ...recordingCodexOperations(),
      respondToUserInput: (reference, input) => {
        calls.push({ providerSessionId: reference.providerSessionId, input });
        return { ok: true };
      }
    }
  });
  assert.equal(registry.supports("codex-app-server", AGENT_PROVIDER_CAPABILITIES.CONVERSATION_USER_INPUT), true);
  assert.equal(registry.supports("claude-sdk", AGENT_PROVIDER_CAPABILITIES.CONVERSATION_USER_INPUT), false);
  const service = new SessionApplicationService({ registry, resolveSessionReference: () => ({
    sessionId: "session:one", providerId: "codex-app-server", providerSessionId: "thread:one"
  }) });
  const input = { itemId: "input:one", answers: { route: ["A"] } };
  await service.respondToUserInput("session:one", input);
  assert.deepEqual(calls, [{ providerSessionId: "thread:one", input }]);
  const unsupported = new SessionApplicationService({ registry, resolveSessionReference: () => ({
    sessionId: "session:claude", providerId: "claude-sdk", providerSessionId: "claude:one"
  }) });
  await assert.rejects(unsupported.respondToUserInput("session:claude", input), {
    code: "CAPABILITY_UNSUPPORTED"
  });
});

function recordingManager(provider = "claude-sdk") {
  const calls = [];
  const manager = {
    calls,
    list: (options) => [{ id: `pty:${provider}-a`, external: { provider }, options }],
    detail: (id) => ({ id }),
    read: (id) => ({ id }),
    start: (input) => calls.push(["start", input]),
    reconnect: (id) => calls.push(["reconnect", id]),
    delete: (id) => calls.push(["delete", id]),
    rename: (id, title) => calls.push(["rename", id, title]),
    disconnect: (id) => calls.push(["disconnect", id]),
    send: (id, message) => calls.push(["send", id, message]),
    write: (id, message, options) => calls.push(["write", id, message, options]),
    interrupt: (id) => calls.push(["interrupt", id]),
    respondToChoice: (id, input) => calls.push(["choice", id, input]),
    switchModel: (id, model) => calls.push(["model", id, model]),
    switchReasoning: (id, level) => calls.push(["reasoning", id, level])
  };
  return manager;
}

test("Claude manager is isolated behind the common Agent Provider contract", async () => {
  const manager = recordingManager();
  const provider = createClaudeAcpProvider(manager);
  const registry = new AgentProviderRegistry([provider]);
  const reference = { providerSessionId: "claude-native-a" };
  await registry.invoke(
    "claude-sdk",
    AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND,
    reference,
    "hello"
  );
  assert.equal(
    provider.descriptor.capabilities.includes(AGENT_PROVIDER_CAPABILITIES.REASONING_SWITCH),
    true
  );
  await registry.invoke(
    "claude-sdk",
    AGENT_PROVIDER_CAPABILITIES.MODEL_SWITCH,
    reference,
    "claude-model"
  );
  await registry.invoke(
    "claude-sdk",
    AGENT_PROVIDER_CAPABILITIES.REASONING_SWITCH,
    reference,
    "high"
  );
  await registry.invoke(
    "claude-sdk",
    AGENT_PROVIDER_CAPABILITIES.SESSION_RENAME,
    reference,
    "Renamed"
  );
  assert.deepEqual(manager.calls, [
    ["send", "claude-native-a", "hello"],
    ["model", "claude-native-a", "claude-model"],
    ["reasoning", "claude-native-a", "high"],
    ["rename", "claude-native-a", "Renamed"]
  ]);
});


test("Provider bootstrap accepts external Provider factories without knowing their ids", async () => {
  const claude = createClaudeAcpProvider(recordingManager());
  const registry = createAgentProviderRuntimeRegistry({
    claudeProvider: claude,
    codexOperations: recordingCodexOperations(),
    providerContext: { marker: "context-value" },
    additionalProviders: [
      (context) => ({
        descriptor: {
          id: "external.provider",
          displayName: context.marker,
          transport: "test",
          aliases: ["external"]
        },
        listSessions: () => [],
        readSession: (reference) => ({ id: reference.providerSessionId })
      })
    ]
  });

  assert.equal(registry.get("external").descriptor.displayName, "context-value");
  assert.deepEqual(registry.descriptors().map((descriptor) => descriptor.id), [
    "claude-sdk",
    "codex-app-server",
    "external.provider"
  ]);
  assert.equal(
    registry.get("codex-app-server").descriptor.capabilities.includes(
      AGENT_PROVIDER_CAPABILITIES.SESSION_BINDING_PROBE
    ),
    true
  );
});

test("Codex runtime bootstrap keeps a failed Session sendable for binding recovery", () => {
  const registry = createAgentProviderRuntimeRegistry({
    claudeProvider: createClaudeAcpProvider(recordingManager()),
    codexOperations: recordingCodexOperations()
  });
  const session = registry.decorateSession("codex-app-server", {
    id: "session:capacity",
    status: "failed",
    sendUnavailableReason: "Selected model is at capacity. Please try a different model.",
    capabilities: { canSend: false }
  });

  assert.equal(
    registry.get("codex-app-server").descriptor.capabilities.includes(
      AGENT_PROVIDER_CAPABILITIES.SESSION_FAILED_BINDING_RECOVERY
    ),
    true
  );
  assert.deepEqual(session.actions.send, {
    available: true,
    reason: null,
    retryable: false
  });
});

test("Codex runtime bootstrap advertises durable Session recovery stabilization", async () => {
  const operations = recordingCodexOperations();
  const registry = createAgentProviderRuntimeRegistry({
    claudeProvider: createClaudeAcpProvider(recordingManager()),
    codexOperations: operations
  });
  const provider = registry.get("codex-app-server");

  assert.equal(
    provider.descriptor.capabilities.includes(
      AGENT_PROVIDER_CAPABILITIES.SESSION_RECOVERY_STABILIZE
    ),
    true
  );
  assert.deepEqual(
    await registry.invoke(
      "codex-app-server",
      AGENT_PROVIDER_CAPABILITIES.SESSION_RECOVERY_STABILIZE,
      { providerSessionId: "thread:recovery" },
      { expectedMarker: "CORPTIE_RECOVERY_STABILIZED" }
    ),
    { durable: true }
  );
});

function recordingCodexOperations() {
  return {
    listSessions: () => [],
    readSession: (reference) => ({ id: reference.providerSessionId }),
    createSession: () => ({}),
    resumeSession: () => ({}),
    stabilizeRecoverySession: () => ({ durable: true }),
    prepareExecution: () => ({}),
    probeBinding: () => ({ ready: true }),
    deleteSession: () => true,
    restartSession: () => ({}),
    renameSession: () => ({}),
    send: () => ({}),
    clearConversation: () => ({}),
    interrupt: () => ({}),
    respondToApproval: () => ({}),
    listModels: () => ({ models: [] }),
    switchModel: () => ({}),
    switchReasoning: () => ({}),
    updatePermissions: () => ({}),
    prepareWorkspaceTransition: () => ({}),
    runBackgroundPrompt: () => ({}),
    readAccountUsage: () => ({}),
    readSessionUsage: () => ({}),
    attachTools: () => ({}),
    manageTurnChanges: () => ({})
  };
}

for (const providerId of ["codex-app-server","claude-sdk","antigravity","openclacky"]) {
  test(providerId+" worker Goal only starts through the host and requires pause and tool support",async()=>{
    const calls=[];
    const reference={logicalSessionId:"worker",bindingId:"binding",sessionId:"runner",
      providerSessionId:"thread",providerId,metadata:{session:{sessionKind:"worker",workerSessionId:"worker",status:"complete"}}};
    let unsupported=null;
    const service=new SessionApplicationService({registry:{
      get:()=>({descriptor:{capabilities:{}}}),invoke:assert.fail,
      supports:(id,capability)=>id===providerId && capability!==unsupported
    },resolveSessionReference:()=>reference,goalCommand:async input=>{calls.push(input);return {text:"accepted"};}});
    const run=args=>service.executeCommand("worker",{name:"goal",arguments:args},{source:{type:"desktop"},commandId:"cmd"});
    await run("deliver");
    assert.equal(calls[0].bindingId,"binding");
    assert.equal(calls[0].workerSessionId,"worker");
    for(const missing of ["CONVERSATION_SEND","CONVERSATION_INTERRUPT","TOOL_HOST_ATTACH"]) {
      unsupported=AGENT_PROVIDER_CAPABILITIES[missing];
      assert.ok(unsupported);
      await assert.rejects(run("deliver"),{code:"CAPABILITY_UNSUPPORTED"});
    }
    await run("pause");
    assert.deepEqual(calls.map(call=>call.args),["deliver","pause"]);
    reference.logicalSessionId="shadow";
    await assert.rejects(run("resume"),{code:"CAPABILITY_UNSUPPORTED"});
  });
}
