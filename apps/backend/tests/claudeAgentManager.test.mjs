import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ClaudeAgentManager, normalizeClaudeRuntimeOptions } from "../src/adapters/claudeAgentManager.mjs";
test("an empty Tool Host attachment never freezes the Claude runtime options", async () => {
  const resolved = [];
  const manager = new ClaudeAgentManager({
    resolveRuntimeOptions: async (id) => {
      resolved.push(id);
      return { mcpServers: { corptie: { type: "stdio", command: "node", args: ["server.mjs"] } } };
    }
  });
  manager.start({ id: "runtime-fallback", cwd: "/repo", toolHost: {} });
  const session = manager.get("runtime-fallback");
  assert.deepEqual(session.runtimeOptions, {});

  const options = await manager.runtimeOptionsFor(session);
  assert.deepEqual(resolved, ["runtime-fallback"]);
  assert.equal(options.mcpServers.corptie.command, "node");

  // Once a real configuration exists it is reused without another round trip.
  assert.equal(await manager.runtimeOptionsFor(session), options);
  assert.deepEqual(resolved, ["runtime-fallback"]);
});

test("a ready Tool Host attachment skips the fallback lookup", async () => {
  const resolved = [];
  const manager = new ClaudeAgentManager({
    resolveRuntimeOptions: async (id) => {
      resolved.push(id);
      return {};
    }
  });
  manager.start({
    id: "runtime-ready",
    cwd: "/repo",
    toolHost: { providerAttachment: { mcpServers: { corptie: { type: "stdio", command: "node" } } } }
  });
  const options = await manager.runtimeOptionsFor(manager.get("runtime-ready"));
  assert.equal(options.mcpServers.corptie.command, "node");
  assert.deepEqual(resolved, []);
});

test("rejected live model switch leaves the previous selection intact", async () => {
  const manager = new ClaudeAgentManager();
  manager.start({ id: "model-switch-rejected", model: "old" });
  const session = manager.get("model-switch-rejected");
  session.query = { configure: async () => { throw new Error("rejected"); } };
  await assert.rejects(manager.switchModel(session.id, "new"), /rejected/);
  assert.equal(session.currentModel, "old");
  session.query = null;
  session.status = "failed";
  const result = await manager.switchModel(session.id, "new");
  assert.equal(result.external.currentModel, "new");
  assert.equal(result.capabilities.canSend, true);
});

test("background rejects unsupported execution policies before creating a query", async () => {
  const manager = new ClaudeAgentManager({ connect: () => { assert.fail("must not start query"); } });
  await assert.rejects(manager.runBackgroundPrompt({ executionPolicy: "unknown" }), { code: "CAPABILITY_UNSUPPORTED" });
  await assert.rejects(manager.runBackgroundPrompt({ executionPolicy: "no-tools", permissionProfile: "workspace-write" }), {
    code: "CAPABILITY_UNSUPPORTED"
  });
});

test("Claude preserves a recovery handoff alongside ordinary system instructions", () => {
  const manager = new ClaudeAgentManager();
  manager.start({
    id: "claude-recovery-context",
    runtimeOptions: {
      systemPrompt: { type: "preset", preset: "claude_code", append: "Agent instructions" }
    },
    recoveryContext: "STRUCTURED_RECOVERY_HANDOFF"
  });
  assert.equal(
    manager.get("claude-recovery-context").runtimeOptions.systemPrompt.append,
    "Agent instructions\n\nSTRUCTURED_RECOVERY_HANDOFF"
  );
});

test("Claude disconnect releases the live Query but keeps the persisted Session resumable", async () => {
  const manager = new ClaudeAgentManager();
  manager.start({ id: "claude-archived" });
  let closed = false;
  manager.get("claude-archived").query = { close: async () => { closed = true; } };

  assert.deepEqual(await manager.disconnect("claude-archived"), { status: "disconnected" });
  assert.equal(closed, true);
  assert.equal(manager.get("claude-archived"), null);
});

