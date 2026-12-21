import assert from "node:assert/strict";
import test from "node:test";
import { OrdinarySendPolicy } from "../src/store/ordinarySendPolicy.mjs";
import { createCodexSessionCommands } from "../src/adapters/codexSessionCommands.mjs";
import { createCodexTurnDispatcher } from "../src/adapters/codexTurnDispatcher.mjs";
import { validateConversationSendReceipt } from "../src/agent-provider/contracts.mjs";

test("Codex native Turn acknowledgement exposes the shared send receipt without dropping native fields", async () => {
  const dispatcher = createCodexTurnDispatcher({
    store: { readSessionExecutionContext: () => ({ session: { external: { cwd: "/tmp" } } }), clearActiveChoicePrompt() {} },
    bumpChoiceGeneration: () => {}, ensureCodexSessionPermissions: async session => session,
    sessionWithLogicalWorkspace: session => session, collaborationThreadOptionsForSession: async () => ({}),
    codexRuntime: { ensureThreadResumed: async () => ({ alreadyLoaded: true }),
      startTurn: async () => ({ turn: { id: "native-turn", status: "inProgress" }, nativeField: true }) }
  });
  const receipt = validateConversationSendReceipt(await dispatcher.sendCodexProviderMessage({
    sessionId: "session", providerSessionId: "native"
  }, "hello"));
  assert.equal(receipt.turnId, "native-turn");
  assert.equal(receipt.delivery, "accepted");
  assert.equal(receipt.turn.status, "inProgress");
  assert.equal(receipt.nativeField, true);
});

test("prepared Codex Turn submits once with the database unavailable and checks revocation before sending", async () => {
  let suspended = false, calls = 0;
  const read = () => {
    if (suspended) throw new Error("Unexpected store call after preparation");
    return { session: {} };
  };
  const dispatcher = createCodexTurnDispatcher({
    store: { readSessionExecutionContext: read },
    ensureCodexSessionPermissions: () => ({ external: { cwd: "/tmp" } }),
    collaborationThreadOptionsForSession: () => ({}),
    codexRuntime: { ensureThreadResumed() {}, startTurn() { calls++; return { turn: { id: "t" } }; } }
  });
  const ref = { sessionId: "s", providerSessionId: "p" };
  const allowed = await dispatcher.prepareCodexTurn(ref);
  const revoked = await dispatcher.prepareCodexTurn(ref);
  suspended = true;
  await assert.rejects(revoked("hello", () => { throw new Error("revoked"); }), /revoked/);
  assert.equal(calls, 0);
  assert.equal((await allowed("hello", () => {})).turnId, "t");
  await assert.rejects(allowed("hello", () => {}), { code: "MESSAGE_DELIVERY_ALREADY_CLAIMED" });
  assert.equal(calls, 1);
});

test("ordinary Codex send starts while clearing the previous choice prompt is suspended", async () => {
  const clear = Promise.withResolvers();
  const order = [];
  const dispatcher = createCodexTurnDispatcher({
    store: { readSessionExecutionContext: () => ({ session: {} }),
      clearActiveChoicePrompt() { order.push("clear"); return clear.promise; } },
    bumpChoiceGeneration() {}, ensureCodexSessionPermissions: session => session,
    collaborationThreadOptionsForSession: () => ({}),
    codexRuntime: { ensureThreadResumed() {}, startTurn() { order.push("send"); return { turn: { id: "turn" } }; } }
  });
  const send = dispatcher.sendCodexProviderMessage({ sessionId: "s", providerSessionId: "p" }, "hello");
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(order, ["clear", "send"]);
  } finally {
    clear.resolve();
    await send;
  }
});

test("compatible catalog adoption during Codex resume preserves admission while a route switch revokes it", async () => {
  const policy = new OrdinarySendPolicy();
  const ref = {sessionId:"s", logicalSessionId:"logical", bindingId:"binding", providerSessionId:"native",
    ordinaryTables:["sessions", "session_tool_catalog_materializations", "coordination_shadow_sessions"]};
  const snapshot = {session:{}, logicalSession:{activeBinding:{bindingId:"binding", providerSessionId:"native"}}};
  for (const [method, allowed] of [["adoptCompatibleSessionToolCatalogDefinition", true], ["prepareCoordinationShadowCreation", true], ["beginWorkspaceTransition", false]]) {
    let starts = 0;
    const epoch = policy.dispatchEpoch(ref);
    const dispatcher = createCodexTurnDispatcher({
      store:{readSessionExecutionContext:() => snapshot, clearActiveChoicePrompt:() => policy.committed("clearActiveChoicePrompt", ["sessions"])},
      resolvePreparedWorkspaceRoute:() => ({}), bumpChoiceGeneration() {},
      ensureCodexSessionPermissions:session => session, collaborationThreadOptionsForSession:() => ({}),
      codexRuntime:{
        ensureThreadResumed() {
          const settle = policy.begin(method, [{logicalSessionId:"logical", providerBindingId:"binding"}]);
          if (method === "prepareCoordinationShadowCreation") {
            policy.committed(method, ["coordination_shadow_sessions"], {tables:["coordination_shadow_sessions"], keys:["logical:sibling"]});
          } else policy.committed(method, ["session_tool_catalog_materializations"]);
          settle?.();
        },
        startTurn() { starts++; return {turn:{id:"turn"}}; }
      }
    });
    const send = dispatcher.sendCodexProviderMessage(ref, "hello", {assertDispatchCurrent() {
      if (policy.dispatchEpoch(ref) !== epoch) throw Object.assign(new Error("Stale admission"), {code:"SESSION_BINDING_CHANGED"});
    }});
    if (allowed) assert.equal((await send).turnId, "turn");
    else await assert.rejects(send, {code:"SESSION_BINDING_CHANGED"});
    assert.equal(starts, allowed ? 1 : 0);
  }
});

