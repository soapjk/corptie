import assert from "node:assert/strict";
import test from "node:test";
import { createSessionApplicationComposition as createProductionComposition } from "../src/application/sessionApplicationComposition.mjs";
import { AgentProviderRegistry } from "../src/agent-provider/agentProviderRegistry.mjs";
import { CallbackAgentProvider } from "../src/agent-provider/callbackAgentProvider.mjs";
import { AGENT_PROVIDER_CAPABILITIES as C } from "../src/agent-provider/contracts.mjs";
import { ToolHostService } from "../src/application/toolHostService.mjs";
import { HostToolCatalog } from "../src/application/hostToolCatalog.mjs";
import { memoryDynamicTools } from "../src/application/memoryDynamicTools.mjs";
import { verificationBudgetDynamicTools } from "../src/application/verificationBudgetDynamicTools.mjs";
import { collaborationDynamicTools } from "../src/collaboration/collaborationDynamicTools.mjs";
import { buildProjectSessionContext } from "../src/application/projectSessionContext.mjs";
import { EXECUTION_CHECKLIST_INSTRUCTIONS } from "../src/application/executionChecklistInstructions.mjs";
import { FIRST_RUN_GUIDE_TOOL } from "../src/application/firstRunProductGuide.mjs";

test("worker startup binds only the reserved logical identity and preserves the native Provider thread", async () => {
  const context = { source: "entity", workerSessionId: "session:worker", reservedSessionId: "session:projection",
    actorId: "agent:one", projectId: "work:one" };
  const input = { providerId: "test", session: { id: "native:one" }, input: { sessionKind: "worker" }, context };
  const binding = { state: "active", bindingId: "binding:one", providerId: "test", providerSessionId: "native:one" };
  const route = { logicalSessionId: context.workerSessionId, legacySessionId: context.reservedSessionId, activeBinding: binding };
  let current, commits = 0;
  const service = createProductionComposition({
    agentProviderRegistry: {},
    store: {
      persistCreatedProviderSession: ({ session }) => {
        assert.equal(session.id, context.reservedSessionId);
        assert.equal(session.external.sessionId, "native:one");
        return { ...session, workerSessionId: context.workerSessionId, projectId: context.projectId, sessionKind: "worker" };
      },
      commitCreatedSessionReservation: reference => { commits++; return reference; }
    },
    ensureLogicalRouteForProviderSession: async () => current
  });
  for (current of [null, { ...route, logicalSessionId: "session:other" }, { ...route, legacySessionId: "session:other" },
    { ...route, activeBinding: null }, { ...route, activeBinding: { ...binding, state: "invalid" } }]) {
    await assert.rejects(service.bindCreatedSession(input), { code: "SESSION_BINDING_CHANGED" });
  }
  assert.equal(commits, 0);
  current = route;
  const result = await service.bindCreatedSession(input);
  assert.equal(result.logicalSessionId, context.workerSessionId);
  assert.equal(result.sessionId, context.reservedSessionId);
  assert.equal(commits, 1);
});

function verificationToolHost() {
  return new ToolHostService({ registry: {}, resolveInvocation: input => input, catalog: new HostToolCatalog([
    { id: "verification", tools: verificationBudgetDynamicTools, authorize: ({ metadata }) => Boolean(metadata?.workerSessionId), execute: () => null }
  ]) });
}

