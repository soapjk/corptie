import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { handleDesktopChatCreation } from "../src/application/desktopChatCreationHttp.mjs";
import { ClientSessionAPI } from "./helpers/clientSessionTestAPI.mjs";

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "corptie-chat-create-"));
  const store = new CorptieStore({ dbPath: join(directory, "db.sqlite"), configPath: join(directory, "config.json") });
  await store.initialize();
  store.createAgent({ id: "agent:test", name: "Test" });
  const calls = [];
  const chatCreation = {
    options: () => ({ defaultProviderId: "provider:a",
      permissionDefaults: { sandbox: "read-only", approvalPolicy: "on-request", private: "hidden" }, providers: [
      { id: "provider:a", name: "A", available: true },
      { id: "provider:b", name: "B", available: true },
      { id: "provider:disabled", name: "Disabled", available: false }] }),
    create: async input => { calls.push(input); return { id: `session:${calls.length}`, title: input.title, cwd: "PRIVATE" }; }
  };
  const api = new ClientSessionAPI({ store, chatCreation });
  return { api, calls, chatCreation, store,
    close: async () => { await store.close(); await rm(directory, { recursive: true, force: true }); } };
}
const identity = { deviceId: "device:test" };
const input = { requestId: "chat-create-001", title: "New_Chat-v2", agentId: "agent:test", providerId: "provider:a" };

test("chat receipt carries the logical owner separately from the bound session", async t => {
  const f = await fixture();
  t.after(f.close);
  f.chatCreation.create = async () => ({ id: "session:physical", logicalSessionId: "logical:owner" });
  const receipt = await f.api.createChat(identity, input);
  assert.equal(receipt.entityResult.sessionId, "session:physical");
  assert.equal(receipt.entityResult.logicalSessionId, "logical:owner");
});

test("Chat creation exposes resources and is Provider-neutral, receipt-backed and replay-safe", async () => {
  const f = await fixture();
  try {
    const options = await f.api.chatCreationOptions();
    assert.equal(options.schemaVersion, 1);
    assert.equal(options.defaultRoleId, "agent:test");
    assert.deepEqual(options.permissionDefaults, { sandbox: "read-only", approvalPolicy: "on-request" });
    assert.ok(options.agents.some(agent => agent.id === "agent:test" && agent.name === "Test"));
    for (const providerId of ["provider:a", "provider:b"]) {
      const permissions = { sandbox: "read-only", approvalPolicy: "on-request" };
      const body = { ...input, providerId, permissions, requestId: `chat-create-${providerId.slice(-1)}` };
      const receipt = await f.api.createChat(identity, body);
      assert.equal(receipt.kind, "chat_create");
      assert.equal(receipt.status, "completed");
      assert.deepEqual(receipt.entityResult, { sessionId: `session:${f.calls.length}`, title: input.title });
      assert.equal(f.calls.at(-1).providerId, providerId);
      assert.equal(f.calls.at(-1).sandbox, permissions.sandbox);
      assert.equal(f.calls.at(-1).approvalPolicy, permissions.approvalPolicy);
      await assert.rejects(f.api.createChat(identity, { ...body, permissions: { ...permissions, sandbox: "workspace-write" } }),
        { code: "IDEMPOTENCY_CONFLICT" });
      assert.equal(f.calls.at(-1).deferToolHostFinalization, true);
      // Replaying an accepted intent must not depend on current Provider availability.
      const originalOptions = f.chatCreation.options;
      f.chatCreation.options = () => ({ providers: [] });
      assert.deepEqual(await f.api.createChat(identity, body), receipt);
      f.chatCreation.options = originalOptions;
      await assert.rejects(() => f.api.createChat(identity, { ...body, title: "Different" }), { code: "IDEMPOTENCY_CONFLICT" });
    }
    assert.equal(f.calls.length, 2);
    assert.equal(JSON.stringify(await f.api.receipt(identity, "chat-create-a")).includes("PRIVATE"), false);
  } finally { await f.close(); }
});

