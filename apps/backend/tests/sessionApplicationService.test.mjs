import assert from "node:assert/strict";
import test from "node:test";
import { AgentProviderRegistry } from "../src/agent-provider/agentProviderRegistry.mjs";
import { CallbackAgentProvider } from "../src/agent-provider/callbackAgentProvider.mjs";
import { AGENT_PROVIDER_CAPABILITIES, AgentProviderCapabilityError } from "../src/agent-provider/contracts.mjs";
import {
  SessionApplicationService,
  SessionNotFoundError,
  validateReasoningLevelForModel
} from "../src/agent-provider/sessionApplicationService.mjs";

test("native fork uses a fresh tool attachment and the ordinary binding finalization without sending a prompt", async () => {
  const calls = [];
  const forkSource = { reference: { providerId: "neutral", providerSessionId: "source" }, point: { turnId: "turn" } };
  const registry = new AgentProviderRegistry([new CallbackAgentProvider({ id: "neutral", displayName: "Neutral", transport: "test",
    capabilities: [AGENT_PROVIDER_CAPABILITIES.SESSION_FORK] }, {
    forkSession: async (input, context) => { calls.push("fork"); assert.equal(context.forkSource, forkSource);
      assert.equal(input.title, "New"); return { id: "new", sessionKind: "assistantChat" }; }
  })]);
  const service = new SessionApplicationService({ registry, resolveSessionReference: () => null,
    toolHostService: { prepareSession: async (_id, context) => {
      assert.equal(context.actorId, "agent:new"); assert.equal(context.forkSource, undefined); calls.push("tools"); return null;
    } },
    bindCreatedSession: async ({ session }) => { calls.push("bind"); return { sessionId: session.id }; }
  });
  const result = await service.createSession("neutral", { title: "New", sessionKind: "assistantChat" }, { actorId: "agent:new", forkSource });
  assert.equal(result.id, "new"); assert.deepEqual(calls, ["tools", "fork", "bind"]);
});

test("an expired delegation is rejected before dispatch", async () => {
  const { service, calls } = fixture();
  service.resolveExecutionPolicy = () => { throw Object.assign(new Error("expired"), {code:"COORDINATION_DELEGATION_UNAVAILABLE"}); };
  await assert.rejects(service.sendMessage("logical-a", "continue"), { code: "COORDINATION_DELEGATION_UNAVAILABLE" });
  assert.deepEqual(calls, []);
});

test("a task in host coordination keeps handling the user message during a workspace conflict", async () => {
  const { service, calls } = fixture();
  const resolve = service.resolveSessionReference;
  service.resolveSessionReference = async (...args) => {
    const reference = await resolve(...args);
    return {...reference, metadata:{...reference.metadata,session:{...reference.metadata?.session,workerSessionId:"parent"}}};
  };
  service.resolveExecutionPolicy = () => "delegated-session";
  const receipt={turnId:"coordination:one",delivery:"accepted"};
  service.coordinationTurns = {admitMessage:()=>({coordinated:true}),send:async()=>receipt};
  assert.equal(await service.sendMessage("logical-a","继续",{source:{type:"desktop"}}),receipt);
  assert.deepEqual(calls,[]);
});

test("stale workspace composer actions never reach the new Provider binding", async () => {
  const service = new SessionApplicationService({
    registry: { invoke: () => assert.fail("stale binding must not invoke the Provider") },
    resolveSessionReference: async () => ({ sessionId: "session:one", logicalSessionId: "logical:one",
      providerId: "second", providerSessionId: "native:two", routingVersion: 4 })
  });
  for (const [action, value] of [["switchModel", "model"], ["switchReasoning", "medium"],
    ["switchServiceTier", "priority"], ["updatePermissions", { sandbox: "read-only", approvalPolicy: "on-request" }]]) {
    await assert.rejects(service[action]("session:one", value, { expectedRoutingVersion: 3 }), { code: "SESSION_BINDING_CHANGED" });
  }
});

test("model selection persists only after the Provider acknowledges it", async () => {
  const calls = [];
  let reject = false;
  const service = new SessionApplicationService({
    registry: { invoke: async () => {
      if (reject) throw new Error("model rejected");
      calls.push("acknowledged");
      return { id: "session:one" };
    } },
    resolveSessionReference: async () => ({ sessionId: "session:one", providerId: "any-provider", providerSessionId: "native:one" }),
    persistModelSelection: async ({ modelId }) => { calls.push(modelId); return { persisted: true }; }
  });
  assert.deepEqual(await service.switchModel("session:one", "new"), { persisted: true });
  assert.deepEqual(calls, ["acknowledged", "new"]);
  reject = true;
  await assert.rejects(service.switchModel("session:one", "bad"), /model rejected/);
  assert.deepEqual(calls, ["acknowledged", "new"]);
});

test("binding failure removes the new Provider resource and orphan projection", async () => {
  const calls = [];
  const cause = Object.assign(new Error("Duplicate title"), { code: "SESSION_TITLE_CONFLICT" });
  const service = new SessionApplicationService({
    registry: {
      get: () => ({}),
      async invoke(_provider, capability, reference) {
        if (capability === AGENT_PROVIDER_CAPABILITIES.SESSION_CREATE) return { id: "pty:new", external: { sessionId: "new" } };
        assert.equal(capability, AGENT_PROVIDER_CAPABILITIES.SESSION_DELETE);
        assert.equal(reference.providerSessionId, "new");
        calls.push("provider-delete");
      }
    },
    resolveSessionReference: async () => null,
    bindCreatedSession: async () => { throw cause; },
    removeSessionBinding: async ({ reference }) => {
      assert.equal(reference.sessionId, "pty:new");
      calls.push("projection-delete");
    }
  });
  await assert.rejects(service.createSession("claude-sdk"), (error) => error === cause);
  assert.deepEqual(calls, ["provider-delete", "projection-delete"]);
});

for (const wrapped of [false, true]) test(`unknown creation commit preserves the Provider resource (${wrapped ? "wrapped" : "direct"})`, async () => {
  const unknown = Object.assign(new Error("Commit acknowledgement lost"), { code: "STORE_WRITE_COMMITTED_RESULT_UNAVAILABLE", committed: true });
  const cause = wrapped ? new Error("Finalization failed", { cause: unknown }) : unknown;
  const service = new SessionApplicationService({
    registry: { get: () => ({}), invoke: async (_id, capability) => {
      assert.equal(capability, AGENT_PROVIDER_CAPABILITIES.SESSION_CREATE, "an uncertain commit cannot authorize deletion");
      return { id: "session:uncertain" };
    } }, resolveSessionReference: async () => null,
    bindCreatedSession: async () => { throw cause; },
    removeSessionBinding: async () => assert.fail("the route may already have committed")
  });
  await assert.rejects(service.createSession("any-provider"), error => error === cause);
});

test("asynchronous execution policy completes before Provider creation", async () => {
  let release;
  const calls = [];
  const service = new SessionApplicationService({
    registry: { decorateSession: (_provider, session) => session, get: () => ({ descriptor: { metadata: {} } }), invoke: async () => { calls.push("create"); return { id: "created" }; } },
    resolveSessionReference: async () => null,
    resolveExecutionPolicy: () => new Promise(resolve => { release = resolve; })
  });
  const pending = service.createSession("any-provider");
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, []);
  release("delegated-session");
  assert.equal((await pending).id,"created");
  assert.deepEqual(calls, ["create"]);
});

test("a stale interrupt observation never reaches a replacement execution", async () => {
  const reference = { sessionId: "session", logicalSessionId: "logical", bindingId: "new-binding",
    routingVersion: 2, providerId: "any-provider", providerSessionId: "new-native",
    metadata: { session: { id: "session", external: { activeTurnId: "new-turn" } } } };
  const service = new SessionApplicationService({ registry: { invoke: () => assert.fail("replacement must keep running") },
    resolveSessionReference: async () => reference });
  await assert.rejects(service.interrupt("session", { expectedExecution: { ...reference, bindingId: "old-binding", turnId: "old-turn" } }),
    { code: "STALE_EXECUTION_OBSERVATION" });
});

for (const method of ["respondToApproval", "respondToUserInput"]) test(`${method} cannot answer a replacement binding after claim admission`, async () => {
  const current = { sessionId: "session", logicalSessionId: "logical", bindingId: "new", routingVersion: 2,
    providerId: "provider", providerSessionId: "new-native" };
  const service = new SessionApplicationService({ registry: { invoke: () => assert.fail("must not answer the replacement") },
    resolveSessionReference: async () => current });
  await assert.rejects(service[method]("session", { itemId: "old-question" }, {
    expectedReference: { ...current, bindingId: "old", routingVersion: 1, providerSessionId: "old-native" }
  }), { code: "SESSION_BINDING_CHANGED" });
});

test("archived Tasks cannot send, resume, or restart through any Provider", async () => {
  const service = new SessionApplicationService({
    registry: { invoke() { assert.fail("Archived Tasks must not invoke a Provider"); } },
    resolveSessionReference: async () => ({
      sessionId: "session:archived", providerId: "test-provider",
      providerSessionId: "thread:archived",
      metadata: { session: { archiveReason: "taskArchived", archived: true } }
    })
  });
  await assert.rejects(service.sendMessage("session:archived", "continue"), { code: "TASK_ARCHIVED" });
  await assert.rejects(service.resumeSession("session:archived"), { code: "TASK_ARCHIVED" });
  await assert.rejects(service.restartSession("session:archived"), { code: "TASK_ARCHIVED" });
});