test("turn dispatch refuses a transitioning workspace before modifying choices or contacting the Provider", async () => {
  const calls = [];
  const dispatcher = createCodexTurnDispatcher({
    store: {
      readSessionExecutionContext: () => ({ session: {}, logicalSession: { transitionState: "committingRoute" } }),
      clearActiveChoicePrompt: () => calls.push("clear")
    },
    codexRuntime: { startTurn: async () => calls.push("start") },
    bumpChoiceGeneration: () => calls.push("choice")
  });
  await assert.rejects(dispatcher.sendCodexProviderMessage({
    sessionId: "session:1", providerSessionId: "native:1"
  }, "hello"), { code: "SESSION_BUSY" });
  assert.deepEqual(calls, []);
});

test("resume finalization binds fresh-thread context without attempting a native rollout resume", async () => {
  const calls = [];
  const session = { id: "session:1" };
  const commands = createCodexSessionCommands({
    store: { getSession: () => session },
    codexRuntime: {
      bindThreadToolContext: (...args) => calls.push(["bind", ...args]),
      ensureThreadResumed: async (...args) => calls.push(["ensure", ...args]),
      resumeThread: async (...args) => calls.push(["resume", ...args]),
      unarchiveThread: async (...args) => calls.push(["unarchive", ...args])
    },
    collaborationThreadOptionsForSession: async () => ({ dynamicTools: [] })
  });
  const reference = { sessionId: session.id, providerSessionId: "native:1" };
  assert.equal(await commands.resumeCodexProviderSession(reference, {
    purpose: "session-create-finalization"
  }), session);
  await commands.resumeCodexProviderSession(reference, { purpose: "session-recovery-validation" });
  await commands.resumeCodexProviderSession(reference, { purpose: "session-unarchive" });
  assert.deepEqual(calls.map(([kind]) => kind), ["ensure", "ensure", "unarchive", "ensure"]);
});

test("binding probe rejects stale identity before touching the Provider", async () => {
  let probed = false;
  const commands = createCodexSessionCommands({
    store: { getLogicalSession: () => ({ activeBinding: { bindingId: "new" } }) },
    codexRuntime: { ensureThreadResumed: async () => { probed = true; } }
  });
  await assert.rejects(commands.probeCodexProviderBinding({
    logicalSessionId: "logical:1", bindingId: "old", providerSessionId: "native:1"
  }), { code: "SESSION_BINDING_CHANGED" });
  assert.equal(probed, false);
});

test("native deletion invalidates only workspace preparation, never the product Session", async () => {
  const calls = [];
  const commands = createCodexSessionCommands({
    store: {},
    codexRuntime: { deleteThread: async (id) => calls.push(["delete-native", id]) },
    invalidateWorkspaceRoute: (id) => calls.push(["invalidate", id])
  });
  assert.equal(await commands.deleteCodexProviderSession({
    providerSessionId: "replacement", sessionId: "stable", logicalSessionId: "logical:1"
  }), true);
  assert.deepEqual(calls, [["delete-native", "replacement"], ["invalidate", "logical:1"]]);
});

test("native fork dependencies are distinct from other ACP internal errors", async () => {
  const error = Object.assign(new Error("Internal error"), {code:-32603, data:{ details:"forked history still references it" }});
  const commands = createCodexSessionCommands({ codexRuntime:{ deleteThread:async () => {throw error;} } });
  await assert.rejects(commands.deleteCodexProviderSession({providerSessionId:"parent"}), {code:"SESSION_FORK_DEPENDENCY"});
  error.data.details = "unrelated failure";
  await assert.rejects(commands.deleteCodexProviderSession({providerSessionId:"other"}), e => e === error);
});

