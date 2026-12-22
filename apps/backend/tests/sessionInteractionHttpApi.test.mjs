import assert from "node:assert/strict";
import test from "node:test";
import { handleSessionInteractionHttpRequest } from "../src/application/sessionInteractionHttpApi.mjs";

function fixture() {
  const calls = [];
  const record = (name, result) => async (...args) => { calls.push([name, ...args]); return result; };
  const reference = { sessionId: "stored", logicalSessionId: "logical" };
  const image = { mimeType: "image/png", byteLength: 3, data: Buffer.from([1, 2, 3]) };
  const dependencies = {
    sendUnifiedSessionMessage: record("message", { accepted: true }),
    userMessageCommandSource: () => ({ type: "desktop", commandId: "command" }),
    requireSessionReference: (id) => { calls.push(["reference", id]); return reference; },
    chatResourceService: {
      importImage: record("import", { managedPath: "image.png" }),
      readImage: record("image", image),
      removeUnsentImage: record("remove", { removed: true })
    },
    interruptUnifiedSession: record("interrupt", { id: "stored" }),
    cancelQueuedUserMessage: record("cancel", { operationId: "work:one", status: "cancelled" }),
    withdrawUserMessage: record("withdraw", { schemaVersion: 1, messageId: "message:one", status: "withdrawn" }),
    deleteUserMessage: record("delete", { schemaVersion: 1, messageId: "message:one", status: "deleted" }),
    respondUnifiedSessionApproval: record("approval", { id: "stored" }),
    respondUnifiedSessionUserInput: record("input", { id: "stored" }),
    readJson: async (request) => { if (request.body instanceof Error) throw request.body; return request.body; },
    sendJson: (response, status, body) => response.resolve({ status, body }),
    unifiedErrorStatus: (error) => error.statusCode ?? 400
  };
  function dispatch(path, method = "POST", body = {}) {
    let resolve;
    const result = new Promise((done) => { resolve = done; });
    const response = {
      resolve,
      writeHead(status, headers) { this.status = status; this.headers = headers; },
      end(data) { resolve({ status: this.status, headers: this.headers, data }); }
    };
    const handled = handleSessionInteractionHttpRequest({ ...dependencies,
      request: { method, body, headers: { "x-corptie-message-trace-id": "trace:test" } }, response,
      url: new URL(path, "http://localhost") });
    return { handled, result };
  }
  return { calls, dependencies, reference, image, dispatch };
}

test("message dispatch retains source, trace and accepted response", async () => {
  const f = fixture();
  const body = { text: "hello", commandId: "command" };
  assert.deepEqual(await f.dispatch("/sessions/public%2Fid/messages", "POST", body).result,
    { status: 202, body: { accepted: true } });
  const [name, id, input, source, options] = f.calls[0];
  assert.equal(name, "message");
  assert.equal(id, "public/id");
  assert.equal(input, body);
  assert.deepEqual(source, { type: "desktop", commandId: "command" });
  assert.equal(options.latencyTrace.traceId, "trace:test");
  assert.equal(options.latencyTrace.sessionId, "public/id");
  assert.equal(options.text, "hello");
});

test("queued message cancellation targets the exact Session and work item", async () => {
  const f = fixture();
  assert.deepEqual(await f.dispatch("/sessions/public%2Fid/queued-messages/work%3Aone/cancel").result,
    { status: 200, body: { task: { operationId: "work:one", status: "cancelled" } } });
  assert.deepEqual(f.calls, [["cancel", "public/id", "work:one", false]]);
  await f.dispatch("/sessions/public%2Fid/queued-messages/work%3Aone/end-receipt-wait").result;
  assert.deepEqual(f.calls[1], ["cancel", "public/id", "work:one", true]);
});

test("message deletion decodes exact identities and preserves refusal status", async () => {
  const f = fixture();
  assert.equal((await f.dispatch("/sessions/public%2Fid/messages/message%3Aone", "DELETE").result).status, 200);
  assert.deepEqual(f.calls, [["delete", "public/id", "message:one"]]);
  f.dependencies.deleteUserMessage = () => { throw Object.assign(new Error("unsafe"), {code: "MESSAGE_MAY_HAVE_BEEN_RECEIVED", status: 409}); };
  const denied = await f.dispatch("/sessions/public%2Fid/messages/message%3Aone", "DELETE").result;
  assert.equal(denied.status, 409);
  assert.equal(denied.body.code, "MESSAGE_MAY_HAVE_BEEN_RECEIVED");
});