function fixture(capabilities = [
  AGENT_PROVIDER_CAPABILITIES.SESSION_CREATE,
  AGENT_PROVIDER_CAPABILITIES.SESSION_RESUME,
  AGENT_PROVIDER_CAPABILITIES.SESSION_DELETE,
  AGENT_PROVIDER_CAPABILITIES.SESSION_RESTART,
  AGENT_PROVIDER_CAPABILITIES.SESSION_DISCONNECT,
  AGENT_PROVIDER_CAPABILITIES.SESSION_RENAME,
  AGENT_PROVIDER_CAPABILITIES.SESSION_EXECUTION_PREPARE,
  AGENT_PROVIDER_CAPABILITIES.SESSION_BINDING_PROBE,
  AGENT_PROVIDER_CAPABILITIES.MODEL_LIST,
  AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND,
  AGENT_PROVIDER_CAPABILITIES.CONVERSATION_CLEAR,
  AGENT_PROVIDER_CAPABILITIES.CONVERSATION_INTERRUPT,
  AGENT_PROVIDER_CAPABILITIES.CONVERSATION_APPROVE,
  AGENT_PROVIDER_CAPABILITIES.MODEL_SWITCH,
  AGENT_PROVIDER_CAPABILITIES.REASONING_SWITCH,
  AGENT_PROVIDER_CAPABILITIES.PERMISSIONS_UPDATE,
  AGENT_PROVIDER_CAPABILITIES.ACCOUNT_USAGE_READ,
  AGENT_PROVIDER_CAPABILITIES.SESSION_USAGE_READ,
  AGENT_PROVIDER_CAPABILITIES.TURN_CHANGES_MANAGE
]) {
  const calls = [];
  const provider = new CallbackAgentProvider({
    id: "fake.provider",
    displayName: "Fake Provider",
    transport: "fake",
    capabilities
  }, {
    listSessions: async () => [{ id: "logical-a", updatedAt: "2026-08-08T00:00:00.000Z" }],
    readSession: async (reference) => ({ id: reference.sessionId, source: "fake.provider" }),
    createSession: async (...args) => {
      calls.push(["createSession", ...args]);
      return { id: "legacy-created", title: "Created" };
    },
    resumeSession: async (...args) => {
      calls.push(["resumeSession", ...args]);
      return { id: "legacy-a", title: "Resumed" };
    },
    prepareExecution: async (...args) => {
      calls.push(["prepareExecution", ...args]);
      return { prepared: true };
    },
    probeBinding: async (...args) => {
      calls.push(["probeBinding", ...args]);
      return { ready: true };
    },
    deleteSession: async (...args) => {
      calls.push(["deleteSession", ...args]);
      return true;
    },
    restartSession: async (...args) => {
      calls.push(["restartSession", ...args]);
      return { status: "completed" };
    },
    disconnectSession: async (...args) => {
      calls.push(["disconnectSession", ...args]);
      return { status: "disconnected" };
    },
    renameSession: async (...args) => {
      calls.push(["renameSession", ...args]);
      return { title: args[1] };
    },
    listModels: async (...args) => {
      calls.push(["listModels", ...args]);
      return { models: [{ id: "fake-model" }] };
    },
    send: async (...args) => {
      calls.push(["send", ...args]);
      return { turnId: "turn:fake", delivery: "accepted" };
    },
    clearConversation: async (...args) => {
      calls.push(["clearConversation", ...args]);
      return { id: "legacy-a", title: "Cleared" };
    },
    interrupt: async (...args) => calls.push(["interrupt", ...args]),
    respondToApproval: async (...args) => calls.push(["respondToApproval", ...args]),
    switchModel: async (...args) => calls.push(["switchModel", ...args]),
    switchReasoning: async (...args) => calls.push(["switchReasoning", ...args]),
    updatePermissions: async (...args) => calls.push(["updatePermissions", ...args]),
    readAccountUsage: async (...args) => {
      calls.push(["readAccountUsage", ...args]);
      return { provider: "fake", available: true };
    },
    readSessionUsage: async (...args) => {
      calls.push(["readSessionUsage", ...args]);
      return { usedTokens: 10, contextWindow: 100 };
    },
    manageTurnChanges: async (...args) => calls.push(["manageTurnChanges", ...args])
  });
  const registry = new AgentProviderRegistry([provider]);
  const service = new SessionApplicationService({
    registry,
    resolveSessionReference: async (sessionId) => ["logical-a", "legacy-a"].includes(sessionId)
      ? {
          bindingId: "binding-a",
          logicalSessionId: "logical-a",
          sessionId: "legacy-a",
          providerId: "fake.provider",
          providerSessionId: "native-a",
          routingVersion: 3
        }
      : null,
    resolveSessionBinding: async (sessionId, bindingId) => sessionId === "logical-a" && bindingId === "binding-old"
      ? {
          sessionId: "legacy-a",
          logicalSessionId: "logical-a",
          bindingId,
          providerId: "fake.provider",
          providerSessionId: "native-old"
        }
      : null,
    bindCreatedSession: async ({ providerId, session }) => {
      calls.push(["bindCreatedSession", providerId, session.id]);
      return {
        sessionId: session.id,
        logicalSessionId: "logical-created"
      };
    },
    removeSessionBinding: async ({ reference }) => {
      calls.push(["removeSessionBinding", reference.sessionId]);
    },
    persistRenamedSession: async ({ reference, title, providerSession }) => {
      calls.push(["persistRenamedSession", reference.sessionId, title]);
      return { ...providerSession, id: reference.sessionId, title };
    }
  });
  return { calls, registry, service };
}

test("an authorized channel sends on the prepared route even while receipt storage is stalled", async () => {
  const { createSessionMessageOperation } = await import("../src/application/sessionMessageOperation.mjs");
  const { service, calls } = fixture();
  const reference = { ...await service.resolveSessionReference("logical-a"),
    preparedMessagePolicy: {}, ordinaryDispatch: {epoch:1, sessionContext:{}},
    metadata: {session:{id:"legacy-a",status:"complete"}} };
  service.resolveSessionReference = () => assert.fail("the claimed route is already verified");
  const receipt = Promise.withResolvers();
  let accepted, checks = 0;
  const operation = createSessionMessageOperation({
    store: {recordMessageDispatchReceipt: () => receipt.promise},
    sessionApplicationService: service, emitEvent() {}, now: () => new Date().toISOString()
  });
  const sending = operation.sendUnifiedSessionMessage("legacy-a","work",{type:"session_channel"},{
    fromAgentWorkQueue:true, onChannelAccepted: id => { accepted = id; },
    activeAdmission: {reference, ordinaryDispatch:reference.ordinaryDispatch,
      delivery:{sessionId:"legacy-a",deliveryId:null,bindingId:"binding-a",routingVersion:3},
      assertBindingCurrent:()=>{ checks++; } }
  });
  await Promise.race([sending, new Promise(resolve => setImmediate(resolve))]);
  assert.deepEqual(calls.map(call => call[0]), ["send"]);
  assert.equal(accepted,"turn:fake");
  assert.ok(checks > 1);
  receipt.resolve({accepted:true});
  assert.equal((await sending).accepted,true);
});

test("provider-neutral file delivery adds host-resolved metadata only at dispatch", async () => {
  const { calls, service } = fixture();
  const file = { fileName: "notes.md", byteLength: 2, sha256: "a".repeat(64) };
  const message = { text: "read", files: [file], images: [] };
  const resolvedFiles = [{ fileName: file.fileName, path: "/managed/session/abc.md" }];
  await service.sendMessage("logical-a", { ...message, resolvedFiles }, { source: "desktop" });
  const sent = calls.find(([action]) => action === "send")[2];
  assert.equal(sent.text.split("\n")[0], "read");
  assert.deepEqual(JSON.parse(sent.text.split("\n").at(-1)), resolvedFiles);
  assert.equal(message.text, "read");
  await assert.rejects(service.sendMessage("logical-a", message), { code: "INVALID_FILE_ATTACHMENT" });
  assert.equal(calls.filter(([action]) => action === "send").length, 1);
});

test("Session application service resolves stable logical ids before Provider calls", async () => {
  const { calls, service } = fixture();
  const receipt = await service.sendMessage("logical-a", "hello", { source: "desktop" });
  assert.deepEqual(receipt, { turnId: "turn:fake", delivery: "accepted", sessionId: "legacy-a",
    logicalSessionId: "logical-a", providerId: "fake.provider", providerSessionId: "native-a",
    bindingId: "binding-a", routingVersion: 3 });
  assert.deepEqual(calls, [[
    "send",
    {
      sessionId: "legacy-a",
      requestedSessionId: "logical-a",
      logicalSessionId: "logical-a",
      bindingId: "binding-a",
      providerId: "fake.provider",
      providerSessionId: "native-a",
      routingVersion: 3,
      metadata: {}
    },
    "hello",
    { source: "desktop" }
  ]]);
});

test("Session application service rejects dispatch while the shared route boundary is recovering", async () => {
  const { calls, registry } = fixture();
  const service = new SessionApplicationService({
    registry,
    resolveSessionReference: async () => ({
      sessionId: "legacy-a",
      logicalSessionId: "logical-a",
      providerId: "fake.provider",
      providerSessionId: "native-a"
    }),
    assertMessageDispatchAllowed: () => {
      const error = new Error("The Session is recovering.");
      error.code = "SESSION_BUSY";
      throw error;
    }
  });
  await assert.rejects(
    service.sendMessage("logical-a", "must not dispatch"),
    { code: "SESSION_BUSY" }
  );
  assert.deepEqual(calls, []);
});

