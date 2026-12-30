import { waitForProviderAcknowledgement } from "../src/application/providerDispatchDeadline.mjs";
import { mapCodexProviderNotification } from "../src/application/providerEventEnvelope.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexProviderRuntime } from "../src/agent-provider/bootstrap/codexProviderRuntime.mjs";
import { createProviderRuntimeRegistryComposition } from "../src/agent-provider/bootstrap/providerRuntimeRegistryComposition.mjs";
import { createTurnExecutionProbe } from "../src/application/turnExecutionProbeComposition.mjs";
import { createCodexSessionCommands } from "../src/adapters/codexSessionCommands.mjs";
import { normalizeStoredItem } from "../src/store/storedTimelinePresentation.mjs";
import { publicToolExecution } from "../src/utils/toolExecutionProjection.mjs";

function fixture(request, events = []) {
  const calls = [];
  const connections = [];
  const runtime = new CodexProviderRuntime({
    executionAuthentication: async () => ({ type: "apiKey", apiKey: "fixture" }),
    env: () => ({ CODEX_HOME: "/execution" }), storageEnvironment: () => ({ CODEX_HOME: "/owner" }),
    onNotification: event => events.push(event),
    connect: async options => {
      const connection = { options, closed: false, close() { connection.closed = true; },
        handshake: { agentCapabilities: { sessionCapabilities: { resume: {}, fork: {}, systemPrompt: {}, additionalDirectories: {} } },
          _meta: { jetbrains: { air: { capabilities: ["sessionBatchGet"] } } } },
        agent: {
          request: async (method, input) => {
            calls.push([method, input]);
            return await request?.(method, input, options) ?? (method === "session/new" ? { sessionId: "session" } : {});
          },
          notify: async (method, input) => calls.push([method, input])
        } };
      connections.push(connection);
      return connection;
    }
  });
  return { runtime, calls, connections, events };
}

test("Codex uses ACP setup, account isolation, scoped MCP, mode, and exact fork message", async () => {
  const f = fixture(method => method === "session/fork" ? { sessionId: "branch" } : undefined);
  await f.runtime.startThread({ cwd: "/work", sandbox: "danger-full-access", runtimeWorkspaceRoots: ["/work", "/extra"],
    config: { mcp_servers: { corptie: { command: "node", args: ["mcp"], env: { SCOPE: "binding" } } } },
    developerInstructions: "Agent context" });
  assert.equal(f.connections[0].options.env.CODEX_HOME, "/owner");
  assert.deepEqual(await f.connections[0].options.executionAuthentication(), { type: "apiKey", apiKey: "fixture" });
  assert.equal(f.connections[0].options.env.CODEX_SQLITE_HOME, "/owner");
  assert.deepEqual(f.calls[0][1].mcpServers[0].env, [{ name: "SCOPE", value: "binding" }]);
  assert.deepEqual(f.calls[0][1].additionalDirectories, ["/extra"]);
  assert.equal(f.calls[1][1].modeId, "agent-full-access");
  await f.runtime.forkThread("session", { cwd: "/fork", forkMessageId: "message" });
  assert.equal(f.calls.at(-1)[1]._meta.jetbrains.air.fork.messageId, "message");
  await f.runtime.close();
  assert.ok(f.connections.every(c => c.closed));
});

test("terminal chunks stay with their command and only the redacted final preview is published", async t => {
  const prompt = Promise.withResolvers();
  const f = fixture(method => method === "session/prompt" ? prompt.promise : undefined);
  t.after(async () => { prompt.resolve({stopReason:"end_turn"}); await f.runtime.close(); });
  await f.runtime.startThread({cwd:"/work"});
  const pending = f.runtime.startTurn("session", "run");
  await new Promise(resolve => setImmediate(resolve));
  const options = f.connections[0].options;
  assert.equal(options.clientCapabilities._meta.terminal_output_delta, true);
  const notify = (id, update) => options.onUpdate({sessionId:"session",update:{
    sessionUpdate:"tool_call_update", toolCallId:id, ...update
  }});
  const start = (id, command, search = false) => notify(id, { sessionUpdate:"tool_call", kind:search ? "search":"execute",
    status:"in_progress", title:command, rawInput:{command}, content:search ? [] : [{type:"terminal", terminalId:id}] });
  const chunk = (id, data, terminal_id=id) => notify(id, {_meta:{terminal_output_delta:{terminal_id,data}}});
  const end = (id, code, data) => notify(id, {status:code ? "failed" : "completed", _meta:{
    ...(data && {terminal_output_delta:{terminal_id:id,data}}),terminal_exit:{terminal_id:id,exit_code:code}
  }});
  const result = id => publicToolExecution(normalizeStoredItem(f.runtime.liveItemForThread("session", id)).toolExecution);
  start("exec-a","git status");
  await pending;
  start("exec-b","echo hi");
  const initial = f.events.length;
  chunk("exec-a","token password=");
  chunk("exec-b","你好");
  chunk("exec-a","wrong command","exec-b");
  chunk("exec-a","do-not-log\n");
  assert.equal(f.events.length, initial);
  end("exec-b",0,"\n");
  end("exec-a",128,"fatal: not a git repository\n");
  assert.equal(f.events.length,initial+2);
  assert.equal(result("exec-a").exitCode,128);
  assert.equal(result("exec-a").status,"failed");
  assert.equal(result("exec-a").result,"token password=[REDACTED]\nfatal: not a git repository\n");
  assert.doesNotMatch(JSON.stringify(f.events),/do-not-log|wrong command/);
  assert.equal(result("exec-b").result,"你好\n");
  assert.equal(result("exec-b").exitCode,0);
  start("exec-empty","true");
  end("exec-empty",0);
  assert.equal(result("exec-empty").result,null);
  start("exec-long","make");
  for (let i=0; i<100; i++) chunk("exec-long","日志".repeat(500)+"\n");
  end("exec-long",2,"编译失败\n");
  assert.match(result("exec-long").result,/…[\s\S]*编译失败/);
  assert.ok(result("exec-long").result.length<=2000);
  chunk("exec-long","late");
  assert.equal(f.runtime.sessions.get("session").commandOutput.size,0);
  for (const [id,cmd,code,text,empty] of [
    ["miss","rg -n missing Sources",1,"",true],["hit","grep hello target",0,"hello",false],
    ["denied","rg hello private",2,"permission denied",false],["missing-output","rg test file",1,null,false],
    ["compound","rg nothere; false",1,"",false],["unsupported","git diff",1,"",false]
  ]) {
    start(id,cmd,true);
    notify(id,{status:code ? "failed":"completed", rawOutput:{exit_code:code,output:text}});
    assert.equal(result(id).status,code && !empty ? "failed":"completed");
    assert.equal(result(id).exitCode,code);
    assert.equal(result(id).commandOutcome,empty ? "no_matches":undefined);
    assert.equal(result(id).result,text || null);
  }
  start("exec-multi","echo ok; rg nothere");
  end("exec-multi",1,"ok\n");
  assert.equal(result("exec-multi").status,"failed");
  assert.equal(result("exec-multi").result,"ok\n");
  const historical = f.runtime.liveItemForThread("session","exec-a");
  const raw = JSON.parse(historical.rawMetadataJSON);
  raw.payload.aggregatedOutput = raw.payload.result = raw.toolExecution.result = historical.id;
  delete raw.toolExecution.exitCode;
  const row = { ...historical, rawMetadataJSON:JSON.stringify(raw), text:"$ git status\n\nexec-a" };
  const old = normalizeStoredItem(row);
  assert.equal(old.text,"$ git status");
  assert.equal(publicToolExecution(old.toolExecution).commandOutcome,"output_not_recorded");
  assert.equal(old.toolExecution.result,null);
  assert.equal(old.status,"failed");
  assert.equal(normalizeStoredItem({...row,id:"exec-other"}).toolExecution.result,"exec-a");
});

