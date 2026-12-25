import { prepareLegacySchemaFixture } from "./helpers/legacySchemaFixture.mjs";
import { sessionInterruptTarget } from "../src/store/sessionInteractionDomain.mjs";
import { readMessageQueue, startQueueMessage } from "../src/store/messageQueue.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import Ajv2020 from "ajv/dist/2020.js";
import schema from "../src/contracts/session-sync-v1.schema.json" with {type: "json"};
import scenarios from "./fixtures/session-sync-v1.json" with {type: "json"};
import { once, EventEmitter } from "node:events";
import { createServer } from "node:http";
import { WebSocket } from "ws";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { EXPECTED_SCHEMA_VERSION } from "../src/store/schemaVersion.mjs";
import { compactSyncChanges, readSessionSync } from "../src/store/sessionSyncRead.mjs";
import { SessionSyncSocketServer } from "../src/application/sessionSyncSocket.mjs";

const sessionId = "session:sync";
async function database(t, id = sessionId) {
  const store = new CorptieStore({ dbPath: ":memory:", configPath: "/unused-sync-test-config", manageProcessEnvironment: false });
  await store.initialize({ resolveDataPath: false });
  t.after(() => store.close());
  store.upsertSession({ id, title: "Session Sync", agent: "Agent", provider: "test", status: "running" });
  return store;
}
function turn(store, turnId, executionStatus, extra = {}) {
  store.upsertSessionTurn({ sessionId, bindingId: "b", routingVersion: 1, turnId, executionStatus, ...extra });
}

test("upgrading an existing version 16 database installs the sync journal without losing history", async t => {
  const store = await database(t);
  store.upsertTimelineItemProjection(sessionId, {
    id: "before-upgrade", turnId: "legacy", type: "userMessage",
    status: "completed", turnStatus: "completed", text: "existing history"
  });
  for (const { name } of store.selectAll("SELECT name FROM sqlite_schema WHERE type='trigger' AND name GLOB 'session_sync_*'")) {
    store.db.run(`DROP TRIGGER "${name}"`);
  }
  prepareLegacySchemaFixture(store.db);
  // The legacy fixture already removed the cleanup table and its receipt trigger.
  assert.equal(store.selectOne("SELECT 1 FROM sqlite_schema WHERE name IN ('session_cleanup_items','session_cleanup_receipt_state')"), null);
  store.db.run("DROP TABLE session_sync_changes; DROP TABLE session_sync_summary_changes; PRAGMA user_version=16");
  assert.throws(() => readSessionSync(store, sessionId, null), /no such table: session_sync_changes/);

  assert.equal(store.migrate(), true);
  assert.equal(store.selectOne("PRAGMA user_version").user_version, EXPECTED_SCHEMA_VERSION);
  assert.equal(store.migrate(), false);
  const initial = readSessionSync(store, sessionId, null);
  assert.ok(JSON.stringify(initial.page).includes("existing history"));

  turn(store, "after-upgrade", "running");
  const next = readSessionSync(store, sessionId, initial.revision);
  assert.equal(next.baseRevision, initial.revision);
  assert.equal(next.changes.at(-1).ops[0].op, "turn.start");
});

test("body and terminal are delivered together and the committed cursor resumes without another body read", async t => {
  const store = await database(t);
  turn(store, "t7", "running");
  const before = readSessionSync(store, sessionId, null);
  store.runInTransaction(() => {
    store.upsertTimelineItemProjection(sessionId, { id: "m9", bindingId: "b", turnId: "t7", type: "agentMessage",
      presentationRole: "final_answer", status: "completed", turnStatus: "completed", text: "完成" });
    turn(store, "t7", "completed", { finalItemId: "m9" });
  });
  const result = readSessionSync(store, sessionId, before.revision);
  assert.equal(result.baseRevision, before.revision);
  const final = result.changes.at(-1).ops;
  assert.equal(final[0].op, "message.upsert");
  assert.equal(final[0].text, "完成");
  assert.deepEqual(final[1], {op: "turn.finish", turnId: "t7", outcome: "succeeded", finalMessageIds: ["m9"]});
  assert.deepEqual(readSessionSync(store, sessionId, result.revision), { revision: result.revision });
  assert.ok(readSessionSync(store, sessionId, "99999999999999999999").cursorExpired);
});