test("Session application service prepares execution through the Provider-neutral contract", async () => {
  const { calls, service } = fixture();
  const preparation = await service.prepareExecution("logical-a", { source: "session-selection" });

  assert.deepEqual(preparation, { prepared: true });
  assert.equal(calls[0][0], "prepareExecution");
  assert.equal(calls[0][1].providerId, "fake.provider");
  assert.equal(calls[0][1].providerSessionId, "native-a");
  assert.equal(calls[0][2].source, "session-selection");
  assert.equal(calls[0][2].purpose, "session");
});

test("binding readiness invokes the Provider-neutral concrete probe contract", async () => {
  const f = fixture();
  await f.service.probeBindingReadiness("logical-a", { purpose: "binding-readiness-probe" });
  assert.equal(f.calls.at(-1)[0], "probeBinding");
  assert.equal(f.calls.at(-1)[1].providerSessionId, "native-a");
});

test("Session application service resolves context once and passes it through the common Provider contract", async () => {
  const { calls, registry } = fixture();
  const service = new SessionApplicationService({
    registry,
    resolveSessionReference: async () => ({
      sessionId: "legacy-a",
      providerId: "fake.provider",
      providerSessionId: "native-a"
    }),
    resolveMessageContext: async (reference) => ({
      prompt: `Context for ${reference.sessionId}`,
      documents: [{ referenceId: "ref-a" }]
    })
  });

  await service.sendMessage("legacy-a", "hello", { source: "desktop" });

  assert.equal(calls[0][0], "send");
  assert.equal(calls[0][2], "hello");
  assert.deepEqual(calls[0][3].sessionContext, {
    prompt: "Context for legacy-a",
    documents: [{ referenceId: "ref-a" }]
  });
});

test("Memory dispatch audit distinguishes Provider acceptance and rejection", async () => {
  const { registry } = fixture();
  const statuses = [];
  const reference = { sessionId: "legacy-a", providerId: "fake.provider", providerSessionId: "native-a" };
  const service = new SessionApplicationService({
    registry,
    resolveSessionReference: async () => reference,
    resolveMessageContext: async () => ({ prompt: "Remember the rule", memoryRecall: {
      id: "recall:one", memories: [{ id: "memory:one" }]
    } }),
    observeMemoryDispatch: (recall, status) => statuses.push([recall.id, status])
  });
  await service.sendMessage("legacy-a", "hello");
  assert.deepEqual(statuses, [["recall:one", "provider_accepted"]]);

  const originalInvoke = registry.invoke.bind(registry);
  registry.invoke = (...args) => args[1] === AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND
    ? Promise.reject(new Error("Provider send failed")) : originalInvoke(...args);
  await assert.rejects(service.sendMessage("legacy-a", "retry"), /Provider send failed/);
  assert.deepEqual(statuses.at(-1), ["recall:one", "provider_rejected"]);
});

test("Session application service owns Provider-neutral lifecycle and stable identity", async () => {
  const { calls, service } = fixture();
  const created = await service.createSession("fake.provider", { cwd: "/tmp/project" }, { source: "desktop" });
  assert.equal(created.id, "legacy-created");
  assert.equal(created.logicalSessionId, "logical-created");
  assert.equal(created.publicSessionId, "logical-created");
  assert.equal(created.actions.send.available, true);

  const resumed = await service.resumeSession("logical-a", { source: "desktop" });
  assert.equal(resumed.title, "Resumed");
  assert.deepEqual(await service.restartSession("logical-a"), { status: "completed" });
  assert.deepEqual(await service.disconnectSession("logical-a"), { status: "disconnected" });
  assert.deepEqual(await service.renameSession("logical-a", "Renamed"), { id: "legacy-a", title: "Renamed" });
  const deleted = await service.deleteSession("logical-a", { source: "desktop" });
  assert.deepEqual(deleted, {
    ok: true,
    deleted: true,
    sessionId: "legacy-a",
    logicalSessionId: "logical-a",
    providerId: "fake.provider"
  });
  assert.deepEqual(calls.map((call) => call[0]), [
    "createSession",
    "bindCreatedSession",
    "resumeSession",
    "restartSession",
    "disconnectSession",
    "persistRenamedSession",
    "deleteSession",
    "removeSessionBinding"
  ]);
});

test("worker Sessions support rename through the same lifecycle entry point", async () => {
  const calls = [];
  const service = new SessionApplicationService({
    registry: {
      invoke: async () => {
        calls.push("provider-invoked");
        return {};
      }
    },
    resolveSessionReference: async () => ({
      sessionId: "session:worker",
      providerId: "fake.provider",
      providerSessionId: "native:worker",
      metadata: { session: { sessionKind: "worker" } }
    })
  });

  await service.renameSession("session:worker", "IndependentName");
  assert.deepEqual(calls, ["provider-invoked"]);
});

test("Session restart audit records the provider-neutral caller source and stable route", async () => {
  const { service } = fixture();
  const events = [];
  service.observeLifecycle = (event) => events.push(event);

  await service.restartSession("logical-a", {
    source: "compatibility-route",
    actorId: "actor:desktop",
    idempotencyKey: "session-restart:request-one"
  });

  assert.deepEqual(events.map((event) => event.type), [
    "SessionRestartRequested",
    "SessionRestartInvocationCompleted"
  ]);
  assert.equal(events[0].source, "compatibility-route");
  assert.equal(events[0].actorId, "actor:desktop");
  assert.equal(events[0].logicalSessionId, "logical-a");
  assert.equal(events[0].providerBindingId, "binding-a");
  assert.equal(events[0].providerSessionId, "native-a");
  assert.equal(events[0].routingVersion, 3);
  assert.equal(events[1].resultStatus, "completed");
});

test("new Session finalizes Tool Host with the authoritative binding before returning", async () => {
  const calls = [];
  const toolHostContexts = [];
  const provider = new CallbackAgentProvider({
    id: "tool-host-provider",
    displayName: "Tool Host Provider",
    transport: "fake",
    capabilities: [
      AGENT_PROVIDER_CAPABILITIES.SESSION_CREATE,
      AGENT_PROVIDER_CAPABILITIES.SESSION_RESUME,
      AGENT_PROVIDER_CAPABILITIES.TOOL_HOST_ATTACH
    ]
  }, {
    createSession: async (input) => {
      calls.push(["create", input.toolHost.providerAttachment.phase]);
      return { id: "session:new" };
    },
    resumeSession: async (reference, context) => {
      calls.push(["finalize", reference.sessionId, context.toolHost.providerAttachment.phase]);
      return { id: reference.sessionId };
    },
    attachTools: async () => ({})
  });
  const service = new SessionApplicationService({
    registry: new AgentProviderRegistry([provider]),
    resolveRequiredToolDomains: (context) => context.sessionKind === "worker" ? ["artifacts"] : [],
    toolMaterializationPort: {
      async ensureDomainsApplied(logicalSessionId, domains, boundary) {
        calls.push(["ensure", logicalSessionId, domains, boundary]);
        return { appliedDomains: domains };
      }
    },
    toolHostService: {
      async prepareSession(_providerId, context) {
        toolHostContexts.push(context);
        return {
          actorId: context.actorId,
          providerAttachment: {
            phase: context.sessionId ? "authenticated" : "bootstrap"
          }
        };
      }
    },
    resolveSessionReference: async (sessionId) => sessionId === "session:new" ? {
      sessionId,
      logicalSessionId: "logical:new",
      bindingId: "binding:new",
      providerId: "tool-host-provider",
      providerSessionId: "native:new"
    } : null,
    bindCreatedSession: async ({ session }) => {
      calls.push(["bind", session.id]);
      return {
        sessionId: session.id,
        logicalSessionId: "logical:new",
        bindingId: "binding:new",
        providerSessionId: "native:new"
      };
    }
  });

  const created = await service.createSession(
    "tool-host-provider",
    { sessionKind: "worker" },
    {
      actorId: "agent:one",
      projectId: "work:one",
      workerSessionId: "session:one",
      sessionKind: "worker"
    }
  );

  assert.equal(created.logicalSessionId, "logical:new");
  assert.deepEqual(calls, [
    ["create", "bootstrap"],
    ["bind", "session:new"],
    ["finalize", "session:new", "authenticated"],
    ["ensure", "logical:new", ["artifacts"], {
      turnExecutionId: null,
      purpose: "session-create-finalization",
      activeTurn: false
    }]
  ]);
  assert.equal(toolHostContexts[0].purpose, "session-bootstrap");
  assert.equal(toolHostContexts[0].sessionId, undefined);
  assert.deepEqual(toolHostContexts[0].desiredToolDomains, ["artifacts"]);
  assert.deepEqual(toolHostContexts[1], {
    providerId: "tool-host-provider",
    actorId: "agent:one",
    projectId: "work:one",
    workerSessionId: "session:one",
    sessionKind: "worker",
    desiredToolDomains: ["artifacts"],
    purpose: "session-create-finalization",
    sessionId: "session:new",
    logicalSessionId: "logical:new",
    providerBindingId: "binding:new"
  });
});