test("Codex prompt lifecycle carries final text, plan snapshots and exact approval choices", async () => {
  const prompt = Promise.withResolvers();
  const f = fixture(method => method === "session/prompt" ? prompt.promise : undefined);
  await f.runtime.startThread({ cwd: "/work" });
  const pending = f.runtime.startTurn("session", "hello");
  await new Promise(resolve => setImmediate(resolve));
  const options = f.connections[0].options;
  const update = payload => options.onUpdate({ sessionId: "session", update: payload });
  update({ sessionUpdate: "agent_message_chunk", messageId: "progress", content: { type: "text", text: "working" },
    _meta: { jetbrains: { air: { phase: "commentary" } } } });
  update({ sessionUpdate: "agent_message_chunk", messageId: "m", content: { type: "text", text: "hello" } });
  const { turn } = await pending;
  const done = f.runtime.sessions.get("session").turn.done;
  update({ sessionUpdate: "plan", entries: [{ content: "Review", status: "in_progress" }] });
  const response = options.onPermission({ params: { sessionId: "session", toolCall: { title: "Read" },
    options: [{ optionId: "once", kind: "allow_once", name: "Allow once" }] } });
  const item = f.events.at(-1).params.item;
  assert.throws(() => f.runtime.respondToApproval("session", { itemId: "stale", approved: true }));
  f.runtime.respondToApproval("session", { itemId: item.id, optionId: "once", approved: true });
  assert.deepEqual(await response, { outcome: { outcome: "selected", optionId: "once" } });
  await f.runtime.interruptTurn("session", turn.id);
  assert.equal(f.calls.at(-1)[0], "session/cancel");
  prompt.resolve({ stopReason: "end_turn", usage: { totalTokens: 600, inputTokens: 120,
    outputTokens: 100, cachedReadTokens: 300, cachedWriteTokens: 80, thoughtTokens: 40 } });
  await done;
  assert.equal(f.events.at(-1).params.turn.status, "completed");
  assert.deepEqual(f.events.at(-1).params.turnUsage, {
    total: 600, input: 500, output: 100, read: 300, write: 80, thought: 40
  });
  assert.equal(f.runtime.liveItemForThread("session", "m").text, "hello");
  const probe = await f.runtime.probeTurnExecution("session", turn.id, []);
  assert.equal(probe.terminalStatus, "completed");
  assert.deepEqual(probe.recoveredItems.map(item => [item.id, item.text, item.turnId]), [["m", "hello", turn.id]]);
  await assert.rejects(f.runtime.probeTurnExecution("session", turn.id, [{ id: "other" }]),
    { code: "FINAL_ANSWER_RECOVERY_PENDING" });
  assert.equal(f.calls.filter(([method]) => method === "session/prompt").length, 1);
  assert.ok(f.events.some(e => e.method === "turn/plan/updated"));
  await f.runtime.close();
});

function sessionIndex(state, sessionId = "session") {
  return { sessions: [{ sessionId, _meta: { jetbrains: { air: { state } } } }] };
}

test("stop after restart verifies the original Codex attachment without sending a prompt or blind cancel", async t => {
  const f = fixture(method => method === "_session/batch_get" ? sessionIndex("idle") : undefined);
  t.after(() => f.runtime.close());
  const binding = { bindingId: "binding", providerSessionId: "session", routingVersion: 1, boundCwd: "/work" };
  const reference = { ...binding, sessionId: "stored", logicalSessionId: "logical", turnId: "old" };
  const { interruptCodexProviderSession } = createCodexSessionCommands({ codexRuntime: f.runtime,
    store: { getLogicalSession: () => ({ activeBinding: binding }) } });
  const stop = (userStop = true) => interruptCodexProviderSession(reference, { userStop, expectedExecution: reference });
  await assert.rejects(stop(false), { code: "PROVIDER_SESSION_NOT_ATTACHED" });
  binding.routingVersion++;
  await assert.rejects(stop(), { code: "SESSION_BINDING_CHANGED" });
  assert.equal(f.connections.length, 0);
  binding.routingVersion--;
  await assert.rejects(stop(), { code: "PROVIDER_TURN_NOT_ACTIVE", turnId: "old", providerSessionId: "session" });
  assert.deepEqual(f.calls.map(([method]) => method), ["session/resume", "_session/batch_get"]);
  assert.deepEqual(f.calls.at(-1)[1], { sessionIds: ["session"] });
});