for (const providerId of ["codex-app-server", "claude-sdk", "openclacky"]) {
  test(providerId + ": direct Chat receives Memory search guidance only when the tool is usable", async () => {
    for (const [attached, authorized] of [[true, true], [false, true], [true, false]]) {
      const registry = new AgentProviderRegistry([new CallbackAgentProvider({
        id: providerId, displayName: providerId, transport: "test", capabilities: attached ? [C.TOOL_HOST_ATTACH] : []
      }, { attachTools: async () => ({}) })]);
      const session = { id: "session:chat", sessionKind: "assistantChat", agentId: "assistant" };
      const catalog = new HostToolCatalog([
        { id: "memory", tools: memoryDynamicTools, authorize: () => authorized, execute: () => null }
      ]);
      const service = createProductionComposition({
        store: { readSessionDispatchContext: () => ({ session }) },
        agentProviderRegistry: registry, toolHostService: new ToolHostService({ registry, catalog }),
        resolveContextReferences: async () => null, mcpAssignmentRevisionForAgent: () => null
      });
      const assemble = await service.resolveMessageContext({ providerId, sessionId: session.id }, { preparingOrdinary: true });
      for (const type of ["desktop", "remote-client", "session_channel", "scheduled_session_task"]) {
        const ctx = await assemble({ source: { type }, message: "What do you remember about me?" });
        const expected = attached && authorized && ["desktop", "remote-client"].includes(type);
        assert.equal(ctx.prompt.includes("corptie_memory_search"), expected);
        assert.equal(ctx.contextSections.find(s => s.id === "tool-discovery").prompt.includes("corptie_memory_search"), expected);
      }
    }
  });

  test(`${providerId}: only the marked first-run chat receives guide context`, async () => {
    const registry = new AgentProviderRegistry([new CallbackAgentProvider({
      id: providerId, displayName: providerId, transport: "test", capabilities: [C.TOOL_HOST_ATTACH]
    }, { attachTools: async () => ({}) })]);
    const service = createProductionComposition({
      store: { readSessionDispatchContext: async ({ reference }) => ({
        session: { id: reference.sessionId, sessionKind: "assistantChat", agentId: "assistant" },
        firstRunAssistant: reference.sessionId === "session:first-run"
      }) },
      agentProviderRegistry: registry, sessionBindingRepository: { resolve: () => null },
      resolveContextReferences: async () => null, mcpAssignmentRevisionForAgent: () => null
    });
    for (const sessionId of ["session:first-run", "session:ordinary"]) {
      const assemble = await service.resolveMessageContext({ providerId, sessionId }, { preparingOrdinary: true });
      const context = await assemble({ message: "How do I get started?" });
      const getsGuide = sessionId === "session:first-run";
      assert.equal(context.prompt.includes(FIRST_RUN_GUIDE_TOOL), getsGuide);
      assert.equal(context.contextSections.some(section => section.id === "first-run-product-guide"), getsGuide);
    }
  });
}

for (const providerId of ["codex-app-server", "claude-code", "openclacky"]) {
  test(`${providerId}: custom startup and subsequent Worker messages both receive automatic checklist guidance`, async () => {
    const session = { id: "session:existing", sessionKind: "worker", workerSessionId: "session:one", projectId: "work:one", status: "complete" };
    const task = { id: "session:one", project_id: "work:one", title: "Project", revision: 1, ownership_revision: 1, lifecycle_state: "in_progress" };
    const reference = { sessionId: session.id, logicalSessionId: session.workerSessionId, providerId,
      providerSessionId: "native:existing", bindingId: "binding:existing", metadata: { session } };
    const sent = [];let remaining=1;
    const registry = new AgentProviderRegistry([new CallbackAgentProvider({ id: providerId, displayName: providerId,
      transport: "test", capabilities: [C.CONVERSATION_SEND] }, {
      send: async (_reference, message, context) => {
        sent.push({ message, context });
        return { turnId: `turn:${sent.length}`, delivery: "accepted" };
      }
    })]);
    const service = createSessionApplicationComposition({
      store: { selectAll: () => [], getSession: () => session, assertLogicalProjectSessionBinding: () => ({ workerSessionId: task.id }),
        getWorkerSession: () => task, getProject: () => ({ id: "work:one", name: "Project" }), selectOne: () => null,
        getSessionToolCatalogMaterialization: () => null },
      agentProviderRegistry: registry, sessionBindingRepository: { resolve: () => reference },
      toolHostService: verificationToolHost(),
      readVerificationContext: id => { assert.equal(id,reference.logicalSessionId);return {contextKey:'verification-state',contextReusable:true,prompt:`<corptie_verification_state>remaining=${remaining}</corptie_verification_state>`}; },
      artifactService: { indexForSession: () => assert.fail("ordinary messages must not build Artifact directories") }, resolveContextReferences: async () => null,
      mcpAssignmentRevisionForAgent: () => null, assertForkDispatchAllowed() {}, assertSessionRecoveryMessageBoundary() {}, emitEvent() {}
    });
    const messages = ["Custom startup: implement the feature and verify it", "Follow-up: repair the edge case and run its checks"];
    for (const message of messages) { await service.sendMessage(session.id, message);remaining++; }
    assert.match(sent[0].context.sessionContext.prompt,/remaining=1/);
    assert.match(sent[1].context.sessionContext.prompt,/remaining=2/);
    for(const value of sent){const section=value.context.sessionContext.contextSections.find(section=>section.id==='verification-state');assert.equal(section.reusable,true);}
    assert.deepEqual(sent.map(value => value.message), messages);
    for (const value of sent) {
      assert.match(value.context.sessionContext.prompt, /Only when verifying development changes or fulfilling an explicit request/);
      assert.ok(value.context.sessionContext.prompt.includes(EXECUTION_CHECKLIST_INSTRUCTIONS));
      assert.match(value.context.sessionContext.prompt, /finish all authorized changes/);
      assert.doesNotMatch(value.context.sessionContext.prompt, /Optional Artifact index/);
    }
    assert.equal(sent.length, 2);
  });
}