test("existing Worker Session checks required domains after message admission", async () => {
  const calls = [];
  const provider = new CallbackAgentProvider({
    id: "turn-boundary-provider",
    displayName: "Turn Boundary Provider",
    transport: "fake",
    capabilities: [AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND]
  }, {
    send: async (_reference, _message, context) => {
      calls.push(["send", context.sessionContext.prompt]);
      return { turnId: "turn:boundary", delivery: "accepted" };
    }
  });
  let applied = false;
  const service = new SessionApplicationService({
    registry: new AgentProviderRegistry([provider]),
    resolveSessionReference: async () => ({
      sessionId: "session:worker",
      logicalSessionId: "logical:worker",
      bindingId: "binding:worker",
      providerId: "turn-boundary-provider",
      providerSessionId: "native:worker",
      metadata: {
        session: {
          id: "session:worker",
          sessionKind: "worker",
          agentId: "agent:worker",
          projectId: "work:one",
          workerSessionId: "session:one"
        }
      }
    }),
    resolveRequiredToolDomains: (context) => context.sessionKind === "worker"
      ? ["artifacts", "project-code"]
      : [],
    toolMaterializationPort: {
      async ensureDomainsApplied(logicalSessionId, domains, boundary) {
        calls.push(["ensure", logicalSessionId, domains, boundary]);
        applied = true;
        return { appliedDomains: domains };
      }
    },
    resolveMessageContext: async () => {
      assert.equal(applied, false);
      return { prompt: "tool availability is checked when needed" };
    }
  });

  await service.sendMessage("logical:worker", "locate symbol");

  assert.deepEqual(calls, [["send", "tool availability is checked when needed"]]);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls[1], ["ensure", "logical:worker", ["artifacts", "project-code"], {
    turnExecutionId: null, purpose: "conversation-tool-advisory", activeTurn: true, allowPendingProviderObservation: true
  }]);
});

test("binding readiness and execution preparation both prove baseline Tool Host materialization", async () => {
  const calls = [];
  let prepared = false;
  const pendingMaterialization = { status: "applying", record: { desiredVersion: "v1" } };
  const provider = new CallbackAgentProvider({
    id: "baseline-tool-provider",
    displayName: "Baseline Tool Provider",
    transport: "fake",
    capabilities: [
      AGENT_PROVIDER_CAPABILITIES.SESSION_RESUME,
      AGENT_PROVIDER_CAPABILITIES.SESSION_EXECUTION_PREPARE,
      AGENT_PROVIDER_CAPABILITIES.TOOL_HOST_ATTACH
    ]
  }, {
    attachTools: async () => ({}),
    resumeSession: async () => {
      calls.push("resume");
      return { id: "session:baseline" };
    },
    prepareExecution: async () => {
      calls.push("prepareExecution");
      return { prepared: true };
    }
  });
  const service = new SessionApplicationService({
    registry: new AgentProviderRegistry([provider]),
    resolveSessionReference: async () => ({
      sessionId: "session:baseline",
      logicalSessionId: "logical:baseline",
      bindingId: "binding:baseline",
      providerId: "baseline-tool-provider",
      providerSessionId: "native:baseline",
      routingVersion: 2,
      metadata: { session: { agentId: "agent:one", sessionKind: "assistantChat" } }
    }),
    resolveRequiredToolDomains: () => [],
    toolMaterializationPort: {
      async ensureCurrentApplied() {
        calls.push("gate");
        if (!prepared) {
          throw Object.assign(new Error("Awaiting generated MCP observation"), {
            code: "TOOL_MATERIALIZATION_OUTCOME_UNKNOWN",
            recoveryAction: "observe_generated_mcp",
            preparedMaterialization: pendingMaterialization
          });
        }
        return { status: "Applied", appliedDomains: [] };
      }
    },
    toolHostService: {
      async prepareSession(_providerId, _context, options) {
        if (prepared) return { providerAttachment: {} };
        assert.strictEqual(options?.preparedMaterialization, pendingMaterialization);
        calls.push("prepare");
        return { providerAttachment: {}, materialization: pendingMaterialization };
      },
      async confirmPreparedSession() {
        calls.push("confirm");
        prepared = true;
      }
    }
  });

  await service.ensureActiveBindingToolsReady("logical:baseline");

  assert.deepEqual(calls, ["gate", "prepare", "resume", "confirm", "gate"]);

  calls.length = 0;
  prepared = false;
  assert.deepEqual(await service.prepareExecution("logical:baseline"), { prepared: true });
  assert.deepEqual(calls, ["gate", "gate", "prepare", "resume", "confirm", "gate", "prepareExecution"]);
});

test("permanent materialization errors do not trigger a second Provider application", async () => {
  let prepares = 0;
  const provider = new CallbackAgentProvider({
    id: "permanent-error-provider",
    displayName: "Permanent Error Provider",
    transport: "fake",
    capabilities: [
      AGENT_PROVIDER_CAPABILITIES.SESSION_RESUME,
      AGENT_PROVIDER_CAPABILITIES.TOOL_HOST_ATTACH
    ]
  }, {
    attachTools: async () => ({}),
    resumeSession: async () => assert.fail("Permanent failures must not resume the Provider")
  });
  const failure = Object.assign(new Error("Receipt is invalid"), {
    code: "SESSION_TOOL_CATALOG_REFRESH_FAILED"
  });
  const service = new SessionApplicationService({
    registry: new AgentProviderRegistry([provider]),
    resolveSessionReference: async () => ({
      sessionId: "session:permanent",
      logicalSessionId: "logical:permanent",
      bindingId: "binding:permanent",
      providerId: "permanent-error-provider",
      providerSessionId: "native:permanent",
      metadata: { session: { agentId: "agent:one", sessionKind: "worker" } }
    }),
    resolveRequiredToolDomains: () => ["artifacts"],
    toolMaterializationPort: {
      async ensureDomainsApplied() { throw failure; }
    },
    toolHostService: {
      async prepareSession() { prepares += 1; return { providerAttachment: {} }; }
    }
  });

  await assert.rejects(
    service.ensureActiveBindingToolsReady("logical:permanent"),
    (error) => error === failure
  );
  assert.equal(prepares, 0);
});

test("frozen tool readiness errors produce a notice after the message is accepted", async () => {
  const warnings = [];
  let sends = 0;
  const frozen = Object.freeze(Object.assign(new Error("Gate unavailable"), {
    code: "TOOL_GATE_UNAVAILABLE"
  }));
  const provider = new CallbackAgentProvider({
    id: "frozen-error-provider",
    displayName: "Frozen Error Provider",
    transport: "fake",
    capabilities: [AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND]
  }, {
    send: async () => { sends += 1; return { turnId: "turn:frozen", delivery: "accepted" }; }
  });
  const service = new SessionApplicationService({
    observeLifecycle: event => warnings.push(event),
    registry: new AgentProviderRegistry([provider]),
    resolveSessionReference: async () => ({
      sessionId: "session:frozen",
      logicalSessionId: "logical:frozen",
      bindingId: "binding:frozen",
      providerId: "frozen-error-provider",
      providerSessionId: "native:frozen",
      metadata: { session: { agentId: "agent:one", sessionKind: "worker" } }
    }),
    resolveRequiredToolDomains: () => ["artifacts"],
    toolMaterializationPort: {
      async ensureDomainsApplied() { throw frozen; }
    }
  });

  const result = await service.sendMessage("logical:frozen", "continue the conversation");
  assert.equal(result.delivery, "accepted");
  assert.equal(sends, 1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].type, "SessionToolPreparationWarning");
  assert.equal(warnings[0].errorCode, "TOOL_GATE_UNAVAILABLE");
});

test("1,000 ordinary sends skip fixed catalog gates without changing delivery count", async t => {
  for (const fixed of [false, true]) {
    let sends = 0, gates = 0;
    const provider = new CallbackAgentProvider({
      id: "gateway-test", displayName: "Gateway Test", transport: "fake",
      ...(fixed ? { metadata: { toolSchemaCapabilities: { restrictedGateway: true } } } : {}),
      capabilities: [AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND]
    }, { send: async () => ({ turnId: "turn:" + (++sends), delivery: "accepted" }) });
    const service = new SessionApplicationService({ registry: new AgentProviderRegistry([provider]),
      resolveSessionReference: async id => ({
        sessionId: id, logicalSessionId: id, bindingId: "binding:" + id,
        providerId: "gateway-test", providerSessionId: "native:" + id, routingVersion: 1,
        metadata: { session: { agentId: "agent", sessionKind: "worker" } }
      }),
      resolveRequiredToolDomains: () => ["artifacts"],
      toolMaterializationPort: { ensureDomainsApplied: async () => { gates++; } }
    });
    const times = [[], []];
    for (let i = 0; i < 1000; i++) {
      const start = performance.now();
      const receipt = await service.sendMessage("logical:" + (i % 100), "continue");
      times[Number(i >= 100)].push(performance.now() - start);
      assert.equal(receipt.delivery, "accepted");
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(sends, 1000);
    assert.equal(gates, fixed ? 0 : 1000);
    const stats = times.map(values => {
      values.sort((a, b) => a - b);
      return { n: values.length, p50ms: values[Math.ceil(values.length * 0.5)-1],
        p95ms: values[Math.ceil(values.length * 0.95)-1] };
    });
    t.diagnostic(JSON.stringify({ fixed, sends, gates, first: stats[0], reused: stats[1] }));
  }
});

test("an unconfirmed tool receipt does not block ordinary message admission", async () => {
  const warnings = [];
  let sends = 0;
  const provider = new CallbackAgentProvider({
    id: "strict-readiness-provider",
    displayName: "Strict Readiness Provider",
    transport: "fake",
    capabilities: [AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND]
  }, {
    send: async () => { sends += 1; return { turnId: "turn:strict", delivery: "accepted" }; }
  });
  const service = new SessionApplicationService({
    observeLifecycle: event => warnings.push(event),
    registry: new AgentProviderRegistry([provider]),
    resolveSessionReference: async () => ({
      sessionId: "session:strict",
      logicalSessionId: "logical:strict",
      bindingId: "binding:strict",
      providerId: "strict-readiness-provider",
      providerSessionId: "native:strict",
      routingVersion: 4,
      metadata: { session: { agentId: "agent:one", sessionKind: "worker" } }
    }),
    resolveRequiredToolDomains: () => ["artifacts"],
    toolMaterializationPort: {
      async ensureDomainsApplied(_logicalSessionId, _domains, boundary) {
        assert.equal(boundary.allowPendingProviderObservation, true);
        throw Object.assign(new Error("Provider observation is still pending"), {
          code: "PROVIDER_TOOL_APPLICATION_UNCONFIRMED"
        });
      }
    }
  });

  assert.equal((await service.sendMessage("logical:strict", "continue")).delivery, "accepted");
  assert.equal(sends, 1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(warnings[0].errorCode, "PROVIDER_TOOL_APPLICATION_UNCONFIRMED");
});

for (const providerId of ["codex-app-server", "claude-sdk", "openclacky"]) test(`a stalled tool check never delays admitted conversation on ${providerId}`, { timeout: 3000 }, async () => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const calls = [];
  let binding = "binding:one";
  const service = new SessionApplicationService({
    registry: new AgentProviderRegistry([new CallbackAgentProvider({ id: providerId, displayName: providerId,
      transport: "fake", capabilities: [AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND] }, {
      send: async () => { calls.push("send"); return { turnId: "turn:one", delivery: "accepted" }; }
    })]),
    resolveSessionReference: () => ({ sessionId: "session:one", logicalSessionId: "logical:one", bindingId: binding,
      providerId, providerSessionId: "native:one", routingVersion: 1,
      metadata: { session: { agentId: "agent:one", sessionKind: "assistantChat" } } }),
    toolMaterializationPort: { ensureCurrentApplied: async (_id, boundary) => {
      assert.equal(boundary.activeTurn, true);
      calls.push("check"); await pending;
      throw Object.assign(new Error("Unconfirmed receipt"), { code: "PROVIDER_TOOL_RECEIPT_INVALID" });
    } },
    toolHostService: { prepareSession: () => assert.fail("Advisory check must never resume or rebind the Provider") },
    observeLifecycle: event => calls.push(event.type)
  });
  try {
    assert.equal((await service.sendMessage("logical:one", "hello")).delivery, "accepted");
    assert.deepEqual(calls, ["send"]);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, ["send", "check"]);
    // The result belongs to the old binding and must not notify its replacement.
    binding = "binding:replacement";
  } finally { release(); }
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ["send", "check"]);
});