test("Claude reconnect restores Corptie-owned history without importing the SDK transcript", async () => {
  const selectedChoice = {
    id: "choice-restored",
    turnId: "claude-restored-choice:turn:1",
    turnStatus: "complete",
    type: "choice",
    title: "Claude question",
    text: "Deploy now?",
    status: "selected",
    createdAt: "2026-08-09T10:01:00.000Z",
    options: [{ id: "yes", label: "Yes", selected: true }]
  };
  const storedSession = {
    id: "claude-restored-choice",
    title: "Claude restored choice",
    agent: "Claude Code",
    status: "complete",
    createdAt: "2026-08-09T10:00:00.000Z",
    updatedAt: "2026-08-09T10:02:00.000Z",
    external: {
      provider: "claude-sdk",
      agentSessionId: "sdk-restored-choice",
      cwd: "/tmp/project"
    },
    rawStatus: {}
  };
  const store = {
    getSession: () => storedSession,
    getItems: () => [selectedChoice],
    upsertSession: () => {}
  };
  const manager = new ClaudeAgentManager({ store });
  await manager.reconnect("claude-restored-choice", { startQuery: false });

  const restored = manager.detail("claude-restored-choice").items;
  assert.deepEqual(restored.map((item) => item.id), ["choice-restored"]);
  assert.equal(restored[0].status, "selected");
  assert.equal(restored[0].options[0].selected, true);
});

test("Claude reconnect does not mistake superseded Provider history for a missing Claude identity", async () => {
  const storedSession = {
    id: "shared-logical-session",
    title: "Switched Session",
    agent: "Claude Code",
    status: "complete",
    createdAt: "2026-09-21T01:00:00.000Z",
    updatedAt: "2026-09-21T01:01:00.000Z",
    external: { provider: "claude-sdk", agentSessionId: null, cwd: "/tmp/project" },
    rawStatus: {}
  };
  const manager = new ClaudeAgentManager({
    store: {
      getSession: () => storedSession,
      getItems: () => [{
        id: "codex-history",
        type: "userMessage",
        text: "Message sent before switching Providers",
        bindingId: "binding:codex"
      }],
      getLogicalSessionByLegacySessionId: () => ({
        logicalSessionId: "logical:shared",
        activeBinding: { bindingId: "binding:claude", providerId: "claude-sdk" }
      }),
      hasSessionTurnForBinding: () => false,
      upsertSession: () => {}
    }
  });

  await manager.reconnect("shared-logical-session", { startQuery: false });

  assert.equal(manager.get("shared-logical-session").agentSessionId, null);
  assert.equal(manager.get("shared-logical-session").phase, "ready");
});

test("Claude reconnect resolves a switched binding whose Provider id differs from the public Session id", async () => {
  const storedSession = {
    id: "codex:public-session",
    title: "Switched Session",
    agent: "Claude Code",
    status: "complete",
    createdAt: "2026-09-21T01:00:00.000Z",
    updatedAt: "2026-09-21T01:01:00.000Z",
    external: { provider: "claude-sdk", agentSessionId: null, cwd: "/tmp/project" },
    rawStatus: {}
  };
  const manager = new ClaudeAgentManager({
    store: {
      getSession: (id) => id === storedSession.id ? storedSession : null,
      getLogicalSessionByProviderSessionId: (providerId, providerSessionId) => {
        assert.equal(providerId, "claude-sdk");
        assert.equal(providerSessionId, "claude:provider-session");
        return { logicalSessionId: "logical:shared", legacySessionId: storedSession.id };
      },
      getLogicalSessionByLegacySessionId: () => ({
        logicalSessionId: "logical:shared",
        activeBinding: { bindingId: "binding:claude", providerId: "claude-sdk" }
      }),
      hasSessionTurnForBinding: () => false,
      getItems: () => [],
      upsertSession: () => {}
    }
  });

  await manager.reconnect("claude:provider-session", { startQuery: false });

  assert.equal(manager.get("claude:provider-session").agentSessionId, null);
  assert.equal(manager.get("claude:provider-session").phase, "ready");
});

