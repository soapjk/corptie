import assert from "node:assert/strict";
import test from "node:test";
import { Readable } from "node:stream";
import { ClientDeviceGateway } from "../src/application/clientDeviceGateway.mjs";
import { ClientSessionAPI } from "../src/application/clientSessionAPI.mjs";
import { workspacePath } from "../src/application/hostWorkspaceRelay.mjs";

const desktop = { deviceId: "desktop-session-sync", desktopOwner: true, serverId: "target" };
const remote = { deviceId: "remote", sshWorkspace: true, serverId: "target" };
const root = "/client/v1/sessions/logical:a";
const withdraw = "/messages/message:a/withdraw";

function fixture(identity = desktop) {
  const calls = [];
  const sessionAPI = new ClientSessionAPI({
    store: { getSessionItem: async () => ({ type: "userMessage", withdrawnMessage: { text: "draft",
      images: [{ referenceId: "image:1", originalPath: "private" }] } }) },
    messageStore: { initializeReliableMessageSchema() {} }, imageUploads: {},
    readSession: async id => {
      assert.equal(id, "logical:a");
      return { session: {}, sessionId: "session:a", logical: { logicalSessionId: id, routingVersion: 4 } };
    },
    withdrawUserMessage: async (id, messageId) => {
      calls.push([id, messageId]);
      return { schemaVersion: 1, messageId, status: "withdrawn" };
    },
    manageTurnChanges: async (...args) => { calls.push(args); return { ok: true, tool: "git" }; },
    inspector: { readScope() {}, command: async () => { calls.push("ability"); return { ok: true }; } }
  });
  const gateway = Object.assign(Object.create(ClientDeviceGateway.prototype), {
    authenticateRequest: () => identity, sessionAPI, sockets: new Map(), resourceWritesAllowed: true, inspectorEvents: { invalidate() {} }
  });
  async function dispatch(path, input = {}, method = "POST", headers = {}) {
    const request = Object.assign(Readable.from([Buffer.from(JSON.stringify(input))]), {
      method, url: root + path, headers: { "content-type": "application/json", ...headers }
    });
    let status, body;
    await gateway.handle(request, { writeHead: code => { status = code; }, end: data => { body = JSON.parse(data); } });
    return { status, body };
  }
  return { dispatch, gateway, sessionAPI, calls };
}

for (const identity of [desktop, remote, { deviceId: "phone", pairedDevice: true, serverId: "target" },
  { deviceId: "cloud", pairedDevice: true, cloudWorkspace: true, serverId: "target" }]) {
  test(identity.deviceId + " uses one owner-bound route for withdrawal, restoration, review and undo", async () => {
    const { dispatch, calls } = fixture(identity);
    assert.equal((await dispatch(withdraw)).body.status, "withdrawn");
    assert.deepEqual(calls[0], ["session:a", "message:a"]);
    assert.deepEqual((await dispatch(withdraw + "n", {}, "GET")).body,
      { schemaVersion: 1, messageId: "message:a", text: "draft", images: [{ referenceId: "image:1" }] });
    for (const action of ["undo", "review"]) {
      const path = "/turns/turn:a/changes/" + action;
      assert.equal(workspacePath("POST", root + path), true);
      assert.equal((await dispatch(path, { expectedRoutingVersion: 3 })).body.code, "STALE_SESSION_ROUTE");
      assert.equal((await dispatch(path, { expectedRoutingVersion: 4 })).body.tool, "git");
      assert.deepEqual(calls.at(-1), ["session:a", "turn:a", action,
        { source: "device", expectedLogicalSessionId: "logical:a", expectedRoutingVersion: 4 }]);
    }
    assert.equal(calls.length, 3);
  });
}

test("relay and gateway reject invalid scope, stale devices, browser writes and preview mutations", async () => {
  assert.equal(workspacePath("POST", root + withdraw), true);
  assert.equal(workspacePath("GET", root + withdraw + "n"), true);
  assert.equal(workspacePath("GET", root + withdraw), false);
  assert.equal(workspacePath("POST", root + "/messages/%2e%2e/withdraw"), false);
  assert.equal(workspacePath("POST", root + "/inspector/commands"), true);
  const { dispatch, gateway, sessionAPI, calls } = fixture(remote);
  const phone = fixture({ deviceId: "paired" });
  assert.equal((await phone.dispatch(withdraw)).status, 403);
  await assert.rejects(sessionAPI.ownerOperation(remote, "logical:a", "message:a", "withdraw", null,
    () => ({ ...remote, serverId: "other" })), { code: "DEVICE_AUTH_CHANGED" });
  sessionAPI.withdrawUserMessage = async () => { throw Object.assign(new Error("dispatched"),
    { code: "MESSAGE_MAY_HAVE_BEEN_RECEIVED", status: 409, statusCode: 409 }); };
  assert.equal((await dispatch(withdraw)).body.code, "MESSAGE_MAY_HAVE_BEEN_RECEIVED");
  gateway.resourceWritesAllowed = false;
  for (const path of [withdraw, "/turns/turn:a/changes/undo", "/inspector/commands", "/composer"]) {
    assert.equal((await dispatch(path)).body.code, "CAPABILITY_UNAVAILABLE");
    assert.equal((await dispatch(path, {}, "POST", { origin: "https://example.invalid" })).body.code, "REQUEST_NOT_ALLOWED");
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(phone.calls, []);
});