test("a delegated message uses ordinary dispatch without a tool receipt", async () => {
  const service = new SessionApplicationService({
    registry: new AgentProviderRegistry([new CallbackAgentProvider({ id: "test", displayName: "Test", transport: "fake",
      capabilities: [AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND] }, { send: () => ({ delivery: "accepted", turnId: "turn:one" }) })]),
    resolveSessionReference: () => ({ sessionId: "one", providerId: "test", providerSessionId: "native" }),
    resolveExecutionPolicy: () => "delegated-session"
  });
  service.ensureActiveBindingToolsReady = async () => { throw Object.assign(new Error("Missing tool domain"), { code: "TOOL_DOMAIN_NOT_FOUND" }); };
  assert.equal((await service.sendMessage("one", "hello")).turnId, "turn:one");
});

test("an authorization rejection is never downgraded to a tool notice", async () => {
  let sends = 0;
  const service = new SessionApplicationService({
    registry: new AgentProviderRegistry([new CallbackAgentProvider({ id: "auth", displayName: "Auth", transport: "fake",
      capabilities: [AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND] }, { send: async () => { sends++; } })]),
    resolveSessionReference: () => ({ sessionId: "one", providerId: "auth", providerSessionId: "native" }),
    assertMessageDispatchAllowed: () => { throw Object.assign(new Error("Denied"), { code: "SESSION_ACCESS_DENIED" }); },
    toolMaterializationPort: { ensureCurrentApplied: () => assert.fail("Denied messages must not prepare tools") }
  });
  await assert.rejects(service.sendMessage("one", "hello"), { code: "SESSION_ACCESS_DENIED", dispatchState: "not_sent" });
  assert.equal(sends, 0);
});

test("message dispatch rechecks the binding after resolving asynchronous context", async () => {
  let routeChanged = false;
  let sends = 0;
  const provider = new CallbackAgentProvider({
    id: "dispatch-fence-provider",
    displayName: "Dispatch Fence Provider",
    transport: "fake",
    capabilities: [AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND]
  }, {
    send: async () => { sends += 1; return { accepted: true }; }
  });
  const service = new SessionApplicationService({
    registry: new AgentProviderRegistry([provider]),
    resolveSessionReference: async () => ({
      sessionId: "session:dispatch-fence",
      logicalSessionId: "logical:dispatch-fence",
      bindingId: routeChanged ? "binding:new" : "binding:old",
      providerId: "dispatch-fence-provider",
      providerSessionId: routeChanged ? "native:new" : "native:old",
      routingVersion: routeChanged ? 2 : 1,
      metadata: { session: { agentId: "agent:one", sessionKind: "assistantChat" } }
    }),
    resolveMessageContext: async () => {
      routeChanged = true;
      return { prompt: "resolved after route change" };
    }
  });

  await assert.rejects(
    service.sendMessage("logical:dispatch-fence", "must stay unsent"),
    (error) => error.code === "SESSION_BINDING_CHANGED"
      && error.dispatchState === "not_sent"
  );
  assert.equal(sends, 0);
});

test("concurrent binding readiness callers share one Provider finalization", async () => {
  let prepareCalls = 0;
  let resumeCalls = 0;
  let gateCalls = 0;
  let preparationFinished = false;
  let releasePreparation;
  const preparationGate = new Promise((resolve) => { releasePreparation = resolve; });
  const provider = new CallbackAgentProvider({
    id: "single-flight-provider",
    displayName: "Single Flight Provider",
    transport: "fake",
    capabilities: [
      AGENT_PROVIDER_CAPABILITIES.SESSION_RESUME,
      AGENT_PROVIDER_CAPABILITIES.TOOL_HOST_ATTACH
    ]
  }, {
    attachTools: async () => ({}),
    resumeSession: async () => {
      resumeCalls += 1;
      return { id: "session:single-flight" };
    }
  });
  const service = new SessionApplicationService({
    registry: new AgentProviderRegistry([provider]),
    resolveSessionReference: async () => ({
      sessionId: "session:single-flight",
      logicalSessionId: "logical:single-flight",
      bindingId: "binding:single-flight",
      providerId: "single-flight-provider",
      providerSessionId: "native:single-flight",
      routingVersion: 7,
      metadata: { session: { agentId: "agent:one", sessionKind: "worker" } }
    }),
    resolveRequiredToolDomains: () => ["artifacts"],
    toolHostService: {
      async prepareSession() {
        prepareCalls += 1;
        await preparationGate;
        preparationFinished = true;
        return { providerAttachment: {} };
      }
    },
    toolMaterializationPort: {
      async ensureDomainsApplied() {
        gateCalls += 1;
        if (!preparationFinished) {
          throw Object.assign(new Error("Provider observation is pending"), {
            code: "TOOL_MATERIALIZATION_OUTCOME_UNKNOWN",
            recoveryAction: "observe_generated_mcp"
          });
        }
        return { appliedDomains: ["artifacts"] };
      }
    }
  });

  const first = service.ensureActiveBindingToolsReady("logical:single-flight", { purpose: "provider-switch-finalization" });
  await new Promise((resolve) => setImmediate(resolve));
  const second = service.ensureActiveBindingToolsReady("logical:single-flight", { purpose: "conversation-turn-boundary" });
  releasePreparation();
  const [firstResult, secondResult] = await Promise.all([first, second]);

  assert.strictEqual(firstResult, secondResult);
  assert.equal(prepareCalls, 1);
  assert.equal(resumeCalls, 1);
  assert.equal(gateCalls, 3); // Initial gate, owner confirmation, joiner's strict gate.
});

test("new Session fails closed when authenticated Tool Host finalization fails", async () => {
  let preparations = 0;
  const provider = new CallbackAgentProvider({
    id: "failing-tool-host-provider",
    displayName: "Failing Tool Host Provider",
    transport: "fake",
    capabilities: [
      AGENT_PROVIDER_CAPABILITIES.SESSION_CREATE,
      AGENT_PROVIDER_CAPABILITIES.SESSION_RESUME,
      AGENT_PROVIDER_CAPABILITIES.TOOL_HOST_ATTACH
    ]
  }, {
    createSession: async () => ({ id: "session:degraded" }),
    resumeSession: async () => ({ id: "must-not-resume" }),
    attachTools: async () => ({})
  });
  const service = new SessionApplicationService({
    registry: new AgentProviderRegistry([provider]),
    toolHostService: {
      async prepareSession(_providerId, context) {
        preparations += 1;
        if (context.sessionId) throw Object.assign(new Error("MCP unavailable"), { code: "MCP_LOADING_FAILED" });
        return { actorId: context.actorId, providerAttachment: {} };
      }
    },
    resolveSessionReference: async (sessionId) => sessionId === "session:degraded" ? {
      sessionId,
      logicalSessionId: "logical:degraded",
      bindingId: "binding:degraded",
      providerId: "failing-tool-host-provider",
      providerSessionId: "native:degraded"
    } : null,
    bindCreatedSession: async ({ session }) => ({
      sessionId: session.id,
      logicalSessionId: "logical:degraded",
      bindingId: "binding:degraded",
      providerId: "failing-tool-host-provider",
      providerSessionId: "native:degraded"
    })
  });

  await assert.rejects(
    service.createSession("failing-tool-host-provider", {}, { actorId: "agent:one", sessionKind: "worker" }),
    (error) => error.code === "SESSION_TOOL_MATERIALIZATION_FAILED"
      && error.stage === "tool_host_finalization"
      && error.cause?.code === "MCP_LOADING_FAILED"
  );
  assert.equal(preparations, 2);
});