for (const providerId of ["codex-app-server", "claude-code", "openclacky"]) {
  test(`${providerId}: all new Session kinds use one defaults policy; explicit choices and forks win`, async () => {
    const calls = [];
    let saved = { providerId, model: "chosen", reasoningLevel: "high" };
    const registry = new AgentProviderRegistry([providerId, "other"].map(id => new CallbackAgentProvider({
      id, displayName: id, transport: "test", capabilities: [C.SESSION_CREATE, C.SESSION_FORK]
    }, { createSession: async input => { calls.push([id, input]); return { id: `new:${calls.length}` }; },
      forkSession: async input => { calls.push([id, input]); return { id: `fork:${calls.length}` }; } })));
    const service = createSessionApplicationComposition({
      store: { selectAll: () => [], settings: () => ({ newSessionDefaults: { taskCreation: saved } }) }, agentProviderRegistry: registry,
      sessionBindingRepository: { resolve: () => null }, emitEvent: () => {}
    });
    for (const [kind, source] of [["assistantChat", "agent"], ["worker", "entity"], ["worker", "mcp"],
      ["worker", "integration-conflict"], ["projectChat", "http"]]) {
      await service.createSession(undefined, { sessionKind: kind }, { source, deferSessionBinding: true });
      assert.equal(calls.at(-1)[0], providerId);
      assert.equal(calls.at(-1)[1].model, "chosen");
      assert.equal(calls.at(-1)[1].reasoningLevel, "high");
    }
    await service.createSession(providerId, { model: "explicit" }, { deferSessionBinding: true });
    assert.equal(calls.at(-1)[1].model, "explicit");
    assert.equal(calls.at(-1)[1].reasoningLevel, null);
    await service.createSession("other", {}, { deferSessionBinding: true });
    assert.equal(calls.at(-1)[1].model, null);
    assert.equal(calls.at(-1)[1].reasoningLevel, null);
    saved = { providerId, model: "next", reasoningLevel: "low", scenes: {
      chat: { providerId: "other", model: "chat" },
      childTask: { providerId, model: "child", reasoningLevel: "medium" },
      temporaryProcessing: { providerId, model: "merge" },
      projectChat: { providerId, model: "discussion" }
    } };
    for (const [sessionKind, creationScene, expected] of [["assistantChat", undefined, "chat"],
      ["projectChat", undefined, "discussion"], ["worker", "childTask", "child"], ["worker", "temporaryProcessing", "merge"]]) {
      await service.createSession(undefined, { sessionKind }, { creationScene, deferSessionBinding: true });
      assert.equal(calls.at(-1)[0], expected === "chat" ? "other" : providerId);
      assert.equal(calls.at(-1)[1].model, expected);
    }
    const captured = { sessionKind: "worker", model: null, reasoningLevel: null };
    assert.deepEqual(service.resolveCreationDefaults(providerId, captured, { shadowOwnerSessionId: "owner" }).input, captured);
    await service.createSession(undefined, {}, { deferSessionBinding: true });
    assert.equal(calls.at(-1)[1].model, "next");
    await service.createSession(providerId, { model: "source", reasoningLevel: "medium" }, {
      deferSessionBinding: true, forkSource: { reference: { providerId } }
    });
    assert.equal(calls.at(-1)[1].model, "source");
    assert.equal(calls.at(-1)[1].reasoningLevel, "medium");
  });
}