test("Claude reconnect clears a stale running state left by a backend restart", async () => {
  const storedSession = {
    id: "claude-stale-running",
    title: "Claude stale running",
    agent: "Claude Code",
    status: "running",
    createdAt: "2026-08-09T10:00:00.000Z",
    updatedAt: "2026-08-09T10:01:00.000Z",
    external: { provider: "claude-sdk", agentSessionId: "sdk-stale", cwd: "/tmp/project" },
    rawStatus: {}
  };
  const manager = new ClaudeAgentManager({
    store: {
      getSession: () => storedSession,
      getItems: () => [],
      upsertSession: () => {}
    }
  });
  await manager.reconnect("claude-stale-running", { startQuery: false });

  assert.equal(manager.detail("claude-stale-running").status, "complete");
  assert.equal(manager.get("claude-stale-running").turnState, "idle");
});
test("Claude reconnect preserves an active Turn and rejects changed runtime options", async () => {
  let queryCalls = 0;
  let closed = false;
  const manager = new ClaudeAgentManager({
    connect: () => { queryCalls += 1; throw new Error("Must preserve the active Query"); }
  });
  const runtimeOptions = { mcpServers: { corptie: { type: "stdio", command: "node" } } };
  manager.start({ id: "claude-active-runtime", runtimeOptions });
  const session = manager.get("claude-active-runtime");
  const activeQuery = { close() { closed = true; } };
  const activeQueryTask = Promise.resolve();
  const previousRuntimeOptions = session.runtimeOptions;
  session.query = activeQuery;
  session.queryTask = activeQueryTask;
  session.turnState = "running";
  session.currentTurnId = "claude-active-runtime:turn:1";
  session.status = "running";
  session.phase = "working";

  await manager.reconnect(session.id, { runtimeOptions: structuredClone(runtimeOptions) });
  await assert.rejects(manager.reconnect(session.id, {
    runtimeOptions: { mcpServers: { corptie: { type: "stdio", command: "replacement" } } }
  }), { code: "PROVIDER_TOOL_REFRESH_DURING_TURN" });

  assert.equal(queryCalls, 0);
  assert.equal(closed, false);
  assert.equal(session.query, activeQuery);
  assert.equal(session.queryTask, activeQueryTask);
  assert.equal(session.runtimeOptions, previousRuntimeOptions);
  assert.equal(session.turnState, "running");
  assert.equal(session.currentTurnId, "claude-active-runtime:turn:1");
  assert.equal(session.status, "running");
  assert.equal(session.phase, "working");
});

test("reading a persisted Claude session restores history without starting a Query", async () => {
  const manager = new ClaudeAgentManager();
  let reconnectOptions = null;
  manager.reconnect = async (id, options) => {
    reconnectOptions = options;
    return manager.start({
      id,
      cwd: "/tmp/restored",
      items: [{ id: "history", type: "userMessage", text: "Restored" }]
    });
  };

  const detail = await manager.read("claude-persisted");

  assert.deepEqual(reconnectOptions, { startQuery: false });
  assert.equal(detail.items.length, 1);
  assert.equal(detail.items[0].text, "Restored");
  assert.equal(manager.get("claude-persisted").query, null);
});

test("Claude interrupt repairs a stale running session without an active Query", async () => {
  const manager = new ClaudeAgentManager();
  manager.start({ id: "claude-interrupt-stale", cwd: "/tmp", prompt: "" });
  const session = manager.get("claude-interrupt-stale");
  session.status = "running";
  session.turnState = "running";
  session.query = null;
  session.queryTask = null;

  const summary = await manager.interrupt("claude-interrupt-stale");

  assert.equal(summary.status, "complete");
  assert.equal(summary.capabilities.canInterrupt, false);
  assert.equal(session.turnState, "idle");
  assert.equal(session.interruptRequested, false);
});