test("authoritative startup can defer Tool Host finalization until its ready commit", async () => {
  const calls = [];
  const provider = new CallbackAgentProvider({
    id: "deferred-tool-host-provider",
    displayName: "Deferred Tool Host Provider",
    transport: "fake",
    capabilities: [
      AGENT_PROVIDER_CAPABILITIES.SESSION_CREATE,
      AGENT_PROVIDER_CAPABILITIES.SESSION_RESUME,
      AGENT_PROVIDER_CAPABILITIES.TOOL_HOST_ATTACH
    ]
  }, {
    createSession: async () => { calls.push("create"); return { id: "session:deferred" }; },
    resumeSession: async () => { calls.push("resume"); return { id: "session:deferred" }; },
    attachTools: async () => ({})
  });
  const service = new SessionApplicationService({
    registry: new AgentProviderRegistry([provider]),
    toolHostService: {
      async prepareSession(_providerId, context) {
        calls.push(context.purpose);
        return { actorId: context.actorId, providerAttachment: {} };
      }
    },
    resolveSessionReference: async () => null,
    bindCreatedSession: async ({ session }) => {
      calls.push("bind");
      return {
        sessionId: session.id,
        logicalSessionId: "logical:deferred",
        providerId: "deferred-tool-host-provider",
        providerSessionId: "native:deferred"
      };
    }
  });

  const created = await service.createSession(
    "deferred-tool-host-provider",
    { sessionKind: "worker" },
    { actorId: "agent:one", sessionKind: "worker", deferToolHostFinalization: true }
  );

  assert.equal(created.logicalSessionId, "logical:deferred");
  assert.deepEqual(calls, ["session-bootstrap", "create", "bind"]);
});

for (const confirmationFails of [false, true]) test(`MCP startup resumes before awaiting observation and gates readiness (failure=${confirmationFails})`, async () => {
  const calls = [];
  let observed = false;
  const provider = new CallbackAgentProvider({
    id: "mcp-provider", displayName: "MCP Provider", transport: "fake",
    capabilities: [AGENT_PROVIDER_CAPABILITIES.SESSION_RESUME, AGENT_PROVIDER_CAPABILITIES.TOOL_HOST_ATTACH]
  }, {
    attachTools: async () => ({}),
    resumeSession: async () => {
      calls.push("resume");
      return { id: "session:mcp" };
    }
  });
  const service = new SessionApplicationService({
    registry: new AgentProviderRegistry([provider]),
    resolveSessionReference: async () => ({
      sessionId: "session:mcp", logicalSessionId: "logical:mcp", bindingId: "binding:mcp",
      providerId: "mcp-provider", providerSessionId: "native:mcp",
      metadata: { session: { agentId: "agent:one", sessionKind: "worker" } }
    }),
    resolveRequiredToolDomains: () => ["artifacts"],
    toolMaterializationPort: {
      async ensureDomainsApplied(_id, domains) {
        assert.equal(observed, true, "No applied receipt exists before Provider observation");
        assert.deepEqual(domains, ["artifacts"]);
        calls.push("gate");
      }
    },
    toolHostService: {
      async prepareSession(_id, context) {
        assert.deepEqual(context.desiredToolDomains, ["artifacts"]);
        calls.push("prepare");
        return { providerAttachment: {}, materialization: { status: "applying" } };
      },
      async confirmPreparedSession() {
        assert.deepEqual(calls, ["prepare", "resume"]);
        calls.push("confirm");
        if (confirmationFails) throw Object.assign(new Error("No MCP observation"), { code: "PROVIDER_TOOL_APPLICATION_UNCONFIRMED" });
        observed = true;
      }
    }
  });
  const operation = service.resumeSession("session:mcp", { purpose: "session-create-finalization" });
  if (confirmationFails) {
    await assert.rejects(operation, { code: "PROVIDER_TOOL_APPLICATION_UNCONFIRMED" });
    assert.deepEqual(calls, ["prepare", "resume", "confirm"]);
  } else {
    assert.equal((await operation).id, "session:mcp");
    assert.deepEqual(calls, ["prepare", "resume", "confirm", "gate"]);
  }
});

test("deferred startup finalization preserves its Provider lifecycle purpose", async () => {
  let resumeContext = null;
  const capabilities = [
    AGENT_PROVIDER_CAPABILITIES.SESSION_RESUME,
    AGENT_PROVIDER_CAPABILITIES.TOOL_HOST_ATTACH
  ];
  const provider = new CallbackAgentProvider({
    id: "startup-finalization-provider",
    displayName: "Startup Finalization Provider",
    transport: "fake",
    capabilities
  }, {
    resumeSession: async (_reference, context) => {
      resumeContext = context;
      return { id: "session:ready" };
    },
    attachTools: async () => ({})
  });
  const reference = {
    sessionId: "session:ready",
    logicalSessionId: "logical:ready",
    providerId: "startup-finalization-provider",
    providerSessionId: "native:ready",
    metadata: { session: { id: "session:ready", agentId: "agent:one", sessionKind: "worker" } }
  };
  const service = new SessionApplicationService({
    registry: new AgentProviderRegistry([provider]),
    resolveSessionReference: async () => reference,
    toolHostService: {
      async prepareSession() { return { actorId: "agent:one", providerAttachment: {} }; }
    }
  });

  await service.resumeSession("session:ready", { purpose: "session-create-finalization" });

  assert.equal(resumeContext.purpose, "session-create-finalization");
});

test("unusable replacement cleanup removes the local Session even when the Provider thread is already missing", async () => {
  const calls = [];
  const provider = new CallbackAgentProvider({
    id: "missing-session-provider",
    displayName: "Missing Session Provider",
    transport: "fake",
    capabilities: [AGENT_PROVIDER_CAPABILITIES.SESSION_DELETE]
  }, {
    deleteSession: async () => {
      const error = new Error("Provider Session no longer exists");
      error.code = "PROVIDER_SESSION_UNAVAILABLE";
      throw error;
    }
  });
  const service = new SessionApplicationService({
    registry: new AgentProviderRegistry([provider]),
    resolveSessionReference: async () => ({
      sessionId: "legacy-missing",
      logicalSessionId: "logical-missing",
      providerId: "missing-session-provider",
      providerSessionId: "native-missing"
    }),
    removeSessionBinding: async ({ reference, providerError }) => {
      calls.push(["removeSessionBinding", reference.sessionId, providerError.code]);
    }
  });

  const deleted = await service.deleteUnusableSession("logical-missing", {
    source: "task-self-repair",
    replacementSessionId: "legacy-replacement"
  });

  assert.deepEqual(deleted, {
    ok: true,
    deleted: true,
    sessionId: "legacy-missing",
    logicalSessionId: "logical-missing",
    providerId: "missing-session-provider",
    providerDeleted: false,
    providerErrorCode: "PROVIDER_SESSION_UNAVAILABLE"
  });
  assert.deepEqual(calls, [[
    "removeSessionBinding",
    "legacy-missing",
    "PROVIDER_SESSION_UNAVAILABLE"
  ]]);
});

test("Task deletion propagates an unconfirmed Provider deletion", async () => {
  const calls = [];
  const provider = new CallbackAgentProvider({
    id: "provider-neutral-timeout",
    displayName: "Provider Neutral Timeout",
    transport: "fake",
    capabilities: [AGENT_PROVIDER_CAPABILITIES.SESSION_DELETE]
  }, {
    deleteSession: async () => {
      const error = new Error("Provider delete timed out");
      error.code = "PROVIDER_REQUEST_TIMEOUT";
      throw error;
    }
  });
  const service = new SessionApplicationService({
    registry: new AgentProviderRegistry([provider]),
    resolveSessionReference: async () => ({
      sessionId: "session:task-owned",
      logicalSessionId: "logical:task-owned",
      providerId: "provider-neutral-timeout",
      providerSessionId: "native:task-owned"
    }),
    removeSessionBinding: async ({ reference, providerError, context }) => {
      calls.push([
        "removeSessionBinding",
        reference.sessionId,
        providerError.code,
        context.source,
        context.workerSessionId
      ]);
    }
  });

  await assert.rejects(service.deleteSessionForWorkerSessionDeletion("logical:task-owned", {
    source: "task-deletion", workerSessionId: "session:owned"
  }), {code:"PROVIDER_REQUEST_TIMEOUT"});
  assert.deepEqual(calls,[]);

});

test("Provider deletion and product binding removal remain separate lifecycle steps", async () => {
  const calls = [];
  const provider = new CallbackAgentProvider({
    id: "delete-boundary",
    displayName: "Delete Boundary",
    transport: "fake",
    capabilities: [AGENT_PROVIDER_CAPABILITIES.SESSION_DELETE]
  }, {
    deleteSession: async () => { calls.push("provider-delete"); return true; }
  });
  const service = new SessionApplicationService({
    registry: new AgentProviderRegistry([provider]),
    resolveSessionReference: async () => ({
      sessionId: "session:delete-boundary", logicalSessionId: "logical:delete-boundary",
      bindingId: "binding:delete-boundary", providerId: "delete-boundary",
      providerSessionId: "native:delete-boundary", routingVersion: 1
    }),
    removeSessionBinding: async () => { calls.push("product-binding-delete"); }
  });

  await service.deleteSession("logical:delete-boundary");
  assert.deepEqual(calls, ["provider-delete", "product-binding-delete"]);
});