test("automatic recovery requires a native receipt and two idle reads on the resumed session", async t => {
  const f = fixture(method => method === "_session/batch_get" ? sessionIndex("idle") : undefined);
  t.after(() => f.runtime.close());
  const registry = createProviderRuntimeRegistryComposition(new Proxy({
    claudeProviderRuntime: { descriptor: { id: "claude-sdk", displayName: "Claude", transport: "acp" } },
    openClackyManager: {}, codexRuntime: f.runtime
  }, { get: (target, key) => target[key] ?? (() => assert.fail(String(key))) }));
  const entry = { providerId: "codex-app-server", providerSessionId: "session", sessionId: "stored",
    logicalSessionId: "logical", bindingId: "binding", routingVersion: 1, turnId: "old" };
  const events = [], turn = {};
  const probe = createTurnExecutionProbe({ registry, now: () => new Date().toISOString(),
    store: { readProviderTurnContext: () => ({ isCurrent: true, logicalRoute: entry, turn }) },
    ingestion: { ingestObservation: (_, event) => { events.push(event); return { status: "applied", event }; } },
    onTerminal() {} });
  t.after(() => probe.close());
  probe.request(entry);
  const run = () => probe.run(probe.entries.get(probe.key(entry)));
  await run();
  assert.equal(f.connections.length, 0);
  await f.runtime.resumeThread("session", { cwd: "/work" });
  await run();
  assert.equal(f.calls.length, 1, "an idle thread cannot resolve host-owned work");
  turn.native_turn_id = "native-old";
  await run();
  assert.equal(events.length, 0);
  await run();
  assert.deepEqual(f.calls.map(([method]) => method), ["session/resume", "_session/batch_get", "_session/batch_get"]);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "turn.failed");
  assert.equal(events[0].payload.error.code, "PROVIDER_EXECUTION_OUTCOME_UNKNOWN");
  assert.equal(events[0].payload.suppressAutomaticContinuation, true);
});

test("missing, busy, failed or unrelated session reads never establish idle", async t => {
  let reply;
  const f = fixture(method => {
    if (method === "_session/batch_get") return reply();
  });
  t.after(() => f.runtime.close());
  await f.runtime.resumeThread("session", { cwd: "/work" });
  const stop = () => f.runtime.interruptTurn("session", "old");
  for (const response of [{ sessions: [] }, sessionIndex("idle", "another"), sessionIndex(undefined),
    sessionIndex("running"), sessionIndex("requires_action"), sessionIndex("reviewing"), sessionIndex("error")]) {
    reply = () => response;
    assert.equal((await f.runtime.probeTurnExecution("session", "old", [], "native")).state, "unknown");
    await assert.rejects(stop(), { code: "PROVIDER_TURN_STATE_UNKNOWN" });
  }
  reply = () => { throw new Error("transport closed"); };
  await assert.rejects(stop(), { code: "PROVIDER_TURN_STATE_UNKNOWN" });
  delete f.connections[0].handshake._meta;
  reply = () => sessionIndex("idle");
  await assert.rejects(stop(), { code: "PROVIDER_TURN_STATE_UNKNOWN" });
  assert.ok(!f.calls.some(([method]) => method === "session/cancel"));
});

test("an idle response racing a new prompt cannot settle or cancel it", async t => {
  const response = Promise.withResolvers(), prompt = Promise.withResolvers();
  const f = fixture(method => method === "_session/batch_get" ? response.promise
    : method === "session/prompt" ? prompt.promise : undefined);
  t.after(() => f.runtime.close());
  await f.runtime.resumeThread("session", { cwd: "/work" });
  const probe = f.runtime.probeTurnExecution("session", "old", [], "native");
  const stop = f.runtime.interruptTurn("session", "old");
  const pending = f.runtime.startTurn("session", "new");
  response.resolve(sessionIndex("idle"));
  assert.equal((await probe).state, "unknown");
  await assert.rejects(stop, { code: "PROVIDER_TURN_STATE_UNKNOWN" });
  await assert.rejects(f.runtime.interruptTurn("session", "old"), { code: "SESSION_INTERRUPT_TARGET_CHANGED" });
  assert.ok(!f.calls.some(([method]) => method === "session/cancel"));
  prompt.resolve({ stopReason: "end_turn" });
  await pending;
});

test("upgrade stops only a live Codex permission, once per prompt, and never approves it", async t => {
  const prompt = Promise.withResolvers();
  const f = fixture(method => method === "session/prompt" ? prompt.promise : undefined);
  t.after(() => f.runtime.close());
  const registry = createProviderRuntimeRegistryComposition(new Proxy({
    claudeProviderRuntime: { descriptor: { id: "claude-sdk", displayName: "Claude", transport: "acp" } },
    openClackyManager: {}, codexRuntime: f.runtime
  }, { get: (target, key) => target[key] ?? (() => assert.fail(String(key))) }));
  await f.runtime.startThread({ cwd: "/work" });
  const pending = f.runtime.startTurn("session", "work");
  await new Promise(resolve => setImmediate(resolve));
  const turn = f.runtime.sessions.get("session").turn;
  const options = f.connections[0].options;
  options.onUpdate({ sessionId: "session", update: { sessionUpdate: "session_info_update",
    _meta: { corptie: { turnStarted: { turnId: turn.id, nativeTurnId: "native" } } } } });
  await pending;
  const request = () => options.onPermission({ params: { sessionId: "session", toolCall: { title: "Read" },
    options: [{ optionId: "once", kind: "allow_once", name: "Allow" }] } });
  const accepted = request();
  f.runtime.respondToApproval("session", { itemId: f.events.at(-1).params.item.id, approved: true });
  await accepted;
  assert.equal(await registry.interruptApprovalTurns(), 0);
  const unrelated = new Map([
    ["form", { item: { turnId: turn.id }, submit() {} }],
    ["previous", { item: { turnId: "previous" }, finish() {} }]
  ]);
  f.runtime.serverRequestsByThread.set("session", unrelated);
  assert.equal(await registry.interruptApprovalTurns(), 0);
  f.runtime.serverRequestsByThread.delete("session");
  const permissions = [request(), request()];
  const itemId = f.events.at(-1).params.item.id;
  const stopped = registry.interruptApprovalTurns();
  assert.throws(() => f.runtime.respondToApproval("session", { itemId, approved: true }), { code: "APPROVAL_NOT_PENDING" });
  assert.equal(await stopped, 1);
  assert.equal(await registry.interruptApprovalTurns(), 0);
  for (const response of permissions) assert.deepEqual(await response, { outcome: { outcome: "cancelled" } });
  assert.equal(f.calls.filter(([method]) => method === "session/cancel").length, 1);
  prompt.resolve({ stopReason: "cancelled" });
  await turn.done;
  assert.equal(f.events.at(-1).params.turn.status, "interrupted");
});

