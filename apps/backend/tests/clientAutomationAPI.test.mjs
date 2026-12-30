import assert from "node:assert/strict";
import test from "node:test";
import { Readable } from "node:stream";
import { ClientDeviceGateway } from "../src/application/clientDeviceGateway.mjs";
import { deviceError } from "../src/application/clientDeviceAuthority.mjs";

function fixture() {
  const row = { automationId: "scheduled_task:1", name: "Check", logicalSessionId: "logical:target", status: "active",
    resourceVersion: 9, environment: "development", message: { text: "private" }, events: [{ command: "private" }],
    runs: Array.from({ length: 25 }, (_, i) => ({ runId: "run:" + i, status: "completed", scheduledFor: new Date(i * 1000).toISOString(),
      error: "private", stages: ["private"] })) };
  const calls = [], receipts = new Map();
  const record = status => async (key, actor, options) => {
    calls.push({ key, actor, options });
    return { status, private: "private" };
  };
  const api = { inFlight: new Set(), inspector: {
    readScope: async logicalSessionId => ({ logicalSessionId, sessionId: "session:1" }),
    schedules: { environment: "development", get: async () => row, runNow: record("queued"), resume: record("active"), cancel: record("cancelled") }
  }, messageStore: {
    async claimClientCommandReceipt({ principal, requestId, fingerprint, kind }) {
      const key = principal + ":" + requestId, previous = receipts.get(key);
      if (previous && previous.fingerprint !== fingerprint) throw deviceError("IDEMPOTENCY_CONFLICT", 409);
      if (!previous) receipts.set(key, { kind, requestId, fingerprint });
      return { inserted: !previous };
    }
  }, async update(principal, requestId, status, errorCode, commandResult) {
    Object.assign(receipts.get(principal + ":" + requestId), { status, errorCode, commandResult });
  }, async receipt(identity, requestId) {
    return receipts.get(identity.deviceId + ":" + requestId);
  } };
  const device = { deviceId: "paired-1", serverId: "server", pairedDevice: true };
  const gateway = Object.assign(Object.create(ClientDeviceGateway.prototype), {
    sessionAPI: api, readAPI: {}, controlAPI: {}, sockets: new Map(), resourceWritesAllowed: true, detailWritesAllowed: true,
    authenticateRequest: () => device
  });
  async function call(input, url = "/client/v1/control/automations/scheduled_task%3A1") {
    const request = Object.assign(Readable.from(input == null ? [] : [Buffer.from(JSON.stringify(input))]),
      { url, headers: { "content-type": "application/json" }, socket: { encrypted: true }, method: input == null ? "GET" : "POST" });
    const response = { writeHead(code) { this.code = code; }, end(bytes) { this.body = JSON.parse(bytes); } };
    await gateway.handle(request, response);
    return response;
  }
  const command = { action: "run", requestId: "request-01", expectedResourceVersion: 9, logicalSessionId: "logical:target", confirmed: true };
  return { gateway, api, row, device, call, calls, command };
}

test("paired gateway filters schedules and bounds recent runs, including a read-only host", async () => {
  const f = fixture();
  assert.equal((await f.call(null, "/client/v1/capabilities")).body.automationDetails, true);
  const { body, code } = await f.call();
  assert.equal(code, 200);
  assert.deepEqual(body.actions, ["run","cancel"]);
  assert.equal(body.runs.length, 20);
  assert.equal(body.runCount, 25);
  assert.equal(body.runs[0].runId, "run:24");
  assert.ok(!JSON.stringify(body).includes("private"));
  f.row.runs[0].status = "running";
  assert.deepEqual((await f.call()).body.actions, ["cancel"]);
  f.gateway.detailWritesAllowed = false;
  assert.deepEqual((await f.call()).body.actions, []);
  assert.equal((await f.call(f.command)).code, 403);
  f.gateway.detailWritesAllowed = true;
  f.gateway.resourceWritesAllowed = false;
  assert.equal((await f.call(f.command)).code, 403);
  assert.equal(f.calls.length, 0);
});