test("explicit Provider refusal preserves ordinary Sessions while Task deletion reports incomplete Provider cleanup", async () => {
  const removed = [];
  let outcome = false;
  const provider = new CallbackAgentProvider({ id: "delete-refusal", displayName: "Delete refusal", transport: "fake",
    capabilities: [AGENT_PROVIDER_CAPABILITIES.SESSION_DELETE] }, {
    deleteSession: async () => { if (outcome instanceof Error) throw outcome; return outcome; }
  });
  const service = new SessionApplicationService({ registry: new AgentProviderRegistry([provider]),
    resolveSessionReference: async () => ({ sessionId: "legacy:refusal", logicalSessionId: "logical:refusal",
      providerId: "delete-refusal", providerSessionId: "native:refusal" }),
    removeSessionBinding: async input => removed.push(input)
  });
  await assert.rejects(service.deleteSession("logical:refusal"), { code: "PROVIDER_SESSION_DELETE_REJECTED" });
  assert.equal(removed.length, 0);
  outcome = Object.assign(new Error("Timed out"), { code: "PROVIDER_REQUEST_TIMEOUT" });
  await assert.rejects(service.deleteSession("logical:refusal"), error => error === outcome);
  assert.equal(removed.length, 0);
  outcome = false;
  await assert.rejects(service.deleteSessionForWorkerSessionDeletion("logical:refusal"), {code:"PROVIDER_SESSION_DELETE_REJECTED"});
  assert.equal(removed.length,0);
});

test("Session recovery rebuilds and passes the Provider-neutral Tool Host attachment", async () => {
  const calls = [];
  const provider = new CallbackAgentProvider({
    id: "recoverable",
    displayName: "Recoverable",
    transport: "fake",
    capabilities: [
      AGENT_PROVIDER_CAPABILITIES.SESSION_RESUME,
      AGENT_PROVIDER_CAPABILITIES.TOOL_HOST_ATTACH,
      AGENT_PROVIDER_CAPABILITIES.SKILL_MCP_DEPENDENCIES
    ]
  }, {
    listSessions: () => [],
    readSession: () => null,
    attachTools: (attachment) => attachment,
    resumeSession: (reference, context) => {
      calls.push({ reference, context });
      return { id: reference.sessionId, title: "Recovered" };
    }
  });
  const toolHostCalls = [];
  const service = new SessionApplicationService({
    registry: new AgentProviderRegistry([provider]),
    toolHostService: {
      async prepareSession(providerId, context) {
        toolHostCalls.push({ providerId, context });
        return {
          actorId: context.actorId,
          providerAttachment: {
            dynamicToolAgentId: context.actorId,
            config: { mcp_servers: { investrace: { command: "node" } } }
          }
        };
      }
    },
    resolveSessionReference: async () => ({
      sessionId: "session:recover",
      providerId: "recoverable",
      providerSessionId: "native:recover",
      metadata: {
        session: {
          agentId: "agent:investor",
          sessionKind: "assistantChat"
        }
      }
    })
  });

  const resumed = await service.resumeSession("session:recover", { source: "desktop" });
  assert.equal(resumed.title, "Recovered");
  assert.equal(toolHostCalls.length, 1);
  assert.equal(toolHostCalls[0].context.purpose, "session-resume");
  assert.equal(toolHostCalls[0].context.actorId, "agent:investor");
  assert.equal(calls[0].context.toolHost.providerAttachment.config.mcp_servers.investrace.command, "node");
});

test("an unavailable Provider binding is preserved and an unsent message is not retried implicitly", async () => {
  const sends = [];
  let currentReference = {
    sessionId: "session:recover-send",
    logicalSessionId: "logical:recover-send",
    bindingId: "binding:failed",
    providerId: "recoverable-send",
    providerSessionId: "native:failed",
    routingVersion: 1
  };
  const provider = new CallbackAgentProvider({
    id: "recoverable-send",
    displayName: "Recoverable Send",
    transport: "fake",
    capabilities: [AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND]
  }, {
    send: async (reference, message) => {
      sends.push({ reference, message });
      if (reference.bindingId === "binding:failed") {
        const error = new Error("physical Provider Session failed during initialization");
        error.code = "PROVIDER_SESSION_UNAVAILABLE";
        error.dispatchState = "not_sent";
        error.recoveryAction = "replace_provider_binding";
        throw error;
      }
      return { turn: { id: "turn:recovered" }, turnId: "turn:recovered", delivery: "accepted" };
    }
  });
  const recoveries = [];
  const service = new SessionApplicationService({
    registry: new AgentProviderRegistry([provider]),
    resolveSessionReference: async () => currentReference,
    recoverUnavailableSession: async (input) => {
      recoveries.push(input);
      currentReference = {
        ...currentReference,
        bindingId: "binding:recovered",
        providerSessionId: "native:recovered",
        routingVersion: 2
      };
      return { reference: currentReference };
    }
  });

  await assert.rejects(
    service.sendMessage("logical:recover-send", "send once", {
      idempotencyKey: "delivery:recover-send"
    }),
    { code: "PROVIDER_SESSION_UNAVAILABLE" }
  );

  assert.equal(recoveries.length, 0);
  assert.deepEqual(sends.map((entry) => entry.reference.bindingId), ["binding:failed"]);
  assert.deepEqual(sends.map((entry) => entry.message), ["send once"]);
});

test("restart replaces an unconfirmed Tool schema binding exactly once without creating a Turn", async () => {
  const restartCalls = [];
  const recoveries = [];
  let currentReference = {
    sessionId: "session:restart-recovery",
    logicalSessionId: "logical:restart-recovery",
    bindingId: "binding:old",
    providerId: "restart-recovery",
    providerSessionId: "native:old",
    routingVersion: 4
  };
  const provider = new CallbackAgentProvider({
    id: "restart-recovery",
    displayName: "Restart Recovery",
    transport: "fake",
    capabilities: [AGENT_PROVIDER_CAPABILITIES.SESSION_RESTART]
  }, {
    restartSession: async (reference) => {
      restartCalls.push(reference);
      const error = new Error("Provider did not confirm the current Tool schema.");
      error.code = "SESSION_TOOL_CATALOG_REFRESH_FAILED";
      error.dispatchState = "not_sent";
      error.recoveryAction = "replace_provider_binding";
      error.replacementReason = "PROVIDER_TOOL_APPLICATION_UNCONFIRMED";
      throw error;
    }
  });
  const service = new SessionApplicationService({
    registry: new AgentProviderRegistry([provider]),
    resolveSessionReference: async () => currentReference,
    recoverUnavailableSession: async (input) => {
      recoveries.push(input);
      currentReference = {
        ...currentReference,
        bindingId: "binding:new",
        providerSessionId: "native:new",
        routingVersion: 5
      };
      return { reference: currentReference };
    }
  });

  const result = await service.restartSession("logical:restart-recovery", {
    idempotencyKey: "session-restart:test"
  });

  assert.equal(restartCalls.length, 1);
  assert.equal(recoveries.length, 1);
  assert.equal(recoveries[0].context.recoveryKind, "restart");
  assert.equal(recoveries[0].error.replacementReason, "PROVIDER_TOOL_APPLICATION_UNCONFIRMED");
  assert.deepEqual(result, {
    status: "completed",
    recovered: true,
    recoveryAction: "provider_binding_replaced",
    sessionId: "session:restart-recovery",
    logicalSessionId: "logical:restart-recovery",
    providerBindingId: "binding:new",
    routingVersion: 5
  });
});

test("restart never replaces a binding after an outcome-unknown failure", async () => {
  let recoveries = 0;
  const provider = new CallbackAgentProvider({
    id: "restart-unknown",
    displayName: "Restart Unknown",
    transport: "fake",
    capabilities: [AGENT_PROVIDER_CAPABILITIES.SESSION_RESTART]
  }, {
    restartSession: async () => {
      const error = new Error("Provider may have restarted the Session.");
      error.code = "RESTART_OUTCOME_UNKNOWN";
      error.dispatchState = "delivery_unknown";
      error.recoveryAction = "replace_provider_binding";
      throw error;
    }
  });
  const service = new SessionApplicationService({
    registry: new AgentProviderRegistry([provider]),
    resolveSessionReference: async () => ({
      sessionId: "session:restart-unknown",
      logicalSessionId: "logical:restart-unknown",
      bindingId: "binding:unknown",
      providerId: "restart-unknown",
      providerSessionId: "native:unknown",
      routingVersion: 1
    }),
    recoverUnavailableSession: async () => { recoveries += 1; }
  });

  await assert.rejects(
    service.restartSession("logical:restart-unknown", { idempotencyKey: "session-restart:unknown" }),
    { code: "RESTART_OUTCOME_UNKNOWN" }
  );
  assert.equal(recoveries, 0);
});

test("delivery_unknown is never recovered or retried automatically", async () => {
  let recoveries = 0;
  let sends = 0;
  const provider = new CallbackAgentProvider({
    id: "unknown-delivery",
    displayName: "Unknown Delivery",
    transport: "fake",
    capabilities: [AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND]
  }, {
    send: async () => {
      sends += 1;
      const error = new Error("connection ended after request bytes may have been accepted");
      error.code = "DELIVERY_UNKNOWN";
      error.dispatchState = "delivery_unknown";
      error.recoveryAction = "replace_provider_binding";
      throw error;
    }
  });
  const service = new SessionApplicationService({
    registry: new AgentProviderRegistry([provider]),
    resolveSessionReference: async () => ({
      sessionId: "session:unknown", logicalSessionId: "logical:unknown",
      bindingId: "binding:unknown", providerId: "unknown-delivery",
      providerSessionId: "native:unknown", routingVersion: 1
    }),
    recoverUnavailableSession: async () => { recoveries += 1; }
  });

  await assert.rejects(
    service.sendMessage("logical:unknown", "do not duplicate", { idempotencyKey: "delivery:unknown" }),
    { code: "DELIVERY_UNKNOWN" }
  );
  assert.equal(sends, 1);
  assert.equal(recoveries, 0);
});