test("Claude interrupt reports a coded error when the provider session is gone", async () => {
  const manager = new ClaudeAgentManager();
  await assert.rejects(
    () => manager.interrupt("claude-missing-session"),
    (error) => {
      // A dead provider process must be settleable by the interrupt boundary,
      // so the missing session surfaces a code instead of an opaque Error.
      assert.equal(error.code, "PROVIDER_SESSION_UNAVAILABLE");
      assert.equal(error.providerSessionId, "claude-missing-session");
      return true;
    }
  );
});

test("Claude interrupt reports PROVIDER_TURN_NOT_ACTIVE for an idle session", async () => {
  const manager = new ClaudeAgentManager();
  manager.start({ id: "claude-idle-session", cwd: "/tmp", prompt: "" });
  const session = manager.get("claude-idle-session");
  session.status = "complete";
  session.turnState = "idle";
  session.query = null;
  await assert.rejects(
    () => manager.interrupt("claude-idle-session"),
    (error) => {
      assert.equal(error.code, "PROVIDER_TURN_NOT_ACTIVE");
      assert.equal(error.providerSessionId, "claude-idle-session");
      return true;
    }
  );
});

test("Claude clear forgets the SDK context while preserving the Corptie session", async () => {
  const manager = new ClaudeAgentManager();
  const original = manager.start({
    id: "claude-clear",
    title: "Keep this title",
    cwd: "/tmp/project",
    model: "claude-sonnet",
    agentSessionId: "sdk-session-old",
    items: [{ id: "old", type: "agentMessage", text: "Old context" }]
  });
  const session = manager.get("claude-clear");
  let closed = false;
  session.query = { close: async () => { closed = true; } };
  session.queryTask = Promise.resolve();

  const cleared = await manager.clear("claude-clear");

  assert.equal(closed, true);
  assert.equal(cleared.id, original.id);
  assert.equal(cleared.title, "Keep this title");
  assert.equal(cleared.external.cwd, "/tmp/project");
  assert.equal(cleared.external.currentModel, "claude-sonnet");
  assert.equal(cleared.external.agentSessionId, null);
  assert.deepEqual(manager.detail("claude-clear").items, []);
  assert.equal(session.nextItemSeq, 1);
  assert.equal(session.nextTurnSeq, 1);
});

test("Claude reasoning effort applies through the live Query and persists on the Session", async () => {
  const manager = new ClaudeAgentManager();
  manager.start({ id: "claude-reasoning", cwd: "/tmp/project" });
  const session = manager.get("claude-reasoning");
  const applied = [];
  session.query = {
    configure: async (category, value) => { applied.push({ category, value }); }
  };

  const updated = await manager.switchReasoning("claude-reasoning", "HIGH");

  assert.deepEqual(applied, [{ category: "thought_level", value: "high" }]);
  assert.equal(session.currentReasoningLevel, "high");
  assert.equal(updated.external.currentReasoningLevel, "high");
  assert.equal(updated.capabilities.canSwitchReasoning, true);
  // Configuration changes are Session state, not Timeline messages. No Provider
  // writes a card for them, so none of them can drift apart.
  assert.equal(session.items.length, 0);
});