test("child replacement cancels only commands still active on the exact native turn", async () => {
  const prompt = Promise.withResolvers();
  const f = fixture(method => method === "session/prompt" ? prompt.promise : undefined);
  await f.runtime.startThread({ cwd: "/work" });
  const pending = f.runtime.startTurn("session","work");
  await new Promise(resolve => setImmediate(resolve));
  const turn = f.runtime.sessions.get("session").turn;
  const update = update => f.connections[0].options.onUpdate({sessionId:"session",update});
  update({sessionUpdate:"session_info_update",_meta:{corptie:{turnStarted:{turnId:turn.id,nativeTurnId:"native"}}}});
  await pending;
  for (const [toolCallId,status] of [["old","completed"],["live","in_progress"]])
    update({sessionUpdate:"tool_call",kind:"execute",toolCallId,status,title:"sleep"});
  await f.runtime.interruptTurn("session",turn.id,{stopTurnCommands:true});
  assert.deepEqual(f.calls.at(-1),["session/cancel",{sessionId:"session",_meta:{corptie:{
    nativeTurnId:"native",commandIds:["live"]
  }}}]);
  prompt.resolve({stopReason:"cancelled"});
  await turn.done;
});

test("missing prompt ACK times out only after submission and a late receipt keeps its turn", async t => {
  const prompt = Promise.withResolvers();
  const f = fixture(method => method === "session/prompt" ? prompt.promise : undefined);
  t.after(() => f.runtime.close());
  await f.runtime.startThread({ cwd: "/work" });
  await assert.rejects(f.runtime.startTurn("session", "hello", {
    waitForProviderAcknowledgement(receipt) {
      assert.equal(f.calls.at(-1)[0], "session/prompt");
      return waitForProviderAcknowledgement(receipt, 10);
    }
  }), error => error.code === "PROVIDER_DISPATCH_TIMEOUT" && error.providerTurnId === f.runtime.sessions.get("session").turn.id);
  const turn = f.runtime.sessions.get("session").turn;
  await assert.rejects(f.runtime.startTurn("session", "duplicate"), { code: "SESSION_BUSY", dispatchState: "not_sent" });
  prompt.resolve({ stopReason: "end_turn" });
  await turn.done;
  assert.equal(f.events.at(-1).params.turn.id, turn.id);
  assert.equal(f.events.at(-1).params.turn.status, "completed");
});

test("native acceptance precedes output and a stopped prompt cannot start the next turn", async t => {
  const prompts = [];
  const f = fixture((method, input) => {
    if (method !== "session/prompt") return;
    const result = Promise.withResolvers();
    prompts.push({ turnId: input._meta.corptie.turnId, result });
    return result.promise;
  });
  t.after(() => f.runtime.close());
  await f.runtime.startThread({ cwd: "/work" });
  const record = f.runtime.sessions.get("session");
  const notify = (turnId, nativeTurnId) => f.connections[0].options.onUpdate({
    sessionId: "session", update: { sessionUpdate: "session_info_update",
      _meta: { corptie: { turnStarted: { turnId, nativeTurnId } } } }
  });
  const starts = () => f.events.filter(event => event.method === "turn/started");
  const first = f.runtime.startTurn("session", "typo");
  await new Promise(resolve => setImmediate(resolve));
  const done = record.turn.done;
  await f.runtime.interruptTurn("session", prompts[0].turnId);
  prompts[0].result.resolve({ stopReason: "cancelled" });
  await Promise.all([first, done]);
  assert.equal(record.lastTurn.status, "interrupted");

  const next = f.runtime.startTurn("session", "corrected");
  await new Promise(resolve => setImmediate(resolve));
  const count = starts().length;
  notify(prompts[0].turnId, "native-first");
  assert.equal(starts().length, count);
  notify(prompts[1].turnId, "native-next");
  notify(prompts[1].turnId, "native-next");
  assert.equal(starts().length, count + 1);
  assert.equal(starts().at(-1).params.turn.nativeTurnId, "native-next");
  const receipt = await next;
  assert.equal(receipt.turn.id, prompts[1].turnId);
  assert.equal(receipt.nativeTurnId, "native-next");
  const nextDone = record.turn.done;
  await f.runtime.interruptTurn("session", prompts[1].turnId);
  prompts[1].result.resolve({ stopReason: "cancelled" });
  await nextDone;
  assert.equal(record.lastTurn.id, prompts[1].turnId);
  assert.equal(record.lastTurn.status, "interrupted");
});

test("prompt rejection before native acceptance leaves the session ready to send", async t => {
  const f = fixture(method => {
    if (method === "session/prompt") throw new Error("native launch rejected");
  });
  t.after(() => f.runtime.close());
  await f.runtime.startThread({ cwd: "/work" });
  await assert.rejects(f.runtime.startTurn("session", "hello"), /native launch rejected/);
  assert.equal(f.runtime.sessions.get("session").turn, null);
  assert.equal(f.events.some(event => event.method === "turn/started"), false);
});

test("a throttled prompt starts and reports its own retry before the first response", async t => {
  const prompt = Promise.withResolvers();
  const f = fixture(method => method === "session/prompt" ? prompt.promise : undefined);
  t.after(() => f.runtime.close());
  await f.runtime.startThread({ cwd: "/work" });
  const retry = { code: "MODEL_RATE_LIMITED", retryAt: new Date(Date.now()+473000).toISOString(), attempt: 1, maximum: 5 };
  f.runtime.readPromptRetry = async () => retry;
  const pending = f.runtime.startTurn("session", "corrected");
  await new Promise(resolve => setImmediate(resolve));
  const active = f.runtime.sessions.get("session").turn;
  const reported = Promise.withResolvers();
  const emit = f.runtime.options.onNotification;
  f.runtime.options.onNotification = event => {
    emit(event);
    if (event.method === "error") reported.resolve();
  };
  f.connections[0].options.onUpdate({ sessionId: "session", update: { sessionUpdate: "session_info_update",
    _meta: { corptie: { turnStarted: { turnId: active.id, nativeTurnId: "native-throttled" } } } } });
  active.retryTimer.ref();
  await reported.promise;
  const { turn } = await pending;
  const notice = f.events.find(event => event.method === "error");
  assert.equal(notice.params.turnId, turn.id);
  assert.deepEqual(notice.params.capacityRetry, retry);
  assert.equal(notice.params.willRetry, true);
  const done = f.runtime.sessions.get("session").turn.done;
  prompt.resolve({ stopReason: "end_turn" });
  await done;
});