for (const providerId of ["codex-app-server", "claude-code", "openclacky"]) {
  test(`${providerId}: existing chat receives fresh assignment hints without replacement`, async () => {
    const session = { id: "session:chat", agentId: "agent:one", sessionKind: "assistantChat" };
    const reference = { sessionId: session.id, logicalSessionId: "logical:chat", bindingId: "binding:stable", providerId };
    let capabilities = [{ id:"skill:one", kind:"skill", name:"investrace" }];
    let revision = "assigned:1";
    const service = createSessionApplicationComposition({
      store: { selectAll: () => [], getSession: () => session }, agentProviderRegistry: {},
      toolHostService: new ToolHostService({ resolveInvocation: input => input, registry: {}, catalog: new HostToolCatalog([
        { id: "collaboration", tools: collaborationDynamicTools, execute: () => null }
      ]) }),
      sessionBindingRepository: { resolve: () => reference },
      resolveContextReferences: async () => ({ atomic: true,
        prompt: 'Local file reference: {"absolutePath":"/tmp/中文报告.docx"}; Corptie has not read this file.' }),
      mcpAssignmentRevisionForAgent: () => revision,
      resolveAssignedCapabilities: agentId => { assert.equal(agentId, session.agentId); return capabilities; },
      memoryRecallService: { turn: async () => ({ memories: [] }) },
      emitEvent: () => { throw new Error("Must not replace or restart a Session"); }
    });
    const first = await service.resolveMessageContext(reference, { message: "查投资记录" });
    assert.match(first.prompt, /\/tmp\/中文报告.docx/);
    assert.match(first.prompt, /Corptie has not read this file/);
    assert.match(first.prompt, /corptie_tool_catalog_search/);
    assert.match(first.prompt, /corptie_tool_discovery/);
    assert.doesNotMatch(first.prompt, /普通 Task/);
    assert.equal(first.contextSections.filter(section => section.id === "tool-discovery").length, 1);
    assert.match(first.prompt, /name="investrace"/);
    capabilities = [{ id:"mcp:one", kind:"mcp", name:"tradude" }]; revision = "assigned:2";
    const next = await service.resolveMessageContext(reference, { message: "查运行状态" });
    assert.doesNotMatch(next.prompt, /name="investrace"/);
    assert.match(next.prompt, /name="tradude"/);
    assert.match(next.prompt, /revision="assigned:2"/);
    capabilities = []; revision = "none";
    const removed = await service.resolveMessageContext(reference, { message: "还有哪些工具" });
    assert.doesNotMatch(removed.prompt, /<capability /);
    assert.match(removed.prompt, /corptie_tool_catalog_search/);
    assert.equal(reference.bindingId, "binding:stable");
  });
}

function fixture() {
  const calls = [];
  const session = { id: "session:1", title: "stored", agentId: "agent:1", sessionKind: "worker" };
  const reference = { sessionId: session.id, logicalSessionId: "logical:1", bindingId: "new", providerId: "test" };
  const service = createSessionApplicationComposition({
    store: { selectAll: () => [],
      assertSessionMessageDispatchAllowed: (ref, op) => calls.push(["dispatch-guard", ref.sessionId, op.kind]),
      getSession: () => session,
      runInTransaction: (operation) => operation(),
      rerouteUnsentMessageDelivery: (...args) => calls.push(["reroute", ...args]),
      renameSession: (_id, title) => ({ ...session, title }),
      deleteLogicalSessionByLegacySessionId: (id) => calls.push(["delete-logical", id]),
      deleteSession: (id) => calls.push(["delete-session", id])
    },
    agentProviderRegistry: {},
    sessionBindingRepository: { resolve: () => reference },
    recoverSession: async (input) => { calls.push(["recover", input]); return { toolCatalog: {} }; },
    requireSessionReference: () => reference,
    resolveContextReferences: async () => { throw new Error("unexpected context resolution"); },
    collaborationCore: { detachSession: (id) => calls.push(["detach", id]) },
    emitEvent: (...args) => calls.push(["event", ...args])
  });
  return { service, calls, session, reference };
}

test("construction is lazy and dispatch validates the operation in one Store call", async () => {
  const f = fixture();
  assert.deepEqual(f.calls, []);
  await f.service.assertMessageDispatchAllowed(f.reference);
  assert.deepEqual(f.calls, [
    ["dispatch-guard", "session:1", "user"]
  ]);
});

test("recovery requires a stable delivery identity before any replacement work", async () => {
  const f = fixture();
  await assert.rejects(f.service.recoverUnavailableSession({
    sessionId: "session:1", reference: f.reference, error: {}, context: {}
  }), { code: "SESSION_RECOVERY_IDEMPOTENCY_REQUIRED" });
  assert.deepEqual(f.calls, []);
});

