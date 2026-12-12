import assert from "node:assert/strict";
import test from "node:test";

import { handleEntityHttpRequest } from "../src/application/entityHttpApi.mjs";
import { DESKTOP_TASK_CREATOR } from '../src/contracts/projectSessionStartCommand.mjs';

function request(method, path, body = {}) {
  return {
    method,
    headers: { "x-corptie-logical-session-id": "session:source" },
    url: `http://localhost${path}`,
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)); }
  };
}

function response() {
  let resolveFinished;
  const finished = new Promise((resolve) => { resolveFinished = resolve; });
  return {
    statusCode: 0, body: null, headersSent: false, finished,
    writeHead(statusCode) { this.statusCode = statusCode; },
    end(body) { this.body = body ? JSON.parse(body) : null; this.headersSent = true; resolveFinished(); }
  };
}

async function call(method, path, body, callbacks = {}) {
  const req = request(method, path, body);
  if (callbacks.scoped) req.socket={remoteAddress:'127.0.0.1'};
  if (callbacks.desktop) { req.headers = {}; req.socket = {remoteAddress:'127.0.0.1'}; }
  const res = response();
  const handled = handleEntityHttpRequest({
    request: req,
    response: res,
    url: new URL(req.url),
    projectService: { store: callbacks.store ?? {} },
    startProjectSession: callbacks.start,
    getTaskStartup: callbacks.get,
    taskStartupRecovery: callbacks.recovery,
    getSessionStartupBinding: callbacks.session
  });
  await res.finished;
  return { handled, statusCode: res.statusCode, body: res.body };
}

test("startup recovery routes derive source identity from the header and reject injected runtime fields", async () => {
  const calls = [];
  const recovery = async (input, retry) => { calls.push({ input, retry }); return { taskId: input.taskId, status: "failed" }; };
  const read = await call("GET", "/tasks/task%3Achild/startup-recovery", {}, { recovery });
  assert.equal(read.statusCode, 200);
  const retry = await call("POST", "/tasks/task%3Achild/startup-recovery", { startupOperationId: "startup:failed" }, { recovery });
  assert.equal(retry.statusCode, 200);
  assert.deepEqual(calls, [
    { input: { taskId: "task:child", sourceSessionId: "session:source" }, retry: false },
    { input: { taskId: "task:child", sourceSessionId: "session:source", startupOperationId: "startup:failed" }, retry: true }
  ]);
  const rejected = await call("POST", "/tasks/task%3Achild/startup-recovery", { providerId: "forged" }, { recovery });
  assert.equal(rejected.statusCode, 400);
  assert.equal(calls.length, 2);
});

test('logical desktop recovery and start use authenticated local actor, preserving resource and receipt', async () => {
  const owner={logicalSessionId:'logical:one',taskId:'task:one',projectId:'p'};
  const store={getSessionOwnership:()=>owner};
  const recovery=async input=>{ assert.equal(input.sourceSessionId,DESKTOP_TASK_CREATOR);
    assert.equal(input.taskId,'task:one'); return {taskId:'task:one',startupOperationId:'original',status:'ready'}; };
  const recovered=await call('GET','/sessions/logical%3Aone/startup-recovery',{}, {desktop:true,store,recovery});
  assert.equal(recovered.statusCode,200);
  assert.equal(recovered.body.logicalSessionId,'logical:one');
  assert.equal(recovered.body.startupOperationId,'original');
  const receipt={startupOperationId:'original',receiptHash:'original-hash'};
  const started=await call('POST','/sessions/logical%3Aone/start',{
    taskId:'task:one',sourceSessionId:'untrusted-body',idempotencyKey:'original-key'
  },{desktop:true,store,start:async input=>{
    assert.equal(input.sourceSessionId,DESKTOP_TASK_CREATOR);
    assert.equal(input.idempotencyKey,'original-key');
    return {status:'ready',idempotentReplay:true,session:{id:'s'},receipt};
  }});
  assert.equal(started.statusCode,200);
  assert.deepEqual(started.body.start.receipt,receipt);
  const wrong=await call('POST','/sessions/logical%3Aone/start',{taskId:'another'},
    {desktop:true,store,start:()=>{throw new Error('must not dispatch');}});
  assert.equal(wrong.statusCode,409);
});