test("Chat creation validates input, rejects revoked credentials and unsupported resources without dispatch", async () => {
  const f = await fixture();
  try {
    for (const patch of [{ title: " " }, { title: "x".repeat(513) }, { cwd: "/private" }, { permissions: { sandbox: "danger-full-access", approvalPolicy: "on-request" } }, { requestId: "short" }]) {
      await assert.rejects(() => f.api.createChat(identity, { ...input, ...patch }), { code: "INVALID_CHAT_CREATION" });
    }
    for (const title of ["1Chat", "收益%", "Chat,One", "Chat。", "Chat\n", " Chat"]) {
      await assert.rejects(() => f.api.createChat(identity, { ...input, title }), { code: "INVALID_ENTITY_NAME" });
    }
    await assert.rejects(() => f.api.createChat(identity, input, () => { throw Object.assign(new Error(), { code: "INVALID_CREDENTIAL" }); }), { code: "INVALID_CREDENTIAL" });
    const disabled = await f.api.createChat(identity, { ...input, providerId: "provider:disabled" });
    assert.equal(disabled.status, "rejected");
    assert.equal(disabled.errorCode, "PROVIDER_CAPABILITY_UNAVAILABLE");
    const missing = await f.api.createChat(identity, { ...input, requestId: "chat-create-missing", agentId: "agent:missing" });
    assert.equal(missing.errorCode, "AGENT_NOT_FOUND");
    assert.equal(f.calls.length, 0);
    await assert.rejects(() => new ClientSessionAPI({ store: f.store }).chatCreationOptions(), { code: "CAPABILITY_UNSUPPORTED" });
  } finally { await f.close(); }
});

test("partial Chat creation failure remains uncertain and is never replayed", async () => {
  const f = await fixture();
  try {
    f.chatCreation.create = async () => { f.calls.push({}); throw new Error("lost result"); };
    const receipt = await f.api.createChat(identity, input);
    assert.equal(receipt.status, "unknown");
    assert.equal(receipt.errorCode, "CHAT_CREATION_UNCERTAIN");
    assert.deepEqual(await f.api.createChat(identity, input), receipt);
    assert.equal(f.calls.length, 1);
  } finally { await f.close(); }
});

test('local desktop creation reuses receipt journal and forwards model with an automatically unique temporary title', async () => {
  const f = await fixture();
  try {
    const body = { ...input, title: '新对话', model: 'gateway-model' };
    const local = { kind: 'local_user', principalId: 'local-user' };
    const receipt = await f.api.createChat(local, body);
    assert.equal(receipt.status, 'completed');
    assert.equal(f.calls[0].model, 'gateway-model');
    assert.equal(f.calls[0].autoUniqueTitle, true);
    assert.deepEqual(await f.api.createChat(local, body), receipt);
    assert.equal(f.calls.length, 1);
    await assert.rejects(f.api.createChat(local, { ...body, model: 'other' }), { code: 'IDEMPOTENCY_CONFLICT' });
    await assert.rejects(f.api.createChat(local, { ...body, requestId: 'invalid-model-001', model: 'bad\nmodel' }), { code: 'INVALID_CHAT_CREATION' });
  } finally { await f.close(); }
});

test("Chat management resolves the selected Chat and rejects other session roles and unconfirmed deletion", async () => {
  const calls = [];
  let session = { sessionKind: "assistantChat", sessionPurpose: "ordinary" };
  const api = new ClientSessionAPI({
    store: {},
    readSession: async () => ({ session, sessionId: "selected" }),
    chatManagement: {
      rename: (...args) => calls.push(args),
      delete: (...args) => calls.push(args)
    }
  });
  const run = (action, fields) => api.manageChat("logical:selected", action, fields, () => identity);
  await run("rename", { title: "Renamed" });
  await run("delete", { confirmed: true });
  await assert.rejects(run("delete", { confirmed: false }), { code: "INVALID_CHAT_COMMAND" });
  await assert.rejects(api.manageChat("logical:selected", "delete", { confirmed: true }, () => {
    throw Object.assign(new Error(), { code: "INVALID_CREDENTIAL" });
  }), { code: "INVALID_CREDENTIAL" });
  for (const other of [{ workerSessionId: "logical:a" }, { projectId: "project:a" }, { sessionPurpose: "coordinationShadow" }]) {
    session = { sessionKind: "assistantChat", sessionPurpose: "ordinary", ...other };
    await assert.rejects(run("delete", { confirmed: true }), { code: "CHAT_NOT_FOUND" });
  }
  assert.deepEqual(calls, [["selected", "Renamed"], ["selected"]]);
});