test("message recovery finalizes the replacement before rerouting its unsent delivery", async () => {
  const f = fixture();
  f.service.resumeSession = async (...args) => f.calls.push(["resume", ...args]);
  const result = await f.service.recoverUnavailableSession({
    sessionId: "session:1", reference: f.reference,
    error: { replacementReason: "missing" }, context: { idempotencyKey: "delivery:1" }
  });
  assert.deepEqual(f.calls.map(([kind]) => kind), ["recover", "resume", "reroute"]);
  assert.equal(f.calls[0][1].idempotencyKey, "message-recovery:delivery:1");
  assert.equal(f.calls[0][1].triggerDeliveryId, "delivery:1");
  assert.equal(f.calls[1][2].purpose, "session-create-finalization");
  assert.equal(f.calls[1][2].providerBindingId, "new");
  assert.equal(result.reference, f.reference);
});

test("restart recovery does not reroute a message delivery", async () => {
  const f = fixture();
  f.service.resumeSession = async (...args) => f.calls.push(["resume", ...args]);
  await f.service.recoverUnavailableSession({
    sessionId: "session:1", reference: f.reference, error: {},
    context: { idempotencyKey: "restart:1", recoveryKind: "restart" }
  });
  assert.equal(f.calls[0][1].idempotencyKey, "restart-recovery:restart:1");
  assert.equal(f.calls[0][1].triggerDeliveryId, null);
  assert.deepEqual(f.calls.map(([kind]) => kind), ["recover", "resume"]);
});

test("deletion delegates the exact binding to one durable command", async () => {
  const calls = [];
  const service = createProductionComposition({ store: {
    removeSessionApplicationBinding: async reference => { calls.push(reference); return { completed: true }; }
  }, agentProviderRegistry: {}, sessionBindingRepository: {} });
  await service.removeSessionBinding({ reference: { sessionId: 'one', bindingId: 'binding', providerSessionId: 'native' } });
  assert.deepEqual(calls, [{ sessionId: 'one', bindingId: 'binding', providerSessionId: 'native',
    providerId: null, logicalSessionId: null, routingVersion: null }]);
});

test("Worker message context injects bounded selected references after the Session scope", async () => {
  const session = { id: "session:worker", sessionKind: "worker", workerSessionId: "session:one", projectId: "work:one" };
  const task = { id: "session:one", project_id: "work:one", title: "Task one", description: "Build it",
    acceptance_criteria: "Verified", verification_criteria: "Run tests", revision: 1, ownership_revision: 1 };
  const reference = { sessionId: session.id, logicalSessionId: session.workerSessionId, bindingId: "binding:one" };
  const calls = [];
  const service = createSessionApplicationComposition({
    store: { selectAll: () => [],
      getSession: () => session,
      assertLogicalProjectSessionBinding: () => ({ workerSessionId: task.id }),
      getWorkerSession: () => task,
      getProject: () => ({ id: "work:one", name: "Project one" }),
      selectOne: () => null,
      getSessionToolCatalogMaterialization: () => null
    },
    agentProviderRegistry: {}, sessionBindingRepository: { resolve: () => reference },
    toolHostService: new ToolHostService({ resolveInvocation: input => input, registry: {}, catalog: new HostToolCatalog([
      { id: "collaboration", tools: collaborationDynamicTools, execute: () => null }
    ]) }),
    artifactService: { indexForSession: () => assert.fail("ordinary messages must not build Artifact directories") },
    mcpAssignmentRevisionForAgent: () => null,
    resolveContextReferences: async (id, options) => {
      calls.push([id, options]);
      return { prompt: "The following Corptie Session context references are user-selected reference material.\nReference: test document" };
    },
    emitEvent: () => {}
  });
  const context = await service.resolveMessageContext(reference, { message: { text: "Use the reference" } });
  assert.match(context.prompt, /corptie_message_presentation/);
  assert.match(context.prompt, /corptie_tool_discovery/);
  assert.ok(context.contextSections.some(section => section.id === "tool-discovery" && section.prompt));
  assert.match(context.prompt, /prefer a native fenced/);
  assert.deepEqual(calls, [[session.id, undefined]]);
  assert.match(context.prompt, /Current Session scope and verification criteria/);
  assert.match(context.prompt, /Reference: test document/);
  assert.ok(context.prompt.indexOf("Current Session scope and verification criteria") < context.prompt.indexOf("Reference: test document"));
});