test("selecting a model on a detached thread does not resume it", async () => {
  const f = fixture();
  await f.runtime.configureNextTurn("detached", { model: "next" }, "completed", () => assert.fail("unexpected reattach"));
  assert.equal(f.connections.length, 0);
  await f.runtime.close();
});

test("busy selection leaves the current prompt alone and applies model, reasoning and Fast before the next prompt", async t => {
  const configOptions = [
    { id: "model", category: "model", currentValue: "previous" },
    { id: "effort", category: "thought_level", currentValue: "low" },
    { id: "fast-mode", category: "speed", currentValue: "off" }
  ];
  const calls = [];
  const f = fixture((method, input) => {
    if (method === "session/new") return { sessionId: "session", configOptions };
    if (method === "session/set_config_option") {
      calls.push([input.configId, input.value]);
      configOptions.find(option => option.id === input.configId).currentValue = input.value;
      return { configOptions };
    }
  });
  t.after(() => f.runtime.close());
  await f.runtime.startThread({ cwd: "/work" });
  const record = f.runtime.sessions.get("session");
  const finish = Promise.withResolvers();
  record.conversation.prompt = async () => {
    calls.push(["prompt"]);
    f.runtime.markStarted(record, record.turn);
    return finish.promise;
  };
  await f.runtime.startTurn("session", "first");
  const done = record.turn.done;
  const selection = { model: "next", reasoningEffort: "high", serviceTier: "priority" };
  await f.runtime.configureNextTurn("session", selection, "running", () => assert.fail("unexpected reattach"));
  assert.deepEqual(calls, [["prompt"]]);
  finish.resolve({ stopReason: "end_turn" });
  await done;
  await f.runtime.startTurn("session", "second", selection);
  assert.deepEqual(calls.slice(1), [["model", "next"], ["effort", "high"], ["fast-mode", "on"], ["prompt"]]);
});

test("only an identity-matched ACP not-found response enters binding recovery", async () => {
  for (const [code, id, expected] of [[-32002, "s", "PROVIDER_SESSION_UNAVAILABLE"], [-32002, "other", -32002], [-32603, "s", -32603]]) {
    const f = fixture(() => { throw Object.assign(new Error("load failed"), { code, data: { sessionId: id } }); });
    await assert.rejects(f.runtime.ensureThreadResumed("s", { cwd: "/work" }), { code: expected });
    assert.equal(f.connections[0].closed, true);
    assert.equal(f.calls.length, 1);
  }
});

test("pinned ACP native missing-rollout errors recover only the requested session", async () => {
  for (const details of ["no rollout found for thread id s", "no rollout found for thread id other", "thread not loaded: s", "storage unavailable"]) {
    const f = fixture(() => { throw Object.assign(new Error("Internal error"), { code: -32603, data: { details } }); });
    await assert.rejects(f.runtime.resumeThread("s", { cwd: "/work" }), {
      ...(details === "no rollout found for thread id s"
        ? { code: "PROVIDER_SESSION_UNAVAILABLE", dispatchState: "not_sent", canRecreateUnprompted: true }
        : { code: -32603 })
    });
    assert.equal(f.connections[0].closed, true);
    assert.equal(f.runtime.sessions.size, 0);
  }
});

test("missing ancestor history preserves the diagnostic without replacing the resumed thread", async () => {
  const ancestor = "01a11461-aa37-7d70-8cd0-468274840369";
  const cause = Object.assign(new Error("Internal error"), { code: -32603,
    data: { details: `invalid paginated history lineage for ${ancestor}: missing source rollout` } });
  const f = fixture(() => { throw cause; });
  await assert.rejects(f.runtime.resumeThread("s", { cwd: "/work" }), {
    code: "PROVIDER_HISTORY_SOURCE_UNAVAILABLE", message: new RegExp(ancestor), cause, dispatchState: "not_sent"
  });
  assert.equal(f.calls.length, 1);
  assert.equal(f.connections[0].closed, true);
});

test("service tier switches use the speed option advertised by the pinned ACP adapter", async () => {
  const setup = { sessionId: "session", configOptions: [{ id: "fast-mode", category: "speed", currentValue: "off" }] };
  const f = fixture((method, input) => method === "session/new" ? setup : {
    configOptions: [{ ...setup.configOptions[0], currentValue: input.value }]
  });
  await f.runtime.startThread({ cwd: "/work" });
  await f.runtime.updateThreadSettings("session", { serviceTier: "priority" });
  await f.runtime.updateThreadSettings("session", { serviceTier: "default" });
  assert.deepEqual(f.calls.slice(1).map(([method, input]) => [method, input.configId, input.value]),
    [["session/set_config_option", "fast-mode", "on"], ["session/set_config_option", "fast-mode", "off"]]);
  await f.runtime.close();
});

test("Fast uses the live selector after model switches, including boolean options and removal", async t => {
  const model = { id: "model", category: "model", currentValue: "ordinary" };
  const fast = { id: "fast-mode", category: "speed", type: "boolean", currentValue: true };
  const f = fixture((method, input) => {
    if (method === "session/new") return { sessionId: "session", configOptions: [model] };
    if (input.configId === model.id) model.currentValue = input.value;
    if (input.configId === fast.id) fast.currentValue = input.value;
    return { configOptions: model.currentValue === "ordinary" ? [model] : [model, fast] };
  });
  t.after(() => f.runtime.close());
  await f.runtime.startThread({ cwd: "/work" });
  await f.runtime.updateThreadSettings("session", { model: "supported", serviceTier: "default" });
  await f.runtime.updateThreadSettings("session", { serviceTier: "priority" });
  await f.runtime.updateThreadSettings("session", { model: "ordinary", serviceTier: "default" });
  await assert.rejects(f.runtime.updateThreadSettings("session", { serviceTier: "priority" }), { code: "CAPABILITY_UNSUPPORTED" });
  assert.deepEqual(f.calls.slice(1).map(([, p]) => [p.configId, p.type, p.value]),
    [["model", undefined, "supported"], ["fast-mode", "boolean", false],
      ["fast-mode", "boolean", true], ["model", undefined, "ordinary"]]);
});