test("POST start returns only the authoritative ready receipt and polling exposes the same receipt", async () => {
  const ready = {
    status: "ready", idempotentReplay: false,
    session: { id: "provider:one", taskId: "task:one" },
    receipt: { schemaVersion: 2, status: "ready", startupOperationId: "startup:one", receiptHash: "hash" }
  };
  let startInput = null;
  const started = await call("POST", "/tasks/task%3Aone/start", {
    taskId: "task:one",
    assigneeAgentId: "agent:worker",
    providerId: "codex-app-server", idempotencyKey: "start:one", sourceSessionId: "session:source"
  }, {
    start: (input) => { startInput = input; return ready; }
  });
  assert.equal(started.handled, true);
  assert.equal(started.statusCode, 201);
  assert.deepEqual(started.body, {
    session: ready.session,
    start: { status: "ready", idempotentReplay: false, receipt: ready.receipt }
  });
  assert.equal(startInput.taskId, "task:one");
  assert.equal(startInput.assigneeAgentId, "agent:worker");
  assert.equal(startInput.sourceSessionId, "session:source");
  assert.equal(Object.hasOwn(startInput, "path"), false);
  assert.equal(Object.hasOwn(startInput, "worktreeId"), false);

  const polled = await call(
    "GET",
    "/tasks/task%3Aone/startup/startup%3Aone",
    {},
    { get: (input) => {
      assert.deepEqual(input, { taskId: "task:one", startupOperationId: "startup:one" });
      return ready;
    } }
  );
  assert.equal(polled.statusCode, 200);
  assert.deepEqual(polled.body, ready);
});

test("logical Session startup-binding endpoint exposes the same ready receipt", async () => {
  const ready = { status: "ready", receipt: { schemaVersion: 2, status: "ready", receiptHash: "hash" } };
  const result = await call("GET", "/sessions/session%3Aone/startup-binding", {}, {
    session: (id) => { assert.equal(id, "session:one"); return ready; }
  });
  assert.equal(result.statusCode, 200);
  assert.deepEqual(result.body, ready);
});

test("start API rejects client-selected Workspace identity fields", async () => {
  const result = await call("POST", "/tasks/task%3Aone/start", {
    taskId: "task:one",
    assigneeAgentId: "agent:worker", providerId: "codex-app-server",
    idempotencyKey: "start:one", sourceSessionId: "session:source", worktreeId: "worktree:forged"
  }, { start: () => { throw new Error("must not run"); } });
  assert.equal(result.statusCode, 400);
  assert.equal(result.body.code, "UNKNOWN_START_FIELD");
});

test("start API returns a ready replay as 200 and rejects legacy Agent aliases", async () => {
  const ready = {
    status: "ready", idempotentReplay: true,
    receipt: { schemaVersion: 2, status: "ready", startupOperationId: "startup:one", receiptHash: "hash" }
  };
  const replay = await call("POST", "/tasks/task%3Aone/start", {
    taskId: "task:one",
    assigneeAgentId: "agent:worker",
    providerId: "codex-app-server", idempotencyKey: "start:one", sourceSessionId: "session:source"
  }, { start: () => ({ ...ready, session: { id: "provider:one", taskId: "task:one" } }) });
  assert.equal(replay.statusCode, 200);
  assert.deepEqual(replay.body, {
    session: { id: "provider:one", taskId: "task:one" },
    start: { status: "ready", idempotentReplay: true, receipt: ready.receipt }
  });

  const legacy = await call("POST", "/tasks/task%3Aone/start", {
    taskId: "task:one", agentId: "agent:worker", providerId: "codex-app-server",
    idempotencyKey: "start:one", sourceSessionId: "session:source"
  }, { start: () => { throw new Error("must not run"); } });
  assert.equal(legacy.statusCode, 400);
  assert.equal(legacy.body.code, "UNKNOWN_START_FIELD");
});

test('canonical worker startup keeps desktop source scoped and redacts provider internals',async()=>{
  const store={getSessionOwnership:()=>({logicalSessionId:'logical:work',workResourceId:'task:work',
    id:'task:work',projectId:'p',taskId:null,sessionKind:'worker'})};
  const opts={store,scoped:true,start:async input=>{
    assert.equal(input.sourceSessionId,'session:source');
    return {status:'ready',session:{id:'session:product',external:{threadId:'private'},rawStatus:{secret:'private'}},
      receipt:{receiptHash:'original',providerResourceId:'private',taskId:input.taskId}};
  }};
  const url='/sessions/logical%3Awork/start';
  const result=await call('POST',url,{taskId:'task:work',sourceSessionId:'session:source'},opts);
  assert.equal(result.statusCode,201);
  assert.equal(result.body.session.logicalSessionId,'logical:work');
  assert.equal(result.body.start.receipt.receiptHash,'original');
  assert.doesNotMatch(JSON.stringify(result.body),/private/);
  assert.equal((await call('POST',url,{taskId:'task:work',sourceSessionId:DESKTOP_TASK_CREATOR},opts)).statusCode,403);
});

test('creation operation recovery never trusts a Task ID from the client',async()=>{
  const store={getDesktopSessionCreation:key=>key==='create:one'?{id:'task:one',logicalSessionId:'logical:one'}:null};
  const opts={desktop:true,store,recovery:async input=>{
    assert.deepEqual(input,{taskId:'task:one',sourceSessionId:DESKTOP_TASK_CREATOR});
    return {startupOperationId:'startup:one',status:'failed',canRetry:true};
  }};
  const result=await call('GET','/desktop/creation-operations/create%3Aone',{},opts);
  assert.equal(result.body.logicalSessionId,'logical:one');
  assert.equal(result.body.startupOperationId,'startup:one');
  assert.equal((await call('GET','/desktop/creation-operations/task%3Aone',{},opts)).statusCode,404);
});