test("Worker message context retains user-saved Global preferences independently of optional recall", async () => {
  const session = { id: "session:worker", sessionKind: "worker", workerSessionId: "session:one",
    projectId: "work:one", agentId: "agent:one" };
  const task = { id: "session:one", project_id: "work:one", title: "Task one",
    description: "Build it", revision: 1, ownership_revision: 1 };
  const reference = { sessionId: session.id, logicalSessionId: session.workerSessionId, bindingId: "binding:one" };
  const statuses = [];
  const globalRecall = { id: "recall:global", mode: "always_on",
    memories: [{ id: "memory:global", content: "Run one combined test pass after development." }] };
  const service = createSessionApplicationComposition({
    store: { selectAll: () => [], getSession: () => session,
      assertLogicalProjectSessionBinding: () => ({ workerSessionId: task.id }),
      getWorkerSession: () => task, getProject: () => ({ id: "work:one", name: "Project one" }),
      selectOne: () => null, getSessionToolCatalogMaterialization: () => null },
    agentProviderRegistry: {}, sessionBindingRepository: { resolve: () => reference },
    artifactService: { indexForSession: () => assert.fail("ordinary messages must not build Artifact directories") },
    mcpAssignmentRevisionForAgent: () => null,
    resolveContextReferences: async () => null,
    memoryRecallService: {
      applicablePreferences: () => globalRecall,
      hasStartupRecall: () => true,
      turn: async () => ({ id: "recall:ordinary", mode: "skipped", memories: [] }),
      markInjection: (recall, status) => statuses.push([recall.id, status])
    }, emitEvent: () => {}
  });
  const context = await service.resolveMessageContext(reference, { message: { text: "Continue coding" } });
  assert.match(context.prompt, /Run one combined test pass after development/);
  assert.equal(context.globalPreferenceRecall, globalRecall);
  assert.ok(context.prompt.indexOf("Run one combined test pass")
    > context.prompt.indexOf("Current Session scope and verification criteria"));
  assert.deepEqual(statuses, [["recall:global", "context_included"], ["recall:ordinary", "not_selected"]]);
});

test("Project Chat message context also includes references already allowed by its Detail UI", async () => {
  const session = { id: "session:project-chat", sessionKind: "projectChat", projectId: "work:one" };
  const reference = { sessionId: session.id, logicalSessionId: "logical:project-chat" };
  const service = createSessionApplicationComposition({
    store: { selectAll: () => [], getSession: () => session },
    agentProviderRegistry: {}, sessionBindingRepository: { resolve: () => reference },
    toolHostService: verificationToolHost(),
    readVerificationContext: () => { throw new Error("Unexpected budget lookup"); },
    projectChatContextService: { build: () => ({ prompt: "Project snapshot: authoritative scope" }) },
    resolveContextReferences: async () => ({ prompt: "Reference: selected document" }),
    mcpAssignmentRevisionForAgent: () => null,
    emitEvent: () => {}
  });
  const context = await service.resolveMessageContext(reference, { message: { text: "Use the document" } });
  assert.doesNotMatch(context.prompt, /corptie_verification/);
  assert.doesNotMatch(context.contextSections.find(section => section.id === "execution-workflow").prompt, /corptie_verification/);
  assert.match(context.prompt, /Project snapshot: authoritative scope/);
  assert.match(context.prompt, /Reference: selected document/);
});

test("Project Chat records selected Memory only when it enters the provider-neutral context", async () => {
  const session = { id: "session:work-memory", sessionKind: "projectChat",
    projectId: "work:one", agentId: "agent:one" };
  const reference = { sessionId: session.id, logicalSessionId: "logical:work-memory" };
  const statuses = [];
  const service = createSessionApplicationComposition({
    store: { selectAll: () => [], getSession: () => session },
    agentProviderRegistry: {}, sessionBindingRepository: { resolve: () => reference },
    toolHostService: new ToolHostService({ resolveInvocation: input => input, registry: {}, catalog: new HostToolCatalog([
      { id: "collaboration", tools: collaborationDynamicTools, execute: () => null }
    ]) }),
    projectChatContextService: { build: () => ({ prompt: "Project context" }) },
    resolveContextReferences: async () => null,
    mcpAssignmentRevisionForAgent: () => null,
    memoryRecallService: {
      turn: async () => ({ id: "recall:one", mode: "lightweight", reason: "routine_context",
        memories: [{ kind: "preference", content: "先运行本地测试" }] }),
      markInjection: (recall, status) => statuses.push([recall.id, status])
    },
    emitEvent: () => {}
  });
  const context = await service.resolveMessageContext(reference, { message: { text: "如何提交？" } });
  assert.match(context.prompt, /先运行本地测试/);
  assert.match(context.prompt, /corptie_tool_discovery/);
  assert.deepEqual(statuses, [["recall:one", "context_included"]]);
});