test("combined chat creation admits ordered media once and preserves the desktop user", async t => {
  const f = await fixture();
  t.after(f.close);
  const user = { kind: "local_user", principalId: "local-user" };
  const pin = { artifactId: "artifact:a", referenceId: "artifact_reference:a", version: 1, contentHash: "a".repeat(64) };
  const upload = { fileName: "a.png", dataBase64: "AQID" };
  const message = { text: "  first\\nline  ", reasoningLevel: "high", serviceTier: "priority", images: [pin, upload, pin], files: [{ fileName: "计划.txt", dataBase64: "AQI=" }] };
  const request = { ...input, initialMessage: message };
  const admissions = [];
  f.api.images = { available: () => true, reference: (_id, value) => value, import: (_id, value) => value.fileName };
  f.api.files = { import: (id, bytes, name) => [id, [...bytes], name] };
  f.api.admitReliableMessage = async (...args) => { admissions.push(args); return { accepted: true }; };
  const create = body => f.api.createChat(user, body, () => user);
  const receipt = await create(request);
  assert.equal(receipt.status, "completed");
  assert.deepEqual(await create(request), receipt);
  await assert.rejects(create({ ...request, initialMessage: { text: "another" } }), { code: "IDEMPOTENCY_CONFLICT" });
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].reasoningLevel, "high");
  assert.equal(f.calls[0].serviceTier, "priority");
  assert.deepEqual(admissions, [["session:1", { text: message.text, images: [pin, "a.png", pin],
    files: [["session:1", [1, 2], "计划.txt"]] }, { type: "desktop" }]]);
});

test("combined chat validates before creation and never turns failed admission into success or resends", async t => {
  const f = await fixture();
  t.after(f.close);
  let sends = 0;
  f.api.admitReliableMessage = async () => { sends++; return { accepted: false }; };
  const create = initialMessage => f.api.createChat(identity, { ...input, initialMessage }, () => identity);
  for (const value of [{ text: " " }, { text: "no", sessionId: "forged" }, { text: "no", source: "desktop" },
    { text: "no", images: [{ managedPath: "local" }] }, { text: "no", images: [{ referenceId: "invalid" }] },
    { text: "", files: [{ fileName: "../evil", dataBase64: "AQID" }] }]) {
    await assert.rejects(create(value), { code: "INVALID_MESSAGE" });
  }
  assert.equal(f.calls.length, 0);
  const receipt = await create({ text: "first" });
  assert.equal(receipt.status, "failed");
  assert.equal(receipt.errorCode, "INITIAL_MESSAGE_NOT_ACCEPTED");
  assert.deepEqual(await create({ text: "first" }), receipt);
  assert.equal(f.calls.length, 1);
  assert.equal(sends, 1);
});

test("the desktop bridge admits the user message even if the socket closes during startup", async t => {
  const f = await fixture();
  t.after(f.close);
  const admissions = [];
  const request = { method: "POST", headers: {}, socket: { remoteAddress: "127.0.0.1" } };
  f.chatCreation.create = async () => {
    request.socket.remoteAddress = undefined;
    return { id: "session:detached" };
  };
  f.api.admitReliableMessage = async (...args) => { admissions.push(args); return { accepted: true }; };
  const response = await new Promise(resolve => handleDesktopChatCreation({
    request, response: {}, url: new URL("http://localhost/desktop/chats/create"), api: f.api,
    store: { getSession: id => ({ id }) }, readJson: async () => ({ ...input, initialMessage: { text: "first" } }),
    sendJson: (_, status, value) => resolve({ status, value })
  }));
  assert.equal(response.status, 200);
  assert.equal(response.value.receipt.status, "completed");
  assert.deepEqual(admissions, [["session:detached", { text: "first" }, { type: "desktop" }]]);
});