test("an unconfirmed Fast change does not start a prompt or change a different speed control", async t => {
  const configOptions = [{ id: "other", category: "speed", currentValue: "off" },
    { id: "fast-mode", category: "speed", currentValue: "on" }];
  const f = fixture(() => ({ sessionId: "session", configOptions }));
  t.after(() => f.runtime.close());
  const { thread } = await f.runtime.startThread({ cwd: "/work" });
  assert.equal(thread.currentServiceTier, "priority");
  await assert.rejects(f.runtime.startTurn(thread.id, "test", { serviceTier: "default" }),
    { code: "SERVICE_TIER_CONFIGURATION_UNCONFIRMED" });
  assert.deepEqual(f.calls.slice(1).map(([method, p]) => [method, p.configId, p.value]),
    [["session/set_config_option", "fast-mode", "off"]]);
});

test("background no-tools opens an isolated workspace and never publishes product events", async () => {
  const f = fixture((method, _input, options) => {
    if (method !== "session/prompt") return;
    options.onUpdate({ sessionId: "session", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer" } } });
    return { stopReason: "end_turn" };
  });
  const result = await f.runtime.runEphemeralPrompt({ executionPolicy: "no-tools", cwd: "/private", prompt: "hello" });
  const { options } = f.connections[0];
  assert.notEqual(options.cwd, "/private");
  assert.notEqual(options.env.CODEX_HOME, "/execution");
  assert.equal(JSON.parse(options.env.CODEX_CONFIG)["features.shell_tool"], false);
  assert.equal(result.text, "answer");
  assert.deepEqual(f.events, []);
  assert.equal(f.connections[0].closed, true);
});

test("temporary directory cleanup errors preserve the background prompt outcome", async t => {
  const fs = (await import("node:fs/promises")).default;
  const { syncBuiltinESMExports } = await import("node:module");
  const remove = fs.rm;
  const roots = [];
  const mock = t.mock.method(fs, "rm", async (path, options) => {
    if (!String(path).includes("corptie-codex-background-")) return remove(path, options);
    roots.push(path);
    assert.equal(options.maxRetries, 3);
    throw Object.assign(new Error("directory not empty"), {code:"ENOTEMPTY"});
  });
  syncBuiltinESMExports();
  t.after(async () => {
    mock.mock.restore();
    syncBuiltinESMExports();
    await Promise.all(roots.map(path => remove(path, {recursive:true, force:true})));
  });
  for (const stopReason of ["end_turn", "cancelled"]) {
    const f = fixture(method => method === "session/prompt" ? {stopReason} : undefined);
    const result = f.runtime.runEphemeralPrompt({executionPolicy:"no-tools", prompt:"hello"});
    if (stopReason === "end_turn") assert.equal((await result).threadId, "session");
    else await assert.rejects(result, /prompt stopped: cancelled/);
  }
  assert.equal(roots.length, 2);
});

test("fresh scoped MCP attachment resumes on the same ACP process before its first prompt", async () => {
  const f = fixture();
  await f.runtime.startThread({ cwd: "/work" });
  await f.runtime.ensureThreadResumed("session", { cwd: "/work", refreshMcp: true,
    config: { mcp_servers: { host: { command: "corptie", env: { BINDING: "bound" } } } } });
  assert.equal(f.connections.length, 1);
  assert.deepEqual(f.calls.map(([method]) => method), ["session/new", "session/resume"]);
  assert.equal(f.calls.at(-1)[1].mcpServers[0].env[0].value, "bound");
  assert.equal(f.connections[0].closed, false);
  await f.runtime.close();
});

test("quota reads the structured account RPC without opening a conversation", async t => {
  const home = await mkdtemp(join(tmpdir(), "corptie-quota-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const executable = join(home, "app-server.mjs");
  const quota = { rateLimits: { primary: { usedPercent: 13, resetsAt: 123456 } },
    rateLimitResetCredits: { availableCount: 3 } };
  await writeFile(executable, `#!/usr/bin/env node
import { createInterface } from "node:readline";
for await (const line of createInterface({ input: process.stdin })) {
  const { method, id } = JSON.parse(line);
  if (id == null) continue;
  if (!["initialize", "account/rateLimits/read"].includes(method)) process.exit(2);
  const result = method === "initialize" ? { codexHome: process.env.CODEX_HOME } : ${JSON.stringify(quota)};
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
}
`, { mode: 0o700 });
  const runtime = new CodexProviderRuntime({ env: { PATH: process.env.PATH, CODEX_HOME: home }, command: executable });
  assert.deepEqual(await runtime.readAccountRateLimits(), { ...quota, available: true });
});

test("recovery forks an acknowledged isolated checkpoint and verifies its identity on another connection", async () => {
  const f = fixture((method, input, options) => {
    if (method === "session/prompt") {
      options.onUpdate({ sessionId: "session", update: { sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "CORPTIE_RECOVERY_STABILIZED_attempt" } } });
      return { stopReason: "end_turn" };
    }
    if (method === "session/fork") return { sessionId: "replacement" };
  });
  const replacement = await f.runtime.startThread({ cwd: "/work", recoveryAttemptId: "attempt" });
  assert.equal(replacement.thread.id, "replacement");
  assert.deepEqual(f.calls.find(([kind]) => kind === "session/fork")[1].sessionId, "session");
  assert.equal(f.connections[0].options.env.CODEX_SQLITE_HOME, "/owner");
  assert.notEqual(f.connections[0].options.env.CODEX_HOME, "/execution");
  const proof = await f.runtime.stabilizeRecoveryThread("replacement", { cwd: "/work" });
  assert.equal(proof.providerThreadId, "replacement");
  assert.deepEqual(f.calls.slice(-2).map(([kind]) => kind), ["session/close", "session/resume"]);
  assert.equal(f.events.length, 0);
  await f.runtime.close();
});


test("native compaction uses one timed context item, never a tool or a model answer", async t => {
  const prompt = Promise.withResolvers();
  const f = fixture(method => method === "session/prompt" ? prompt.promise : undefined);
  await f.runtime.startThread({ cwd: "/work" });
  const { options } = f.connections[0];
  assert.deepEqual(options.clientCapabilities.session.compaction, {});
  const update = (compactionId, status) => options.onUpdate({ sessionId: "session",
    update: { sessionUpdate: "compaction_update", compactionId, status, error: "private", summary: [{ type: "text", text: "private" }] } });
  update("replayed", "completed");
  const pending = f.runtime.startTurn("session", "hello");
  await new Promise(resolve => setImmediate(resolve));
  let now = Date.parse("2026-12-30T07:31:14.963Z");
  t.mock.method(Date, "now", () => now);
  update("compact", "in_progress");
  const { turn } = await pending;
  const done = f.runtime.sessions.get("session").turn.done;
  now += 32812;
  update("compact", "in_progress");
  update("compact", "completed");
  update("compact", "failed");
  update("second", "failed");
  update("third", "cancelled");
  prompt.resolve({ stopReason: "end_turn" });
  await done;
  update("late", "completed");
  const events = f.events.filter(e => e.params.item);
  assert.deepEqual(events.map(e => [e.params.item.id, e.params.item.status]), [
    ["compact", "running"], ["compact", "completed"], ["second", "failed"], ["third", "cancelled"]
  ]);
  assert.ok(events.every(e => e.params.turnId === turn.id && e.params.item.type === "contextCompaction"));
  assert.equal(events[1].params.item.durationMs, 32812);
  assert.equal(events[0].params.item.createdAt, events[1].params.item.createdAt);
  assert.equal(events[2].params.item.durationMs, undefined);
  assert.doesNotMatch(JSON.stringify(events), /private/);
  const binding = { providerId: "codex-app-server", providerSessionId: "session", bindingId: "binding", routingVersion: 1 };
  assert.deepEqual(events.map(message => mapCodexProviderNotification({ message, binding }).type),
    ["execution.notice", "context.compacted", "execution.notice", "execution.notice"]);
  await f.runtime.close();
});

test("ACP notices stay diagnostics and never become assistant answer chunks", async () => {
  const prompt = Promise.withResolvers();
  const f = fixture(method => method === "session/prompt" ? prompt.promise : undefined);
  await f.runtime.startThread({ cwd: "/work" });
  const pending = f.runtime.startTurn("session", "hello");
  await new Promise(resolve => setImmediate(resolve));
  const update = value => f.connections[0].options.onUpdate({ sessionId: "session", update: value });
  update({ sessionUpdate: "notice", severity: "warning", title: "Diagnostic log write failed", description: "SQLite busy" });
  const notice = f.events.find(event => event.params.item?.type === "warning");
  assert.equal(notice.method, "item/completed");
  assert.equal(notice.params.item.text, "Diagnostic log write failed\nSQLite busy");
  const envelope = mapCodexProviderNotification({ message: notice, binding: {
    providerId: "codex-app-server", providerSessionId: "session", bindingId: "binding", logicalSessionId: "logical", routingVersion: 1
  } });
  assert.equal(envelope.type, "execution.notice");
  assert.equal(f.events.some(event => event.params.item?.type === "agentMessage"), false);
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Actual answer" } });
  await pending;
  const done = f.runtime.sessions.get("session").turn.done;
  prompt.resolve({ stopReason: "end_turn" });
  await done;
  assert.ok(f.events.some(event => event.params.item?.type === "agentMessage" && event.params.item.text === "Actual answer"));
  await f.runtime.close();
});

test("only the exact reserved binding and workspace skip scoped resume on the first turn", async () => {
  const f = fixture();
  try {
    await f.runtime.startThread({ cwd: "/work", dynamicToolMetadata: { providerBindingId: "b" } });
    assert.equal(f.runtime.hasFreshStartupGateway("session", "/work", ["/work"], "s", "b"), true);
    assert.equal(f.runtime.hasFreshStartupGateway("session", "/work", ["/work"], "s", "other"), false);
    assert.equal(f.runtime.hasFreshStartupGateway("session", "/other", ["/work"], "s", "b"), false);
    assert.equal(f.runtime.hasFreshStartupGateway("session", "/work", ["/other"], "s", "b"), false);
    await f.runtime.ensureThreadResumed("session", { cwd: "/work" });
    assert.equal((await f.runtime.ensureThreadResumed("session", { cwd: "/work" })).alreadyLoaded, true);
    assert.deepEqual(f.calls.map(([method]) => method), ["session/new", "session/resume"]);
  } finally {
    await f.runtime.close();
  }
});

test("revocation during native configuration prevents the ACP prompt", async t => {
  const f = fixture();
  t.after(() => f.runtime.close());
  await f.runtime.startThread({ cwd: "/work" });
  const configured = Promise.withResolvers(), release = Promise.withResolvers();
  f.runtime.configure = async () => { configured.resolve(); await release.promise; };
  let valid = true;
  const send = f.runtime.startTurn("session", "hello", {
    assertDispatchCurrent() { if (!valid) throw new Error("revoked"); }
  });
  await configured.promise;
  valid = false;
  release.resolve();
  await assert.rejects(send, /revoked/);
  assert.equal(f.calls.some(([method]) => method === "session/prompt"), false);
});

test("ACP asynchronous questions remain message-mode cards after turn completion", async t => {
  const prompt = Promise.withResolvers();
  const f = fixture(method => method === "session/prompt" ? prompt.promise : undefined);
  t.after(() => f.runtime.close());
  await f.runtime.startThread({ cwd: "/work" });
  const pending = f.runtime.startTurn("session", "ask");
  await new Promise(resolve => setImmediate(resolve));
  const options = f.connections[0].options;
  const update = payload => options.onUpdate({ sessionId: "session", update: payload });
  update({ sessionUpdate: "agent_message_chunk", messageId: "ask-1", content: { type: "text", text: "Choose" } });
  await pending;
  const done = f.runtime.sessions.get("session").turn.done;
  await options.onElicitation({ params: { sessionId: "session", mode: "form",
    _meta: { codex: { delivery: "async", messageId: "ask-1", questions: [{title: "Choose", options: ["A", "B"]}] } } } });
  update({sessionUpdate: "plan_update", plan: {type: "items", planId: "p", entries: [{content: "check", status: "pending"}]}});
  update({sessionUpdate: "plan_removed", planId: "p"});
  assert.deepEqual(f.events.filter(e => e.method === "turn/plan/updated").map(e => e.params.plan.length), [1, 0]);
  prompt.resolve({ stopReason: "end_turn" });
  await done;
  const card = f.runtime.liveItemForThread("session", "ask-1");
  assert.equal(card.type, "userInput");
  assert.equal(card.userInput.responseMode, "message");
  assert.equal(card.userInput.isBlocking, false);
  assert.equal(card.status, "pending");
});

test("a late tool result stays with the settled reply while the next prompt awaits acceptance", async t => {
  const prompts = [];
  const f = fixture(method => {
    if (method !== "session/prompt") return;
    const prompt = Promise.withResolvers();
    prompts.push(prompt);
    return prompt.promise;
  });
  t.after(() => f.runtime.close());
  await f.runtime.startThread({ cwd: "/work" });
  const record = f.runtime.sessions.get("session");
  const update = payload => f.connections[0].options.onUpdate({ sessionId: "session", update: payload });
  const first = f.runtime.startTurn("session", "first");
  await new Promise(resolve => setImmediate(resolve));
  update({ sessionUpdate: "tool_call", toolCallId: "search", title: "Search", status: "in_progress" });
  const owner = (await first).turn.id;
  const done = record.turn.done;
  prompts[0].resolve({ stopReason: "end_turn" });
  await done;

  const next = f.runtime.startTurn("session", "next");
  await new Promise(resolve => setImmediate(resolve));
  update({ sessionUpdate: "tool_call_update", toolCallId: "search", status: "completed", rawOutput: "found" });
  assert.equal(f.events.at(-1).params.turnId, owner);
  assert.equal(f.events.at(-1).params.item.tool, "Search");
  assert.equal(f.runtime.liveItemForThread("session", "search").turnStatus, "completed");
  assert.equal(record.turn.items.size, 0);
  assert.equal(record.turn.started, undefined);
  update({ sessionUpdate: "tool_call", toolCallId: "new-search", title: "New search" });
  assert.equal(f.events.at(-1).params.turnId, (await next).turn.id);
  const nextDone = record.turn.done;
  prompts[1].resolve({ stopReason: "end_turn" });
  await nextDone;
});

test("a task handshake does not open a session until the verified workspace supplies its tools", async t => {
  const f = fixture();
  t.after(() => f.runtime.close());
  const attempt = new AbortController();
  const runtimeWarmup = f.runtime.warmSessionRuntime({ cwd: "/work", signal: attempt.signal });
  await runtimeWarmup;
  assert.equal(f.connections.length, 1);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.connections[0].options.onPermission({}), { outcome: { outcome: "cancelled" } });
  assert.deepEqual(f.connections[0].options.onElicitation({}), { action: "cancel" });
  await f.runtime.startThread({ cwd: "/work", runtimeWarmup, developerInstructions: "after checkout",
    config: { mcp_servers: { bridge: { command: "node" } } }, sandbox: "read-only" });
  attempt.abort();
  assert.equal(f.connections.length, 1);
  assert.equal(f.connections[0].closed, false);
  assert.deepEqual(f.calls.map(([method]) => method), ["session/new", "session/set_mode"]);
  assert.equal(f.calls[0][1].mcpServers[0].name, "bridge");
  assert.equal(f.calls[0][1].systemPrompt.content[0].text, "after checkout");
  assert.equal(f.calls[1][1].modeId, "read-only");
  f.connections[0].options.onDisconnect();
  assert.equal(f.runtime.sessions.size, 0);
  assert.equal(f.connections[0].closed, true);
});

test("a speculative Codex connection can only be taken once by its own runtime with matching options", async () => {
  for (const mismatch of ["cwd", "config", "profile", "environment", "program", "disconnect", "abort", "shutdown", "claimed"]) {
    const f = fixture(method => method === "session/new" ? {
      sessionId: "session", configOptions: [{ category: "thought_level", currentValue: "high" }]
    } : undefined);
    const target = mismatch === "profile" ? fixture() : f;
    const attempt = new AbortController();
    const runtimeWarmup = f.runtime.warmSessionRuntime({ cwd: "/work", signal: attempt.signal });
    await runtimeWarmup;
    const input = { cwd: "/work", runtimeWarmup };
    if (mismatch === "cwd") input.cwd = "/other";
    if (mismatch === "config") input.config = { model_reasoning_effort: "high" };
    if (mismatch === "environment") f.runtime.options.env = { CODEX_HOME: "/execution", CHANGED: "1" };
    if (mismatch === "program") f.runtime.options.command = "/other";
    if (mismatch === "disconnect") f.connections[0].options.onDisconnect();
    if (mismatch === "abort") attempt.abort();
    if (mismatch === "shutdown") await f.runtime.close();
    if (mismatch === "claimed") {
      await f.runtime.startThread(input);
      await f.runtime.release(f.runtime.sessions.get("session"));
    }
    await target.runtime.startThread(input);
    assert.equal(f.connections[0].closed, true, mismatch);
    assert.equal(target.connections.length, target === f ? 2 : 1, mismatch);
    assert.equal(target.connections.at(-1).closed, false, mismatch);
    assert.equal(target.calls.filter(([m]) => m === "session/new").length, mismatch === "claimed" ? 2 : 1, mismatch);
    await target.runtime.close();
    if (target !== f) await f.runtime.close();
  }
});

test("abort during handshake discards even a connection that resolves late", async () => {
  const f = fixture();
  const pending = Promise.withResolvers();
  const dial = f.runtime.connect;
  f.runtime.connect = async options => {
    const connection = await dial(options);
    pending.resolve(options.signal);
    await new Promise(resolve => options.signal.addEventListener("abort", resolve, { once: true }));
    return connection;
  };
  const attempt = new AbortController();
  const warm = f.runtime.warmSessionRuntime({ signal: attempt.signal, cwd: "/work" });
  const signal = await pending.promise;
  attempt.abort();
  assert.equal(signal.aborted, true);
  assert.equal(await warm, null);
  assert.equal(f.connections[0].closed, true);
  assert.deepEqual(f.calls, []);
});

test("a failed session/new after a successful handshake never triggers a second creation", async () => {
  const f = fixture(() => { throw Object.assign(new Error("lost response"), { code: "ECONNRESET" }); });
  const attempt = new AbortController();
  const runtimeWarmup = f.runtime.warmSessionRuntime({ cwd: "/work", signal: attempt.signal });
  await assert.rejects(f.runtime.startThread({ cwd: "/work", runtimeWarmup }), { code: "ECONNRESET" });
  attempt.abort();
  assert.deepEqual(f.calls.map(([method]) => method), ["session/new"]);
  assert.equal(f.connections.length, 1);
  assert.equal(f.connections[0].closed, true);
});