test("Session application service rejects retired per-session avatar input", async () => {
  const { service } = fixture();
  await assert.rejects(
    service.createSession("fake.provider", { cwd: "/tmp/project", avatarPath: "/tmp/avatar.png" }),
    (error) => error?.code === "SESSION_AVATAR_UNSUPPORTED"
  );
});

test("route-transition creation returns a Provider thread without binding a second logical Session", async () => {
  const { calls, service } = fixture();
  const session = await service.createSessionForRouteTransition(
    "fake.provider",
    { cwd: "/tmp/project", title: "Existing logical title" },
    { actorId: "agent-a", sessionKind: "assistantChat" }
  );

  assert.equal(session.id, "legacy-created");
  assert.deepEqual(calls.map((call) => call[0]), ["createSession"]);
});

test("Session application service lets each Provider prepare create input", async () => {
  const calls = [];
  const provider = new CallbackAgentProvider({
    id: "third-party",
    displayName: "Third Party",
    transport: "http",
    capabilities: [AGENT_PROVIDER_CAPABILITIES.SESSION_CREATE]
  }, {
    prepareSessionInput: async (input, context) => {
      calls.push(["prepareSessionInput", input, context]);
      return { ...input, model: "provider-default", normalized: true };
    },
    createSession: async (input, context) => {
      calls.push(["createSession", input, context]);
      return { id: "third-party-session" };
    }
  });
  const service = new SessionApplicationService({
    registry: new AgentProviderRegistry([provider]),
    resolveSessionReference: async () => null,
    bindCreatedSession: async (input) => {
      calls.push(["bindCreatedSession", input]);
      return { logicalSessionId: "logical-third-party" };
    }
  });

  const session = await service.createSession(
    "third-party",
    { cwd: "/tmp/project" },
    { source: "desktop" }
  );

  assert.equal(session.logicalSessionId, "logical-third-party");
  assert.deepEqual(calls[0], [
    "prepareSessionInput",
    { cwd: "/tmp/project" },
    { source: "desktop" }
  ]);
  assert.deepEqual(calls[1], [
    "createSession",
    { cwd: "/tmp/project", model: "provider-default", normalized: true },
    { source: "desktop" }
  ]);
  assert.deepEqual(calls[2][1].input, {
    cwd: "/tmp/project",
    model: "provider-default",
    normalized: true
  });
});

test("Session creation preserves Agent actor context for Providers without Tool Host support", async () => {
  const calls = [];
  const provider = new CallbackAgentProvider({
    id: "external-provider",
    displayName: "External Provider",
    transport: "http",
    capabilities: [AGENT_PROVIDER_CAPABILITIES.SESSION_CREATE]
  }, {
    createSession: async () => ({ id: "external-session" })
  });
  const service = new SessionApplicationService({
    registry: new AgentProviderRegistry([provider]),
    resolveSessionReference: async () => null,
    bindCreatedSession: async ({ context }) => {
      calls.push(context.actorId);
      return { logicalSessionId: "logical-external" };
    }
  });

  const session = await service.createSession(
    "external-provider",
    { cwd: "/tmp/external" },
    { source: "agent", actorId: "agent:external" }
  );

  assert.equal(session.logicalSessionId, "logical-external");
  assert.deepEqual(calls, ["agent:external"]);
});

test("Session application service exposes Provider model catalogs through capability dispatch", async () => {
  const { calls, service } = fixture();
  const result = await service.listModels("fake.provider", { refresh: true });
  assert.deepEqual(result, { models: [{ id: "fake-model" }] });
  assert.deepEqual(calls, [["listModels", { refresh: true }]]);
});

test("Session application service resolves model catalogs through the Session Provider", async () => {
  const { calls, service } = fixture();
  const result = await service.listModelsForSession("logical-a", { source: "dsh" });
  assert.deepEqual(result, {
    providerId: "fake.provider",
    providerName: "Fake Provider",
    models: [{ id: "fake-model" }],
    defaultModel: null,
    defaultReasoningLevel: null,
    currentModel: null,
    currentServiceTier: null,
    currentReasoningLevel: null
  });
  assert.deepEqual(calls, [["listModels", { source: "dsh" }]]);
});

test("Session application service routes account and context usage through the active Provider", async () => {
  const { calls, service } = fixture();
  assert.deepEqual(await service.readAccountUsage("logical-a"), { provider: "fake", available: true });
  assert.deepEqual(await service.readSessionUsage("logical-a"), { usedTokens: 10, contextWindow: 100 });
  assert.deepEqual(calls.map((call) => call[0]), ["readAccountUsage", "readSessionUsage"]);
  assert.equal(calls[0][1].providerSessionId, "native-a");
  assert.equal(calls[1][1].providerSessionId, "native-a");
});

test("Session application service exposes the same operations for every Provider", async () => {
  const { calls, service } = fixture();
  await service.interrupt("logical-a", { source: "desktop" });
  assert.deepEqual(await service.clearConversation("logical-a", { source: "desktop" }), {
    id: "legacy-a",
    title: "Cleared"
  });
  await service.respondToApproval("logical-a", { approved: true });
  await service.switchModel("logical-a", "fake-model");
  await service.switchReasoning("logical-a", "high");
  await service.updatePermissions("logical-a", { sandbox: "read-only" });
  await service.manageTurnChanges("logical-a", "turn-a", "review", { source: "desktop" });
  assert.deepEqual(calls.map((call) => call[0]), [
    "interrupt",
    "clearConversation",
    "respondToApproval",
    "switchModel",
    "switchReasoning",
    "updatePermissions",
    "manageTurnChanges"
  ]);
  assert.deepEqual(calls.at(-1).slice(1), [
    {
      sessionId: "legacy-a",
      requestedSessionId: "logical-a",
      logicalSessionId: "logical-a",
      bindingId: "binding-a",
      providerId: "fake.provider",
      providerSessionId: "native-a",
      routingVersion: 3,
      metadata: {}
    },
    "turn-a",
    "review",
    { source: "desktop" }
  ]);
});

test("reasoning selection rejects values outside the current model catalog", () => {
  assert.equal(validateReasoningLevelForModel({
    modelId: "fake-model",
    reasoningLevel: "high",
    models: [{ id: "fake-model", reasoningLevels: ["low", "high"] }]
  }), "high");
  assert.throws(() => validateReasoningLevelForModel({
    modelId: "fake-model",
    reasoningLevel: "max",
    models: [{ id: "fake-model", reasoningLevels: ["low", "high"] }]
  }), (error) => error.code === "UNSUPPORTED_REASONING_LEVEL");
});

test("Session application service preserves structured unsupported-capability errors", async () => {
  const { service } = fixture([AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND]);
  await assert.rejects(
    () => service.interrupt("logical-a"),
    (error) => error instanceof AgentProviderCapabilityError
      && error.capability === AGENT_PROVIDER_CAPABILITIES.CONVERSATION_INTERRUPT
  );
});

test("Session application service rejects unresolved logical Sessions", async () => {
  const { service } = fixture();
  await assert.rejects(
    () => service.interrupt("missing"),
    (error) => error instanceof SessionNotFoundError && error.code === "SESSION_NOT_FOUND"
  );
});

test("concurrent creations attach to distinct binding IDs reserved before Provider creation", async () => {
  const reservations = new Set();
  await Promise.all(Array.from({ length: 100 }, async (_, i) => {
    const sessionKind = ["projectChat", "assistantChat", "worker"][i % 3];
    let reserved;
    const service = new SessionApplicationService({
      resolveSessionReference: () => null,
      registry: {
        get: () => ({ descriptor: { metadata: { toolSchemaCapabilities: { restrictedGateway: true } } } }),
        supports: () => true,
        async invoke(_provider, capability, input) {
          assert.equal(capability, AGENT_PROVIDER_CAPABILITIES.SESSION_CREATE);
          assert.equal(input.toolHost.providerAttachment, reserved);
          return { id: "new" };
        },
        decorateSession: (_provider, session) => session
      },
      toolHostService: { prepareSession(_provider, context) {
        reserved = context.providerBindingId;
        assert.match(reserved, /^binding:/);
        assert.equal(context.startupGatewayTicket, undefined);
        return { providerAttachment: reserved };
      } },
      bindCreatedSession: ({ context }) => {
        assert.equal(context.reservedBindingId, reserved);
        reservations.add(reserved);
        return { sessionId: "new", bindingId: reserved };
      }
    });
    await service.createSession("provider", { sessionKind }, {
      actorId: "agent", expectedOwnerBindingId: "parent-binding"
    });
  }));
  assert.equal(reservations.size, 100);
});

test("a fork cannot switch Providers or bind or delete the source returned by a broken adapter", async () => {
  const calls = [];
  const forkSource = { reference: { sessionId: "session:source", providerId: "neutral", providerSessionId: "native:source" } };
  const registry = new AgentProviderRegistry([new CallbackAgentProvider({
    id: "neutral", displayName: "Neutral", transport: "test",
    capabilities: [AGENT_PROVIDER_CAPABILITIES.SESSION_FORK, AGENT_PROVIDER_CAPABILITIES.SESSION_DELETE]
  }, {
    forkSession: () => { calls.push("fork"); return { id: "wrapper", external: { threadId: "native:source" } }; },
    deleteSession: () => calls.push("delete")
  })]);
  const service = new SessionApplicationService({ registry, resolveSessionReference: () => null,
    bindCreatedSession: () => calls.push("bind") });
  await assert.rejects(service.createSession("other", {}, { forkSource }), /retain its Provider/);
  assert.deepEqual(calls, []);
  await assert.rejects(service.createSession("neutral", {}, { forkSource }), { code: "FORK_IDENTITY_UNVERIFIED" });
  assert.deepEqual(calls, ["fork"]);
});