test("streaming append carries only the suffix and requires the exact previous revision", () => {
  const baseline = {};
  const message = {op: "message.upsert", phase: "partial", turnId: "t", messageId: "m", item: {type: "agentMessage"}};
  compactSyncChanges([{revision: "11", ops: [{...message, text: "hello"}]}], baseline);
  const updates = [{revision: "13", ops: [{...message, text: "hello world"}]}];
  compactSyncChanges(updates, baseline);
  assert.deepEqual(updates[0].ops, [{op: "message.append", messageId: "m", turnId: "t",
    baseContentRevision: "11", contentRevision: "13", text: " world"}]);
  const edit = [{revision: "14", ops: [{...message, text: "corrected"}]}];
  compactSyncChanges(edit, baseline);
  assert.equal(edit[0].ops[0].op, "message.upsert");
});

test("settling an older turn updates only that turn while the newer turn is active", async t => {
  const store = await database(t);
  turn(store, "old", "running");
  turn(store, "new", "running");
  const before = readSessionSync(store, sessionId, null);
  turn(store, "old", "cancelled");
  const result = readSessionSync(store, sessionId, before.revision);
  assert.deepEqual(result.changes.flatMap(change => change.ops), [{op: "turn.finish", turnId: "old", outcome: "stopped"}]);
  assert.equal(store.getSessionTurn(sessionId, "b", "new").execution_status, "running");
});

test("Provider quota failure without any assistant text produces a safe, visible result on replay and snapshot", async t => {
  const store = await database(t);
  const before = readSessionSync(store, sessionId, null);
  turn(store, "quota", "failed", { failure: {code: "PROVIDER_QUOTA_EXHAUSTED", message: "upstream secret token"} });
  const {changes} = readSessionSync(store, sessionId, before.revision);
  const result = changes.at(-1).ops.at(-1);
  assert.equal(result.outcome, "failed");
  assert.equal(result.error.code, "PROVIDER_QUOTA_EXHAUSTED");
  assert.match(result.error.message, /额度/);
  assert.equal(result.error.retryable, false);
  assert.doesNotMatch(JSON.stringify(result), /secret/);
  assert.deepEqual(readSessionSync(store, sessionId, null).page.execution.turns.at(-1).error, result.error);
});

test("legacy final timeline write is replayed with a turn-scoped outcome", async t => {
  const store = await database(t);
  const before = readSessionSync(store, sessionId, null);
  store.upsertTimelineItemProjection(sessionId, {id: "legacy-final", type: "agentMessage", presentationRole: "final_answer",
    turnId: "legacy", turnStatus: "completed", status: "completed", text: "历史正文"});
  const result = readSessionSync(store, sessionId, before.revision);
  assert.deepEqual(result.changes.at(-1).ops.map(op => op.op), ["message.upsert","turn.finish"]);
});

test("upgrade binds the principal and subprotocol before sending any session frames", async t => {
  const gateway = {sockets: new Map(), sessionAPI: {}, authenticateRequest(req) {
    if (req.headers.authorization !== "Bearer test") throw new Error();
    return {deviceId: "paired"};
  }};
  const hub = new SessionSyncSocketServer(gateway);
  const server = createServer();
  server.on("upgrade", (req, socket, head) => hub.upgrade(req, socket, head));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `ws://127.0.0.1:${server.address().port}/api/session-sync`;
  const denied = new WebSocket(url, "corptie.session.v1");
  const [error] = await once(denied, "error");
  assert.match(error.message, /401/);
  const client = new WebSocket(url, "corptie.session.v1", {headers: {authorization: "Bearer test"}});
  await once(client, "open");
  assert.equal(client.protocol, "corptie.session.v1");
  client.send(JSON.stringify({type: "hello","version":1,"interactionVersion":1}));
  const [ready] = await once(client, "message");
  assert.equal(JSON.parse(ready).type, "ready");
  client.close();
  await once(client, "close");
});