test("tool preparation warnings are presented as nonblocking system notices", () => {
  const events = [];
  const service = createSessionApplicationComposition({ store: { selectAll: () => [],}, agentProviderRegistry: {},
    sessionBindingRepository: { resolve: () => null }, emitEvent: (...args) => events.push(args) });
  service.observeLifecycle({ type: "SessionToolPreparationWarning", sessionId: "session:one",
    bindingId: "binding:one", turnId: "turn:one", errorCode: "TOOL_MATERIALIZATION_OUTCOME_UNKNOWN" });
  const [type, payload, options] = events[0];
  assert.equal(type, "SessionToolPreparationWarning");
  assert.equal(payload.item.type, "system");
  assert.equal(payload.item.status, "completed");
  assert.match(payload.item.text, /本次对话已继续/);
  assert.equal(options.sessionId, "session:one");
  assert.equal(options.eventId, payload.item.id);
});

// Real common context assembly and dispatch, with the optional model intentionally never resolving.
for (const providerId of ['codex-app-server', 'claude-code', 'openclacky']) {
  for (const sessionKind of ['assistantChat', 'projectChat', 'worker']) {
    test(`${providerId}/${sessionKind}: optional classification cannot delay or replace the real send`, async () => {
      const { MemoryTopicService } = await import('../src/application/memoryTopicService.mjs');
      const session = { id: 'session:fast', title: 'Fast', sessionKind, status: 'complete',
        agentId: 'agent:one', projectId: 'work:one', workerSessionId: sessionKind === 'worker' ? 'session:one' : null };
      const reference = { sessionId: session.id, providerId, providerSessionId: 'thread:one',
        logicalSessionId: session.workerSessionId ?? 'logical:fast', bindingId: 'binding:fast', metadata: { session } };
      const task = { id: session.workerSessionId, title: 'Required task', description: 'Keep required scope',
        project_id: session.projectId, revision: 1, ownership_revision: 1, lifecycle_state: 'in_progress' };
      let classificationCalls = 0, sends = 0;
      const store = { selectAll: () => [], getSession: () => session, getSessionMemoryTopics: () => null,
        getLogicalSessionByLegacySessionId: () => null, getRuntimeState: () => null,
        assertLogicalProjectSessionBinding: () => ({ workerSessionId: task.id }),
        getWorkerSession: () => task, getProject: () => ({ id: session.projectId, name: 'Required Project' }),
        selectOne: () => null, getSessionToolCatalogMaterialization: () => null };
      const topics = new MemoryTopicService({ store,
        classify: () => { classificationCalls++; return new Promise(() => {}); } });
      const registry = new AgentProviderRegistry([new CallbackAgentProvider({ id: providerId,
        displayName: providerId, transport: 'test', capabilities: [C.CONVERSATION_SEND] }, {
        send: async (_reference, message, context) => {
          sends++;
          assert.equal(message, 'Use the selected document');
          assert.match(context.sessionContext.prompt, /Required selected document/);
          if (sessionKind === 'worker') assert.match(context.sessionContext.prompt, /Required task/);
          return { turnId: 'turn:accepted', delivery: 'accepted' };
        }
      })]);
      const service = createSessionApplicationComposition({ store, agentProviderRegistry: registry,
        sessionBindingRepository: { resolve: () => reference }, memoryTopicService: topics,
        assertForkDispatchAllowed() {}, assertSessionRecoveryMessageBoundary() {}, emitEvent() {},
        projectChatContextService: { build: () => ({ prompt: 'Required Project' }) },
        artifactService: { indexForSession: () => assert.fail("ordinary messages must not build Artifact directories") },
        mcpAssignmentRevisionForAgent: () => null,
        resolveContextReferences: async () => ({ prompt: 'Required selected document' }),
        resolveAssignedCapabilities: async () => [],
        memoryRecallService: { applicablePreferences: () => null, turn: async () => ({ memories: [] }) }
      });
      const started = performance.now();
      const result = await service.sendMessage(session.id, 'Use the selected document');
      const elapsed = performance.now() - started;
      assert.equal(result.turnId, 'turn:accepted');
      assert.equal(sends, 1);
      assert.equal(classificationCalls, 0);
      console.info(`[dispatch-regression] ${JSON.stringify({ providerId, sessionKind, optionalClassifier: 'never resolves', dispatchMs: elapsed })}`);
      topics.close();
    });
  }
}