function fixture() {
  const calls = [];
  const session = { id: "stored", status: "blocked", external: { activeTurnId: "turn", currentModel: "old" } };
  const reference = { sessionId: "stored", providerSessionId: "native", metadata: { session } };
  const commands = createCodexSessionCommands({
    store: {
      getSession: () => session,
      clearActiveChoicePrompt: (id) => calls.push(["clear", id])
    },
    codexRuntime: {
      interruptTurn: async (...args) => calls.push(["interrupt", ...args]),
      respondToApproval: async (...args) => calls.push(["approval", ...args]),
      respondToUserInput: async (...args) => calls.push(["input", ...args])
    },
    now: () => "2026-01-01T00:00:00Z",
    codexAppServerSessionCapabilities: () => ({}),
    upsertManagedCodexSession: (value) => calls.push(["upsert", value])
  });
  return { calls, commands, reference, session };
}

test("interrupt uses the active turn without fabricating a terminal projection", async () => {
  const f = fixture();
  assert.equal(await f.commands.interruptCodexProviderSession(f.reference), f.session);
  assert.deepEqual(f.calls, [["interrupt", "native", "turn"]]);
  assert.equal(f.session.status, "blocked");
  delete f.session.external.activeTurnId;
  await assert.rejects(f.commands.interruptCodexProviderSession(f.reference), { code: "NO_ACTIVE_RUN" });
});

test("ACP cancellation errors preserve their disposition", async () => {
  const original = new Error("connection lost");
  const reference = { providerSessionId: "native", metadata: { session: { external: { activeTurnId: "turn" } } } };
  const commands = createCodexSessionCommands({ codexRuntime: { interruptTurn: async () => { throw original; } } });
  await assert.rejects(commands.interruptCodexProviderSession(reference), error => error === original);
});

test("approval clears the choice prompt only after transport acknowledgement", async () => {
  const f = fixture();
  assert.equal(await f.commands.respondCodexProviderApproval(f.reference, {
    approved: true, optionId: "yes", choiceId: "choice"
  }), f.session);
  assert.deepEqual(f.calls, [
    ["approval", "native", { approved: true, optionId: "yes", itemId: "choice" }],
    ["clear", "stored"]
  ]);
  assert.equal(f.session.status, "blocked");
});

test("user input response preserves durable status while forwarding answers", async () => {
  const f = fixture();
  const input = { itemId: "item", action: "submit", answers: { question: ["yes"] } };
  assert.equal(await f.commands.respondCodexProviderUserInput(f.reference, input), f.session);
  assert.deepEqual(f.calls, [["input", "native", input]]);
});

test("a late Fast confirmation cannot write to another model or provider binding", async () => {
  const external = { provider: "codex-app-server", sessionId: "native", currentModel: "m" };
  const commands = createCodexSessionCommands({
    store: { getSession: () => ({ external }) },
    upsertManagedCodexSession: () => assert.fail("must not overwrite new session configuration")
  });
  const reference = { sessionId: "session", providerSessionId: "native", metadata: { session: { external: { ...external } } } };
  for (const change of [{ currentModel: "other" }, { currentModel: "m", sessionId: "replacement" }]) {
    Object.assign(external, change);
    await assert.rejects(commands.updateCodexProviderConfiguration(reference, { currentServiceTier: "priority" }),
      { code: "SESSION_BINDING_CHANGED" });
  }
});

test("configuration updates preserve unrelated session state", async () => {
  const f = fixture();
  const updated = await f.commands.updateCodexProviderConfiguration(f.reference, { currentModel: "new" });
  assert.equal(updated.status, "blocked");
  assert.equal(updated.external.activeTurnId, "turn");
  assert.equal(updated.external.currentModel, "new");
  assert.equal(updated.capabilities.canSwitchModel, true);
  assert.equal(f.calls[0][0], "upsert");
});

test("initial tool confirmation preserves a live startup gateway and timeout refresh reattaches", async () => {
  const resumed = [];
  const reference = { sessionId: "s", providerSessionId: "native", bindingId: "b" };
  const commands = createCodexSessionCommands({
    store: { getSession: () => ({ external: { cwd: "/workspace" } }) },
    codexRuntime: {
      hasFreshStartupGateway(...identity) {
        assert.deepEqual(identity, ["native", "/workspace", ["/workspace"], "s", "b"]);
        return true;
      },
      ensureThreadResumed(id) { resumed.push(id); }
    }
  });
  const context = { toolHost: { materialization: { status: "applying" }, providerAttachment: {} } };
  await commands.resumeCodexProviderSession(reference, context);
  assert.deepEqual(resumed, []);
  await commands.resumeCodexProviderSession(reference, { ...context, retryToolRefresh: true });
  assert.deepEqual(resumed, ["native"]);
});