test("automation receipts deduplicate and refuse stale targets or forbidden fields", async () => {
  const { call, calls, command, row } = fixture();
  const first = await call(command);
  assert.equal(first.code, 202);
  assert.deepEqual(first.body.commandResult, { id: row.automationId, status: "queued" });
  assert.deepEqual((await call(command)).body, first.body);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { key: row.automationId, actor: { type: "user", id: "user:paired-device:paired-1" },
    options: { expectedResourceVersion: 9 } });
  assert.equal((await call({ ...command, action: "cancel" })).code, 409);
  for (const override of [{ confirmed: false }, { action: "pause" }, { sourceId: "admin" }, { expectedResourceVersion: null }]) {
    assert.equal((await call({ ...command, ...override })).code, 400);
  }
  const stale = await call({ ...command, requestId: "request-02", expectedResourceVersion: 8 });
  assert.equal(stale.body.status, "rejected");
  assert.equal(stale.body.errorCode, "AUTOMATION_CHANGED");
  assert.equal((await call({ ...command, requestId: "request-03", logicalSessionId: "other" })).body.status, "rejected");
  assert.equal(calls.length, 1);
  row.status = "error";
  assert.deepEqual((await call()).body.actions, ["resume","cancel"]);
  assert.equal((await call({ ...command, action: "resume", requestId: "request-04" })).body.commandResult.status, "active");
  assert.equal((await call({ ...command, action: "cancel", requestId: "request-05" })).body.commandResult.status, "cancelled");
});

test("device revocation during preflight and out-of-scope Automation never dispatch", async () => {
  const f = fixture();
  f.row.environment = "other";
  assert.equal((await f.call()).code, 404);
  f.row.environment = "development";
  f.api.inspector.readScope = async () => ({ logicalSessionId: "wrong" });
  assert.equal((await f.call()).code, 404);
  f.api.inspector.readScope = async logicalSessionId => {
    f.gateway.authenticateRequest = () => { throw deviceError("INVALID_CREDENTIAL", 401); };
    return { logicalSessionId, sessionId: "session:1" };
  };
  assert.equal((await f.call(f.command)).code, 401);
  assert.deepEqual(f.calls, []);
});

test("automation history follows a stable run cursor and never leaks private payloads",async () => {
  const f = fixture();
  const first = await f.call();
  assert.equal(first.body.nextRunCursor,"run:5");
  const route = "/client/v1/control/automations/scheduled_task%3A1?beforeRun=";
  const next = await f.call(null,route + encodeURIComponent(first.body.nextRunCursor));
  assert.equal(next.code,200);
  assert.deepEqual(next.body.runs.map(r => r.runId),["run:4","run:3","run:2","run:1","run:0"]);
  assert.equal(next.body.nextRunCursor,undefined);
  assert.ok(!JSON.stringify(next.body).includes("private"));
  assert.equal((await f.call(null,route+"missing")).code,409);
  const duplicate = await f.call(null,route+"run%3A5&beforeRun=run%3A4");
  assert.equal(duplicate.code,403);
  assert.equal(duplicate.body.code,"REQUEST_NOT_ALLOWED");
});

test("automation edit preserves private instructions, checks versions and only permits timing fields",async () => {
  const f = fixture();
  Object.assign(f.row,{scheduleType:"interval",sourceType:"user",intervalSeconds:1800,timezone:"Asia/Shanghai"});
  f.api.inspector.schedules.update = async (id,patch,actor) => {
    f.calls.push({id,patch,actor});
    return {status:"active",message:"private"};
  };
  const edit = {name:"Later",timezone:"Asia/Shanghai",runAt:new Date(Date.now()+3600000).toISOString(),
    expiresAt:null,intervalSeconds:3600,misfirePolicy:"skip"};
  const command = {...f.command,action:"edit",edit};
  assert.equal((await f.call()).body.canEdit,true);
  assert.equal((await f.call({...command,edit:{...edit,message:"override"}})).code,400);
  assert.equal((await f.call({...command,edit:{...edit,intervalSeconds:1}})).code,400);
  assert.equal((await f.call({...command,requestId:"stale-command",expectedResourceVersion:3})).body.errorCode,"AUTOMATION_CHANGED");
  assert.equal(f.calls.length,0);
  const result = await f.call(command);
  assert.equal(result.code,202);
  assert.deepEqual(result.body.commandResult,{id:f.row.automationId,status:"active"});
  await f.call(command);
  assert.equal(f.calls.length,1);
  assert.deepEqual(f.calls[0].patch,{...edit,resourceVersion:9});
  assert.equal(f.row.message.text,"private");
});

test("only an unclaimed failed automation offers explicit takeover",async () => {
  const f = fixture();
  f.row.status = "error";
  assert.equal((await f.call()).body.canTakeover,true);
  assert.equal((await f.call({...f.command,action:"takeover"})).body.commandResult.status,"active");
  assert.equal(f.calls[0].options.takeover,true);
  f.row.sourceType = "user";
  assert.equal((await f.call()).body.canTakeover,false);
  assert.equal((await f.call({...f.command,action:"takeover",requestId:"another-takeover"})).body.status,"rejected");
  assert.equal(f.calls.length,1);
});