test("Claude rejects unsupported reasoning levels and applies busy selections at the next prompt", async () => {
  const manager = new ClaudeAgentManager();
  manager.start({ id: "claude-reasoning-guard", cwd: "/tmp/project", reasoningLevel: "not-a-level" });
  assert.equal(manager.get("claude-reasoning-guard").currentReasoningLevel, null);

  await assert.rejects(
    () => manager.switchReasoning("claude-reasoning-guard", "off"),
    /Unsupported Claude reasoning level/
  );

  const session = manager.get("claude-reasoning-guard");
  const calls = [];
  session.query = {
    configure: async (category, value) => calls.push([category, value]),
    prompt: async () => { calls.push(["prompt"]); return { stopReason: "end_turn" }; }
  };
  session.turnState = "running";
  await assert.rejects(manager.send(session.id, "next"), { code: "SESSION_BUSY", dispatchState: "not_sent" });
  await manager.switchModel(session.id, "selected");
  await manager.switchReasoning(session.id, "medium");
  await manager.switchReasoning(session.id, "high");
  assert.deepEqual(calls, []);
  session.turnState = "idle";
  await manager.send(session.id, "continue");
  assert.deepEqual(calls, [["model", "selected"], ["thought_level", "high"], ["prompt"]]);
});

test("Claude reasoning switch restores a persisted Session before applying the level", async () => {
  const manager = new ClaudeAgentManager();
  let restored = false;
  manager.reconnect = async (id) => {
    restored = true;
    return manager.start({ id, cwd: "/tmp/restored", prompt: "" });
  };

  const updated = await manager.switchReasoning("claude-restored-reasoning", "low");

  assert.equal(restored, true);
  assert.equal(updated.external.cwd, "/tmp/restored");
  assert.equal(updated.external.currentReasoningLevel, "low");
});

test("Claude permissions can change after session creation and reconfigure the next Query", async () => {
  const manager = new ClaudeAgentManager();
  manager.start({
    id: "claude-permissions",
    cwd: "/tmp/project",
    sandbox: "workspace-write",
    approvalPolicy: "on-request",
    agentSessionId: "sdk-session-existing"
  });
  const session = manager.get("claude-permissions");
  let closed = false;
  session.query = { close: async () => { closed = true; } };
  session.queryTask = Promise.resolve();

  const updated = await manager.updatePermissions("claude-permissions", {
    sandbox: "danger-full-access",
    approvalPolicy: "never"
  });

  assert.equal(closed, true);
  assert.equal(session.query, null);
  assert.equal(session.agentSessionId, "sdk-session-existing");
  assert.equal(session.permissionMode, "bypassPermissions");
  assert.equal(updated.external.sandbox, "danger-full-access");
  assert.equal(updated.external.approvalPolicy, "never");
});

test("a rejected permission edit preserves Claude's pending approval and next-turn settings", async () => {
  const manager = new ClaudeAgentManager();
  manager.start({ id: "pending-change", cwd: "/tmp/project", sandbox: "workspace-write", approvalPolicy: "on-request" });
  const session = manager.get("pending-change");
  session.turnState = "running";
  const query = session.query = { close: () => assert.fail("must not close the active query") };
  const change = { sandbox: "danger-full-access", approvalPolicy: "never" };
  await assert.rejects(manager.updatePermissions(session.id, change, async value => {
    assert.equal(value.permissionMode, "bypassPermissions");
    throw Object.assign(new Error("conflict"), { code: "SESSION_BINDING_CHANGED" });
  }), { code: "SESSION_BINDING_CHANGED" });
  assert.equal(session.sandbox, "workspace-write");
  assert.equal(session.approvalPolicy, "on-request");
  assert.equal(session.query, query);
  await manager.updatePermissions(session.id, change, async () => {});
  assert.equal(session.refreshPermissionsOnSend, true);
  assert.equal(session.query, query);
});

test("Claude operations restore a persisted session before changing permissions", async () => {
  const manager = new ClaudeAgentManager();
  let restored = false;
  manager.reconnect = async (id) => {
    restored = true;
    return manager.start({ id, cwd: "/tmp/restored", prompt: "" });
  };

  const updated = await manager.updatePermissions("claude-restored", {
    sandbox: "read-only",
    approvalPolicy: "on-request"
  });

  assert.equal(restored, true);
  assert.equal(updated.external.cwd, "/tmp/restored");
  assert.equal(updated.external.sandbox, "read-only");
});