test("a burst of subscriptions is served on a single connection", async () => {
  const ws = new EventEmitter();
  ws.readyState = WebSocket.OPEN;
  ws.bufferedAmount = 0;
  const caughtUp = new Set();
  ws.send = value => {
    const frame = JSON.parse(value);
    if (frame.type === "caughtUp") caughtUp.add(frame.subscriptionId);
  };
  const hub = new SessionSyncSocketServer({sessionAPI: {store: {
    readSessionSyncSummaries: async () => ({revision: "0", snapshot: {summaries: []}})
  }}});
  hub.attach(ws, {deviceId: "paired"}, () => ({deviceId: "paired"}));
  try {
    ws.emit("message", '{"type":"hello","version":1,"interactionVersion":1}', false);
    for (let i = 0; i < 160; i++) {
      ws.emit("message", JSON.stringify({type: "subscribe", scope: "summaries", projectId: "p", subscriptionId: String(i)}), false);
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(caughtUp.size, 160);
  } finally { ws.emit("close"); }
});

test("timed out history reads retire only the subscription and permit resubscription", async () => {
  const ws = Object.assign(new EventEmitter(), {readyState: WebSocket.OPEN, bufferedAmount: 0});
  const frames = [];
  ws.send = value => frames.push(JSON.parse(value));
  let attempts = 0;
  const hub = new SessionSyncSocketServer({sessionAPI: {store: {
    async readSessionSync() {
      if (++attempts === 1) throw Object.assign(new Error("history read timed out"), {code: "STORE_QUEUE_TIMEOUT"});
      return {revision: "1", canonicalId: sessionId, page: {items: [], execution: {turns: []}}};
    }
  }}});
  hub.attach(ws, {deviceId: "paired"}, () => ({deviceId: "paired"}));
  try {
    ws.emit("message", '{"type":"hello","version":1,"interactionVersion":1}', false);
    for (const subscriptionId of ["first", "second"]) {
      ws.emit("message", JSON.stringify({type:"subscribe", scope:"session", sessionId, subscriptionId}), false);
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.deepEqual(frames.map(f => f.type), ["ready", "error", "page", "caughtUp"]);
    assert.equal(frames[1].error.retryable, true);
    assert.equal(frames[1].subscriptionId, "first");
    assert.equal("canonicalId" in frames[2], false);
  } finally { ws.emit("close"); }
});

test("a committed wake racing the first read follows the snapshot and caughtUp even without further input", async () => {
  const ws = new EventEmitter();
  ws.readyState = WebSocket.OPEN;
  ws.bufferedAmount = 0;
  const frames = [];
  ws.send = value => frames.push(JSON.parse(value));
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  const hub = new SessionSyncSocketServer({sessionAPI: {
    session: async () => ({sessionId}),
    store: {readSessionSync: async (_id, after) => after === null ? blocked :
      {revision: "2", baseRevision: "1", changes: [{revision: "2", ops: [{op: "timeline.delete", itemId: "gone"}]}]}}
  }});
  hub.attach(ws, {deviceId: "paired"}, () => ({deviceId: "paired"}));
  try {
    ws.emit("message", '{"type":"hello","version":1,"interactionVersion":1}', false);
    ws.emit("message", JSON.stringify({type: "subscribe", scope: "session", subscriptionId: "s", sessionId}), false);
    hub.wake([sessionId]);
    await new Promise(resolve => setTimeout(resolve, 60));
    release({revision: "1", page: {items: [], execution: {turns: []}}});
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(frames.map(f => f.type), ["ready", "page", "caughtUp", "delta"]);
    assert.equal(frames.at(-1).baseRevision, "1");
  } finally { ws.emit("close"); }
});

test("a live resume at the durable head replays only the active tools of its canonical Session", async () => {
  const ws = Object.assign(new EventEmitter(), { readyState: WebSocket.OPEN, bufferedAmount: 0 });
  const frames = [];
  ws.send = value => frames.push(JSON.parse(value));
  const hub = new SessionSyncSocketServer({sessionAPI:{
    store:{readSessionSync: async () => ({canonicalId:sessionId, revision:"7"})},
    liveToolItems: id => {
      assert.equal(id, sessionId);
      return [{id:"tool", turnId:"turn", type:"mcpToolCall", text:"live", status:"running", rawMetadataJSON:"private"}];
    }
  }});
  hub.attach(ws, {deviceId:"paired"}, () => ({deviceId:"paired"}));
  try {
    ws.emit("message", '{"type":"hello","version":1,"interactionVersion":1}', false);
    for (const live of [false,true]) {
      ws.emit("message", JSON.stringify({type:"subscribe", sessionId:"alias", subscriptionId:String(live),
        scope:"session", live, afterRevision:"7"}), false);
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.deepEqual(frames.slice(-3).map(frame => frame.type), ["caughtUp","caughtUp","live"]);
    assert.equal(frames.filter(frame => frame.type === "live").length, 1);
    assert.equal(frames.at(-1).sessionId, "alias");
    assert.equal(frames.at(-1).operation.itemId, "tool");
    assert.equal(frames.at(-1).operation.item.rawMetadataJSON, undefined);
    for (const type of ["tool.progress","tool.failed"]) {
      hub.publishLive("claude-sdk","native", () => ({turnId:"turn", type,
        payload:{item:{id:"tool", type:"mcpToolCall", text:type}}}),
        () => ({providerId:"claude-sdk", providerSessionId:"native"}));
      assert.equal(frames.at(-1).operation.item.text, type);
    }
  } finally { ws.emit("close"); }
});

test("live observations use an authenticated active route while the store read is blocked", async () => {
  const ws = Object.assign(new EventEmitter(), {readyState: WebSocket.OPEN, bufferedAmount: 0});
  const frames = [];
  ws.send = value => frames.push(JSON.parse(value));
  const read = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const hub = new SessionSyncSocketServer({sessionAPI: {
    session: async () => ({sessionId}),
    store: {readSessionSync: async (_id, after) => {
      if (after === null) return {revision: "1", snapshot: {items: []}};
      entered.resolve();
      return read.promise;
    }}
  }});
  hub.attach(ws, {deviceId: "paired"}, () => ({deviceId: "paired"}));
  try {
    ws.emit("message", '{"type":"hello","version":1,"interactionVersion":1}', false);
    ws.emit("message", JSON.stringify({type: "subscribe", live: true, scope: "session", subscriptionId: "s", sessionId}), false);
    await new Promise(resolve => setImmediate(resolve));
    hub.wake([sessionId]);
    await entered.promise;
    for (const providerId of ["codex-app-server", "claude-sdk", "openclacky"]) {
      const envelope = () => ({turnId: "turn", type: "assistant.message.delta",
        payload: {item: {id: "msg", type: "agentMessage", text: "now"}}});
      const active = () => ({providerId, providerSessionId: "native"});
      hub.publishLive(providerId, "native", envelope, active);
      assert.equal(frames.at(-1).operation.item.text, "now");
      const count = frames.length;
      hub.publishLive(providerId, "stale", envelope, active);
      assert.equal(frames.length, count);
    }
  } finally { ws.emit("close"); read.resolve({revision: "1"}); }
});

function commandConnection(sessionAPI) {
  const ws = new EventEmitter();
  ws.readyState = WebSocket.OPEN;
  ws.bufferedAmount = 0;
  ws.send = value => ws.emit("frame", JSON.parse(value));
  const identity = {deviceId: "paired"};
  new SessionSyncSocketServer({sessionAPI, resourceWritesAllowed: true}).attach(ws, identity, () => identity);
  ws.emit("message", '{"type":"hello","version":1,"interactionVersion":1}', false);
  return {
    async request(commandId, operation, params) {
      const response = once(ws, "frame");
      ws.emit("message", JSON.stringify({type: "command", commandId, sessionId, operation, params}), false);
      const [receipt] = await response;
      return receipt;
    },
    close() { ws.emit("close"); }
  };
}

test("lost interrupt receipt can be requested again without stopping a newer turn", async () => {
  const rows = new Map();
  let stops = 0;
  const messageStore = {
    async claimClientCommandReceipt({requestId, fingerprint}) {
      if (rows.has(requestId)) {
        if (rows.get(requestId).fingerprint !== fingerprint) throw Object.assign(new Error(), {code: "IDEMPOTENCY_CONFLICT"});
        return {inserted: false};
      }
      rows.set(requestId, {fingerprint, status: "dispatching"});
      return {inserted: true};
    },
    readClientCommandReceipt: async (_, requestId) => rows.get(requestId)
  };
  const connection = commandConnection({
    messageStore, session: async () => ({sessionId, session: {}}),
    actions: async () => ({interrupt: {available: true}}),
    stop: async (id, source, options) => {
      stops++;
      assert.equal(id, sessionId);
      assert.equal(source.deviceId, "paired");
      assert.equal(options.expectedTurnId, "old");
      throw Object.assign(new Error(), {code: "SESSION_INTERRUPT_TARGET_CHANGED"});
    },
    store: { readSessionSyncTerminal: async () => ({op: "turn.finish", turnId: "old", outcome: "succeeded"}) },
    update: async (_, requestId, status, error_code, result) =>
      Object.assign(rows.get(requestId), {status, error_code, result_json: JSON.stringify(result)})
  });
  try {
    const accepted = await connection.request("cmd", "interrupt", {turnId: "old"});
    assert.equal(accepted.status, "accepted");
    assert.equal(accepted.turn.outcome, "succeeded");
    assert.deepEqual(await connection.request("cmd", "interrupt", {turnId: "old"}), accepted);
    const conflict = await connection.request("cmd", "interrupt", {turnId: "new"});
    assert.equal(conflict.error.code, "IDEMPOTENCY_CONFLICT");
    assert.equal(stops, 1);
  } finally { connection.close(); }
});

test("stop receipt retains a confirmed pause on timeout and never repeats native work on replay", async () => {
  const rows = new Map(), messageQueue = {schemaVersion:1, paused:true, count:2, generation:1, revision:3};
  let calls = 0, held = 0, available = true;
  const connection = commandConnection({
    messageStore:{
      async claimClientCommandReceipt({requestId}) {
        if (rows.has(requestId)) return {inserted:false};
        rows.set(requestId, {status:"dispatching"});
        return {inserted:true};
      },
      readClientCommandReceipt: async (_,requestId) => rows.get(requestId)
    },
    session: async () => ({sessionId,session:{}}),
    actions: async () => ({interrupt:{available}}),
    holdLiveInterrupt: () => { held++; return {release:()=>held--}; },
    stop: async (id, source, options) => {
      calls++;
      assert.equal(held, 1);
      assert.equal(options.expectedBindingId, "binding");
      throw Object.assign(new Error("private"), {code:"SESSION_INTERRUPT_TIMEOUT",messageQueue});
    },
    store:{readSessionSyncTerminal:async()=>null},
    update: async (_, requestId, status, error_code, result) =>
      Object.assign(rows.get(requestId), {status,error_code,result_json:JSON.stringify(result)})
  });
  try {
    const params = {turnId:"A",bindingId:"binding"};
    const first = await connection.request("cmd-timeout","interrupt",params);
    assert.equal(first.status,"rejected");
    assert.deepEqual(first.messageQueue,messageQueue);
    assert.equal(first.error.code,"SESSION_INTERRUPT_TIMEOUT");
    assert.doesNotMatch(JSON.stringify(first),/private/);
    assert.deepEqual(await connection.request("cmd-timeout","interrupt",params),first);
    available = false;
    const denied = await connection.request("denied","interrupt",params);
    assert.equal(denied.status,"rejected");
    assert.equal(denied.error.code,"SESSION_INTERRUPT_TARGET_CHANGED");
    assert.equal(denied.messageQueue,undefined);
    assert.equal(held,0);
    assert.equal(calls,1);
  } finally { connection.close(); }
});

test("stop validates the bound turn in one query independent of queue length", async t => {
  const store = await database(t);
  store.createLogicalSessionRoute({logicalSessionId:"logical",legacySessionId:sessionId,bindingId:"b",
    providerThreadId:"thread",providerId:"test",providerSessionId:"native",boundCwd:"/tmp"});
  turn(store, "A", "running");
  let queries = 0;
  const measured = {selectOne(sql,params) {
    queries++;
    const plan = store.selectAll("EXPLAIN QUERY PLAN " + sql, params).map(row=>row.detail);
    assert.ok(plan.every(row=>!/^SCAN (a|t|s|l|b)\b/.test(row)),plan.join(", "));
    t.diagnostic(plan.filter(row=>/^SEARCH (a|t)\b/.test(row)).join(", "));
    return store.selectOne(sql,params);
  }};
  assert.equal(sessionInterruptTarget(measured,"logical",{includeRunningWork:true}).turnId,"A");
  assert.equal(queries,1);
});

test("send maps its command and draft to the authenticated durable message receipt", async () => {
  const connection = commandConnection({
    session: async () => ({sessionId}),
    reliableMessage: async (principal, id, input, authenticate, intent) => {
      assert.equal(authenticate().deviceId, principal.deviceId);
      assert.equal(id, sessionId);
      assert.match(input.requestId, /^[a-f0-9]{64}$/);
      assert.equal(input.text, "消息");
      assert.equal(intent.commandId, "command");
      return {messageId: "server-message"};
    }
  });
  try {
    assert.deepEqual(await connection.request("command", "send", {text: "消息", clientMessageId: "draft"}), {
      type: "receipt", commandId: "command", sessionId, status: "accepted", messageId: "server-message", clientMessageId: "draft"
    });
    const invalid = await connection.request("other", "send", {text: "消息"});
    assert.equal(invalid.status, "rejected");
    assert.equal(invalid.error.code, "INVALID_COMMAND");
  } finally { connection.close(); }
});

const validateWireFrame = new Ajv2020({allErrors: true}).compile(schema);

for (const scenario of scenarios) {
  test(`server frames match the shared scenario: ${scenario.name}`, async t => {
    const {initial, expect: projection, frames: [expected]} = scenario;
    const id = initial.sessionId;
    const store = await database(t, id);
    const writeTurn = (turnId, executionStatus, details = {}) => store.upsertSessionTurn({
      sessionId: id, bindingId: "b", routingVersion: 1, turnId, executionStatus, ...details
    });
    writeTurn("t7", "running");
    if (initial.activeTurnId !== "t7") writeTurn(initial.activeTurnId, "running");
    if (scenario.name === "final-body-and-terminal") {
      store.upsertTimelineItemProjection(id, {id: "m9", turnId: "t7", bindingId: "b", type: "agentMessage",
        status: "completed", turnStatus: "completed", presentationRole: "final_answer", text: "完成"});
    }
    // This synthetic baseline represents the initial state specified by the fixture.
    store.db.run("INSERT INTO session_sync_changes(session_id,revision,kind,object_id) VALUES(?,CAST(? AS INTEGER),'item','baseline')",
      [id, initial.revision]);
    switch (scenario.name) {
      case "final-body-and-terminal": writeTurn("t7", "completed", {finalItemId: "m9"}); break;
      case "old-terminal-preserves-active-turn": writeTurn("t7", "cancelled"); break;
      case "quota-error-without-text": writeTurn("t7", "failed", {failure: {code: "PROVIDER_QUOTA_EXHAUSTED"}}); break;
      default: assert.fail(`Missing producer setup for ${scenario.name}`);
    }

    const frames = [];
    const socket = new EventEmitter();
    socket.readyState = WebSocket.OPEN;
    socket.bufferedAmount = 0;
    socket.send = json => frames.push(JSON.parse(json));
    const api = {session: async () => ({sessionId: id}), store: {
      readSessionSync: (target, cursor) => readSessionSync(store, target, cursor)
    }};
    new SessionSyncSocketServer({sessionAPI: api}).attach(socket, {deviceId: "device"}, () => ({deviceId: "device"}));
    try {
      socket.emit("message", '{"type":"hello","version":1,"interactionVersion":1}', false);
      socket.emit("message", JSON.stringify({type: "subscribe", scope: "session", sessionId: id,
        subscriptionId: expected.subscriptionId, afterRevision: initial.revision}), false);
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(frames.map(frame => frame.type), ["ready", "delta", "caughtUp"]);
      for (const frame of frames) assert.equal(validateWireFrame(frame), true, JSON.stringify(validateWireFrame.errors));
      const actual = structuredClone(frames[1]);
      // Fixtures specify core fields. Rich message data stays on the actual wire.
      for (const change of actual.changes) {
        for (const op of change.ops) if (op.op === "message.upsert") {
          assert.equal(op.item.type, "agentMessage");
          delete op.item;
        }
      }
      assert.deepEqual(actual, expected);
      assert.equal(frames[2].revision, projection.revision);
      const {page} = readSessionSync(store, id, null);
      assert.equal(page.execution.activeTurnId, projection.activeTurnId);
    } finally { socket.emit("close"); }
  });
}

test('loopback WebSocket opens real stored history and resumes from a disconnected cursor', async t => {
  const store = await database(t);
  const add = id => store.upsertTimelineItemProjection(sessionId, {id, type:'agentMessage',
    turnId:'historical', text:id, createdAt:new Date().toISOString()});
  add('first');
  const gateway = {sockets:new Map(), authenticateRequest:() => ({deviceId:'local-test'}), sessionAPI:{
    session: async () => ({sessionId}), store:{readSessionSync:(id, after) => readSessionSync(store,id,after)}
  }};
  const hub = new SessionSyncSocketServer(gateway);
  const server = createServer();
  server.on('upgrade',(req,socket,head) => hub.upgrade(req,socket,head));
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  async function subscribe(afterRevision) {
    const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/api/session-sync`, 'corptie.session.v1');
    await once(ws,'open');
    const frames = [];
    const caughtUp = Promise.withResolvers();
    ws.on('message', data => {
      const frame = JSON.parse(data);
      frames.push(frame);
      if (frame.type === 'caughtUp') caughtUp.resolve();
      if (frame.type === 'error') caughtUp.reject(new Error(frame.error.code));
    });
    try {
      ws.send(JSON.stringify({type:'hello',"version":1,"interactionVersion":1}));
      ws.send(JSON.stringify({type:'subscribe',scope:'session',subscriptionId:'s',sessionId,afterRevision}));
      await caughtUp.promise;
    } finally { ws.close(); await once(ws,'close'); }
    return frames;
  }
  const initial = await subscribe(null);
  assert.deepEqual(initial.find(frame => frame.type === 'page').page.items.map(item => item.id), ['first']);
  add('second');
  const resumed = await subscribe(initial.at(-1).revision);
  assert.deepEqual(resumed.map(frame => frame.type), ['ready','delta','caughtUp']);
  assert.equal(resumed[1].changes.at(-1).ops[0].messageId, 'second');
});

test("ordered queue pages are bounded, private and independent of the history window", async t => {
  const store = await database(t);
  store.createAgent({id:"agent",name:"Agent",role:"independentContributor"});
  const statuses = ["completed","failed","unknown","paused","queued","pending"];
  for (const [i,status] of statuses.entries()) {
    store.upsertTimelineItemProjection(sessionId,{id:"keep-"+i,type:i===5?"system":"userMessage",
      text:"old "+i,status,turnStatus:status,createdAt:new Date(1000+i).toISOString()});
  }
  const initial = readSessionSync(store,sessionId,null);
  assert.equal(initial.page.messageQueue.count,0);
  const trace = [], plans = [];
  const measured = Object.fromEntries(["selectAll","selectOne"].map(method=>[method,(sql,params)=>{
    trace.push(sql);
    plans.push(...store.selectAll("EXPLAIN QUERY PLAN "+sql,params).map(row=>row.detail));
    return store[method](sql,params);
  }]));
  const read = after=>{
    trace.length=0;
    const page = readMessageQueue(measured,sessionId,after);
    assert.equal(trace.length,page.count?2:1);
    return page;
  };
  assert.equal(read().items.length,0);
  const revision = store.sessionTimelineRevision(sessionId);
  store.runInTransaction(()=>{
    for(let i=0;i<85;i++) {
      const operationId="pending:"+i,createdAt=new Date(60000+i).toISOString();
      const text=i===0?"":i===1?"secret=fixtureSecret":i===2?"L".repeat(10000):"identical";
      const images=i===0?[{path:"/private/image.png"}]:[];
      store.enqueueAgentTask({operationId,sessionId,agentId:"agent",kind:"user",priority:i===84?101:100,
        createdAt,text,source:{type:"desktop",messageContent:{images,text},privateToken:"fixtureToken"}});
      store.upsertTimelineItemProjection(sessionId,{id:operationId,turnId:operationId,type:"userMessage",
        status:"queued",turnStatus:"queued",text,queuePending:true,createdAt});
    }
  });
  const first=read(),second=read(first.next),third=read(second.next);
  assert.equal(first.count,85);
  assert.deepEqual([first.items.length,second.items.length,third.items.length,third.next],[40,40,5,null]);
  const all = [...first.items,...second.items,...third.items];
  assert.deepEqual(all.map(item=>item.operationId),["pending:84",...Array.from({length:84},(_,i)=>"pending:"+i)]);
  assert.equal(all[1].imageCount,1);
  assert.equal(all[1].text,"");
  assert.ok(all[3].text.length<=513);
  assert.doesNotMatch(JSON.stringify(all), /fixtureSecret|fixtureToken|private|source_json/);
  assert.ok(plans.some(p=>p.includes("pending_user_messages_order")));
  assert.ok(plans.every(p=>!/(SCAN (a|q|session_message_queues)\b|USE TEMP B-TREE)/.test(p)),plans.join(","));
  const onlyQueue = readSessionSync({...measured,getSession:assert.fail},sessionId,initial.revision);
  assert.equal(trace.length,4); // previous queue page + head + bounded change journal
  assert.ok(onlyQueue.changes.flatMap(row=>row.ops).every(op=>op.op==="queue.update"));
  assert.doesNotMatch(JSON.stringify(onlyQueue),/identical|fixtureToken|fixtureSecret/);
  const legacy = store.sessionTimelineChangesAfter(sessionId,revision);
  assert.ok(legacy.changes.every(c=>c.operation==="delete" && !c.item));
  assert.equal(store.getTimelineItemWindow(sessionId,{anchorId:"pending:40"}),null);
  assert.deepEqual(readSessionSync(store,sessionId,null).page.items.map(i=>i.id),initial.page.items.map(i=>i.id));
  assert.equal(store.getLatestTimelineItemWindow(sessionId,{limit:2}).items.length,2);
  for(const status of statuses.slice(0,5)) assert.ok(initial.page.items.some(i=>i.id==="keep-"+statuses.indexOf(status)));
  startQueueMessage(store,store.getAgentTask("pending:84"),new Date().toISOString());
  assert.equal(read().count,84);
  const after=readSessionSync(store,sessionId,onlyQueue.revision);
  assert.ok(after.changes.some(row=>row.ops.some(op=>op.op==="message.upsert"&&op.messageId==="pending:84")));
  assert.equal(readSessionSync(store,sessionId,null).page.items.at(-1).id,"pending:84");
  t.diagnostic("85 messages, queue page 1/2/3 = 2 SELECTs each, empty = 1, queue-only delta = 2. "+
    [...new Set(plans)].filter(plan=>plan.includes("pending_user_messages_order")).join("; "));
});