test('required references and skill capability reads overlap without dropping either result', async (t) => {
  const log = t.mock.method(console, 'info', () => {});
  let releaseReferences, releaseCapabilities, referenceStarted = false, capabilityStarted = false;
  const session = { id: 'parallel', sessionKind: 'assistantChat', agentId: 'agent:one' };
  const service = createSessionApplicationComposition({
    store: { selectAll: () => [], getSession: () => session }, agentProviderRegistry: {}, sessionBindingRepository: {},
    resolveContextReferences: async () => { referenceStarted = true; await new Promise(resolve => { releaseReferences = resolve; });
      return { prompt: 'Required reference survives' }; },
    resolveAssignedCapabilities: async () => { capabilityStarted = true; await new Promise(resolve => { releaseCapabilities = resolve; });
      return [{ id: 'skill:parallel', kind: 'skill', name: 'parallel-skill' }]; },
    mcpAssignmentRevisionForAgent: () => 'assignment:one',
    memoryRecallService: { turn: async () => ({ memories: [] }) }
  });
  const pending = service.resolveMessageContext({ sessionId: session.id }, { message: 'Use reference', latencyTrace: { traceId: 'test:parallel-context' } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(referenceStarted, true); assert.equal(capabilityStarted, true);
  releaseCapabilities(); releaseReferences();
  const context = await pending;
  const entry = log.mock.calls.map(call => call.arguments[0]).find(line => line.includes('context_assembly_breakdown'));
  const timing = JSON.parse(entry.slice(entry.indexOf('{')));
  assert.equal(timing.traceId, 'test:parallel-context');
  assert.equal(timing.lastParallelRead, 'references');
  assert.ok(timing.parallelTailMs >= 0);
  for (const part of ['dispatchSnapshot', 'references', 'assignedCapabilities', 'recordInjection']) {
    assert.ok(Number.isFinite(timing.durationsMs[part]), part);
  }
  assert.ok(!entry.includes('Use reference'));
  assert.match(context.prompt, /Required reference survives/);
  assert.match(context.prompt, /parallel-skill/);
});

// These tests exercise host prompt assembly with declared asynchronous snapshot
// ports. Database authorization/atomicity belongs to the real Worker tests.
function createSessionApplicationComposition(options) {
  const seed = options.store;
  const port = {
    readSessionExecutionPolicy: async () => null,
    assertSessionMessageDispatchAllowed: (...args) => seed.assertSessionMessageDispatchAllowed?.(...args),
    readSessionDispatchContext: async ({ reference }) => {
      const session = seed.getSession(reference.sessionId);
      const task = session.workerSessionId ? seed.getWorkerSession?.(session.workerSessionId) : null;
      const baseContext = session.sessionKind === 'worker'
        ? buildProjectSessionContext({ session, task, project: seed.getProject?.(session.projectId), artifactReferences: [] })
        : session.sessionKind === 'projectChat' ? await options.projectChatContextService.build(session.projectId, session) : null;
      return { session, baseContext, mentionContext: null, directUserIntentContext: null };
    },
    getSession: async (...args) => seed.getSession(...args),
    rerouteUnsentMessageDelivery: async (...args) => seed.rerouteUnsentMessageDelivery(...args),
    renameSession: async (...args) => seed.renameSession(...args)
  };
  return createProductionComposition({ ...options, store: port, readSettings: options.readSettings ?? seed.settings });
}

test("scene permissions are resolved once, explicit settings win, and shadows take their delegated values", () => {
  const read = { sandbox: "read-only", approvalPolicy: "on-request" };
  const device = { sandbox: "workspace-write", approvalPolicy: "on-request" };
  const service = createSessionApplicationComposition({
    store: { settings: () => ({ newSessionDefaults: { ...device, permissionOverrides: {
      childTask: read, projectChat: read, temporaryProcessing: read, chat: read
    } } }) },
    agentProviderRegistry: { defaultProviderId: "enabled", supports: (id, feature) => id === "enabled" && feature === C.PERMISSIONS_UPDATE },
    sessionBindingRepository: { resolve: () => null }, emitEvent: () => {}
  });
  for (const creationScene of ["childTask", "chat", "temporaryProcessing", "projectChat", "task"]) {
    const result = service.resolveCreationDefaults("enabled", {}, { creationScene });
    assert.equal(result.input.sandbox, creationScene === "task" ? device.sandbox : read.sandbox);
    assert.equal(service.resolveCreationDefaults("enabled", device, { creationScene }).input.sandbox, device.sandbox);
    assert.equal(service.resolveCreationDefaults("disabled", {}, { creationScene }).input.sandbox, undefined);
  }
  assert.deepEqual(service.resolveCreationDefaults("enabled", read, { shadowOwnerSessionId: "owner" }).input, read);
});