test("a delegated Session receives its workspace roots and ordinary tools at startup", () => {
  const manager = new ClaudeAgentManager({connect:() => assert.fail("no initial prompt")});
  manager.start({id:"delegated",runtimeWorkspaceRoots:["/tmp/parent","/tmp/child"],toolHost:{providerAttachment:{tools:["Read","Edit"]}}});
  const runtime = manager.get("delegated").runtimeOptions;
  assert.deepEqual(runtime.additionalDirectories,["/tmp/parent","/tmp/child"]);
  assert.deepEqual(runtime.tools,["Read","Edit"]);
});

import { claudeAcpConnection } from './helpers/claudeAcpConnection.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));
const permission = { toolCall: { title: 'Read file' }, options: [
  { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
  { optionId: 'no', name: 'Reject', kind: 'reject_once' }
] };

test('ACP startup shares one connection and carries configuration without sending a prompt', async () => {
  const peer = claudeAcpConnection();
  const manager = new ClaudeAgentManager({ connect: peer.connect, executable: () => '/bin/claude',
    environment: () => ({ CLAUDE_CONFIG_DIR: '/isolated' }) });
  manager.start({ id: 'one', cwd: '/workspace', model: 'chosen', reasoningLevel: 'high',
    runtimeWorkspaceRoots: ['/workspace'], runtimeOptions: {
      tools: [], settingSources: [], mcpServers: { host: { command: 'node', args: ['host'] } },
      systemPrompt: { type: 'preset', preset: 'claude_code', append: 'instructions' }
    } });
  const session = manager.get('one');
  const [first, second] = await Promise.all([manager.ensureQueryStarted(session), manager.ensureQueryStarted(session)]);
  assert.equal(first, second);
  assert.equal(peer.connections.length, 1);
  assert.deepEqual(peer.connections[0].options.env, { CLAUDE_CONFIG_DIR: '/isolated' });
  assert.equal(peer.connections[0].options.executable, '/bin/claude');
  const setup = peer.calls.find(call => call.method === 'session/new').params;
  assert.deepEqual(setup.additionalDirectories, ['/workspace']);
  assert.equal(setup.mcpServers[0].name, 'host');
  assert.deepEqual(setup._meta.claudeCode.options.tools, []);
  assert.equal(setup.systemPrompt.content[0].text, 'instructions');
  assert.equal(peer.calls.some(call => call.method === 'session/prompt'), false);
  await manager.close();
});

test('ACP send preserves context, delivery identity, incremental text and final answer', async () => {
  const settled = [];
  const peer = claudeAcpConnection({ prompt: async ({ emit }) => {
    emit({ sessionUpdate: 'agent_message_chunk', messageId: 'first', content: { type: 'text', text: 'Inspecting' } });
    emit({ sessionUpdate: 'tool_call', toolCallId: 'read', title: 'Read', status: 'in_progress' });
    emit({ sessionUpdate: 'tool_call_update', toolCallId: 'read', status: 'completed' });
    emit({ sessionUpdate: 'agent_message_chunk', messageId: 'last', content: { type: 'text', text: 'Do' } });
    emit({ sessionUpdate: 'agent_message_chunk', messageId: 'last', content: { type: 'text', text: 'ne' } });
    return { stopReason: 'end_turn', usage: { totalTokens: 250, inputTokens: 180, outputTokens: 70 },
      _meta: { quota: { model_usage: { other: { input_tokens: 1000 } } } } };
  } });
  const manager = new ClaudeAgentManager({ connect: peer.connect, onTurnSettled: event => settled.push(event) });
  manager.start({ id: 'one' });
  const receipt = await manager.send('one', 'visible', { contextPrompt: 'private context' });
  await manager.get('one').queryTask; await tick();
  assert.equal(peer.calls.find(call => call.method === 'session/prompt').params._meta.corptie.turnId, receipt.turnId);
  const prompt = peer.calls.find(call => call.method === 'session/prompt').params.prompt;
  assert.match(prompt.at(-1).text, /private context/);
  const items = manager.get('one').items;
  assert.equal(items.find(item => item.type === 'userMessage').text, 'visible');
  assert.deepEqual(items.filter(item => item.type === 'agentMessage').map(item => [item.text, item.presentationRole]),
    [['Inspecting', 'commentary'], ['Done', 'final_answer']]);
  assert.equal(JSON.parse(items.at(-1).rawMetadataJSON).forkPoint.messageId, 'last');
  assert.equal(settled.length, 1);
  assert.equal(settled[0].status, 'completed');
  assert.deepEqual(settled[0].turnUsage, { total: 250, input: 180, output: 70, read: null, write: null, thought: null });
  await manager.close();
});

for (const selection of ['yes', 'no', 'cancel']) {
  test(`ACP permission ${selection} returns the exact protocol outcome`, async () => {
    const manager = new ClaudeAgentManager(); manager.start({ id: 'one' });
    const session = manager.get('one'); session.turnState = 'running';
    const controller = new AbortController();
    const pending = manager.requestAcpPermission(session, permission, controller.signal);
    assert.equal(session.turnState, 'requires_action');
    if (selection === 'cancel') controller.abort();
    else manager.respondToChoice('one', { choiceId: session.pendingChoice.id, optionId: selection });
    assert.deepEqual(await pending, { outcome: selection === 'cancel'
      ? { outcome: 'cancelled' } : { outcome: 'selected', optionId: selection } });
    assert.equal(session.pendingChoices.size, 0);
  });
}

test('a next-turn permission change cannot resolve an outstanding ACP request', async () => {
  const manager = new ClaudeAgentManager(); manager.start({ id: 'one' });
  const session = manager.get('one'); session.turnState = 'running';
  const pending = manager.requestAcpPermission(session, permission);
  const choiceId = session.pendingChoice.id;
  await manager.updatePermissions('one', { sandbox: 'danger-full-access', approvalPolicy: 'never' });
  assert.equal(session.pendingChoices.size, 1);
  assert.equal(session.turnState, 'requires_action');
  manager.respondToChoice('one', { choiceId, optionId: 'no' });
  assert.deepEqual(await pending, { outcome: { outcome: 'selected', optionId: 'no' } });
  await manager.close();
});

test('upgrade cancels pending Claude permissions without stopping other running sessions', async t => {
  const settled = [];
  const peer = claudeAcpConnection({ prompt: ({ record }) => new Promise(resolve => { record.finish = resolve; }) });
  const manager = new ClaudeAgentManager({ connect: peer.connect, onTurnSettled: event => settled.push(event) });
  t.after(() => manager.close());
  for (const id of ['running', 'waiting']) {
    manager.start({ id });
    await manager.send(id, 'hello');
  }
  await tick();
  const running = manager.get('running');
  const accepted = manager.requestAcpPermission(running, permission);
  manager.respondToChoice('running', { choiceId: running.pendingChoice.id, optionId: 'yes' });
  await accepted;
  const waiting = manager.get('waiting');
  const pending = manager.requestAcpPermission(waiting, permission);
  const stops = manager.interruptApprovalTurns();
  assert.equal(stops.length, 1);
  assert.equal(waiting.pendingChoices.size, 0);
  assert.deepEqual(await pending, { outcome: { outcome: 'cancelled' } });
  await Promise.all(stops);
  await tick();
  assert.equal(manager.interruptApprovalTurns().length, 0);
  assert.deepEqual(settled.map(event => [event.turnId, event.status]), [[waiting.currentTurnId, 'cancelled']]);
  assert.equal(peer.connections[0].closed, false);
  peer.connections[0].finish({ stopReason: 'end_turn' });
  await running.queryTask;
});

test('ACP interrupt closes the connection and the next send resumes the same native session', async () => {
  let count = 0;
  const peer = claudeAcpConnection({ prompt: ({ record }) => ++count === 1
    ? new Promise(resolve => { record.finish = resolve; }) : { stopReason: 'end_turn' } });
  const manager = new ClaudeAgentManager({ connect: peer.connect }); manager.start({ id: 'one' });
  await manager.send('one', 'first'); await tick();
  await manager.interrupt('one');
  assert.equal(peer.connections[0].closed, true);
  assert.equal(manager.get('one').turnState, 'idle');
  await manager.send('one', 'next'); await manager.get('one').queryTask;
  assert.equal(peer.calls.find(call => call.method === 'session/resume').params.sessionId, 'native');
  assert.equal(manager.get('one').status, 'complete');
  await manager.close();
});

test('ACP failure settles once without duplicate error text and permits a later turn', async () => {
  let count = 0; const events = [];
  const peer = claudeAcpConnection({ prompt: () => { if (++count === 1) throw new Error('socket closed'); return { stopReason: 'end_turn' }; } });
  const manager = new ClaudeAgentManager({ connect: peer.connect, onTurnSettled: e => events.push(e) });
  manager.start({ id: 'one' }); await manager.send('one', 'first'); await manager.get('one').queryTask; await tick();
  assert.equal(events.length, 1); assert.equal(events[0].status, 'failed');
  assert.equal(manager.get('one').items.filter(item => item.type === 'error').length, 0);
  await manager.send('one', 'retry'); await manager.get('one').queryTask;
  assert.equal(manager.get('one').status, 'complete'); await manager.close();
});

test('ACP fork uses the message point without dispatching a turn', async () => {
  const peer = claudeAcpConnection(); const manager = new ClaudeAgentManager({ connect: peer.connect });
  manager.start({ id: 'source', cwd: '/source', agentSessionId: 'native' });
  await manager.fork({ id: 'child', cwd: '/child' }, { forkSource: {
    reference: { providerSessionId: 'source' }, point: { providerMessageId: 'message' }
  } });
  const call = peer.calls.find(call => call.method === 'session/fork');
  assert.equal(call.params._meta.jetbrains.air.fork.messageId, 'message');
  assert.equal(manager.get('child').agentSessionId, 'native-fork');
  assert.equal(peer.calls.some(call => call.method === 'session/prompt'), false);
  assert.equal(peer.connections[0].closed, true);
});

test('ACP MCP refresh reuses identical options and closes before replacement', async () => {
  const peer = claudeAcpConnection(); const manager = new ClaudeAgentManager({ connect: peer.connect });
  const runtimeOptions = { mcpServers: { host: { command: 'old' } } };
  manager.start({ id: 'one', runtimeOptions }); await manager.ensureQueryStarted(manager.get('one'));
  await manager.reconnect('one', { runtimeOptions }); assert.equal(peer.connections.length, 1);
  await manager.reconnect('one', { runtimeOptions: { mcpServers: { host: { command: 'new' } } } });
  assert.equal(peer.connections.length, 2); assert.equal(peer.connections[0].closed, true);
  assert.equal(peer.calls.find(call => call.method === 'session/resume').params.mcpServers[0].command, 'new');
  await manager.close();
});

test('ACP background no-tools excludes inherited tools and closes its temporary connection', async () => {
  const peer = claudeAcpConnection(); const manager = new ClaudeAgentManager({ connect: peer.connect });
  assert.deepEqual(await manager.runBackgroundPrompt({ executionPolicy: 'no-tools', prompt: 'hello' }), { text: 'Done' });
  const setup = peer.calls.find(call => call.method === 'session/new').params;
  assert.deepEqual(setup.mcpServers, []);
  const options = setup._meta.claudeCode.options;
  assert.deepEqual(options.tools, []); assert.deepEqual(options.plugins, []);
  assert.deepEqual(options.settingSources, []); assert.equal(options.persistSession, false);
  assert.equal(peer.connections[0].closed, true);
});