test("message failures retain request/dispatch stages without logging raw error text", async (t) => {
  const f = fixture();
  const logs = [];
  t.mock.method(console, "error", (line) => logs.push(JSON.parse(line.slice(line.indexOf("{")))));
  const invalid = await f.dispatch("/sessions/public/messages", "POST", new SyntaxError("private input")).result;
  assert.equal(invalid.status, 400);
  assert.deepEqual(f.calls, []);
  assert.equal(logs[0].failureStage, "request_parse");
  f.dependencies.sendUnifiedSessionMessage = async () => { throw Object.assign(new Error("private error"), {
    statusCode: 409, code: "CONFLICT", details: { retryable: true }
  }); };
  assert.deepEqual(await f.dispatch("/sessions/public/messages").result,
    { status: 409, body: { error: "private error", code: "CONFLICT", traceId: "trace:test", details: { retryable: true } } });
  assert.equal(logs[1].failureStage, "message_dispatch");
  assert.ok(!JSON.stringify(logs).includes("private"));
});

test("image operations preserve reference resolution, binary headers and managed removal", async () => {
  const f = fixture();
  assert.equal((await f.dispatch("/sessions/public/images", "POST", { image: "data" }).result).status, 201);
  assert.deepEqual(f.calls[1], ["import", f.reference, { image: "data" }]);
  assert.deepEqual(await f.dispatch("/sessions/public/images?path=images%2Fa.png", "GET").result, {
    status: 200,
    headers: { "content-type": "image/png", "content-length": 3, "cache-control": "private, max-age=31536000, immutable" },
    data: f.image.data
  });
  assert.deepEqual(f.calls[3], ["image", f.reference, "images/a.png", { expectedPin: null }]);
  assert.equal((await f.dispatch("/sessions/public/images", "DELETE", { managedPath: "images/a.png" }).result).status, 200);
  assert.deepEqual(f.calls[5], ["remove", f.reference, "images/a.png"]);
  f.dependencies.requireSessionReference = () => { throw Object.assign(new Error("missing"), { statusCode: 404, code: "SESSION_NOT_FOUND" }); };
  assert.equal((await f.dispatch("/sessions/public/images", "GET").result).status, 404);
});

test("image import forwards the stable identifier and digest and preserves content conflicts", async () => {
  const f = fixture();
  const input = { sourcePath: "/private/draft.png", preserveOriginal: false,
    importId: "message-0", sha256: "a".repeat(64) };
  assert.equal((await f.dispatch("/sessions/public/images", "POST", input).result).status, 201);
  assert.deepEqual(f.calls[1], ["import", f.reference, input]);
  f.dependencies.chatResourceService.importImage = async () => {
    throw Object.assign(new Error("Conflicting image content"), { code: "CHAT_IMAGE_IMPORT_CONFLICT", statusCode: 409 });
  };
  const conflict = await f.dispatch("/sessions/public/images", "POST", input).result;
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.code, "CHAT_IMAGE_IMPORT_CONFLICT");
});

test("interrupt tolerates malformed bodies while approvals preserve supplied source", async () => {
  const f = fixture();
  assert.equal((await f.dispatch("/sessions/public/interrupt", "POST", new SyntaxError("invalid")).result).status, 200);
  assert.deepEqual(f.calls[0], ["interrupt", "public", { type: "desktop" }]);
  const input = { source: { type: "test" }, approved: true };
  await f.dispatch("/sessions/public/actions/approve", "POST", input).result;
  assert.deepEqual(f.calls[1], ["approval", "public", input, input.source]);
  await f.dispatch("/sessions/public/actions/user-input", "POST", input).result;
  assert.deepEqual(f.calls[2], ["input", "public", input, { type: "desktop" }]);
  assert.equal((await f.dispatch("/sessions/public/actions/approve", "POST", new SyntaxError("invalid")).result).status, 400);
  assert.equal(f.calls.length, 3);
});

test("unmatched interaction paths and methods fall through", () => {
  const f = fixture();
  for (const [path, method] of [["/other", "POST"], ["/sessions/public/images", "PATCH"], ["/sessions/public/messages", "GET"]]) {
    assert.equal(f.dispatch(path, method).handled, false);
  }
  assert.deepEqual(f.calls, []);
});

test("withdrawal routes exact identities and preserves the claim-race refusal", async () => {
  const f = fixture();
  assert.equal((await f.dispatch("/sessions/public%2Fid/messages/message%3Aone/withdraw").result).status, 200);
  assert.deepEqual(f.calls, [["withdraw", "public/id", "message:one"]]);
  f.dependencies.withdrawUserMessage = () => { throw Object.assign(new Error("already dispatched"), { code: "MESSAGE_MAY_HAVE_BEEN_RECEIVED", status: 409 }); };
  const denied = await f.dispatch("/sessions/public%2Fid/messages/message%3Aone/withdraw").result;
  assert.equal(denied.status, 409);
  assert.equal(denied.body.code, "MESSAGE_MAY_HAVE_BEEN_RECEIVED");
});

test('message receipt awaits its Worker port and never resolves Session authority on the HTTP thread',async()=>{
  const f=fixture();
  f.dependencies.requireSessionReference = () => assert.fail("receipt resolved Session on the HTTP thread");
  f.dependencies.store = new Proxy({}, { get: () => assert.fail("receipt read Store on the HTTP thread") });
  f.dependencies.readSessionMessageReceipt = async (sessionId, messageId) => {
    f.calls.push(["receipt", sessionId, messageId]);
    if (sessionId === "other") throw Object.assign(new Error("absent"), { code: "MESSAGE_NOT_RECEIVED", statusCode: 404 });
    return { accepted:true, queued:false, messageId, deliveryId:'delivery', sessionId, status:'processing' };
  };
  const receipt=await f.dispatch('/sessions/logical%3Asession/messages/message%3Aone/receipt','GET').result;
  assert.deepEqual(receipt, { status:200, body:{ accepted:true, queued:false, messageId:'message:one',
    deliveryId:'delivery', sessionId:'logical:session', status:'processing' } });
  assert.deepEqual(f.calls, [["receipt", "logical:session", "message:one"]]);
  const other=await f.dispatch('/sessions/other/messages/message%3Aone/receipt','GET').result;
  assert.deepEqual(other, { status:404, body:{ code:'MESSAGE_NOT_RECEIVED' } });
});

test('receipt failures never authorize resend unless the snapshot proved no receipt exists', async () => {
  const f = fixture();
  for (const code of ['BACKGROUND_READ_TIMEOUT', 'TIMELINE_READ_QUEUE_TIMEOUT', 'TIMELINE_READ_WORKER_EXITED', 'SQLITE_BUSY', 'UNKNOWN_FAILURE']) {
    f.dependencies.readSessionMessageReceipt = async () => { throw Object.assign(new Error("private details"), { code, statusCode:404 }); };
    assert.deepEqual(await f.dispatch('/sessions/session/messages/message/receipt','GET').result,
      { status:503, body:{code} });
  }
  f.dependencies.readSessionMessageReceipt = async () => { throw Object.assign(new Error("missing"), {code:'SESSION_NOT_FOUND'}); };
  assert.deepEqual(await f.dispatch('/sessions/session/messages/message/receipt','GET').result,
    { status:404, body:{code:'SESSION_NOT_FOUND'} });
  for (const value of [null, {}, {accepted:true,sessionId:'another',messageId:'message',deliveryId:'d',status:'queued'}]) {
    f.dependencies.readSessionMessageReceipt = async () => value;
    assert.deepEqual(await f.dispatch('/sessions/session/messages/message/receipt','GET').result,
      { status:503, body:{code:'MESSAGE_RECEIPT_UNAVAILABLE'} });
  }
  assert.deepEqual(await f.dispatch('/sessions/%ZZ/messages/message/receipt','GET').result,
    { status:400, body:{code:'MESSAGE_RECEIPT_INPUT_INVALID'} });
});
