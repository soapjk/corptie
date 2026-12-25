import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { WebSocket } from "ws";
import { Readable } from "node:stream";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { startQueueMessage } from "../src/store/messageQueue.mjs";
import { ClientSessionAPI } from "./helpers/clientSessionTestAPI.mjs";
import { ClientDeviceAuthority, deviceError } from "../src/application/clientDeviceAuthority.mjs";
import { voiceWave } from "./helpers/voiceClip.mjs";
import { readVoiceClip } from "../src/application/voiceClip.mjs";
import { publicClientMessage } from "../src/application/publicClientMessage.mjs";
import { ChatResourceService } from "../src/application/chatResourceService.mjs";
import { normalizeConversationMessage } from "../src/application/conversationMessage.mjs";
import { acpPromptContent } from "../src/adapters/acpConversation.mjs";
import { acceptReliableMessage } from "../src/application/clientReliableMessages.mjs";
import { ClientDeviceGateway } from "../src/application/clientDeviceGateway.mjs";

const identity = { deviceId: "device:reliable" };
const binding = { bindingId: "binding:reliable", providerId: "provider:test", providerSessionId: "thread:reliable", routingVersion: 1 };
const input = () => ({ schemaVersion: 1, requestId: "reliable_request_1", createdAt: new Date().toISOString(), text: "Hello" });
const digest = data => createHash("sha256").update(data).digest("hex");

for (const withImage of [false, true]) test(`fresh ${withImage ? "image" : "text"} reaches live admission before a receipt read, and concurrent duplicates join it`, async () => {
  const admitted = Promise.withResolvers();
  const releaseReceipt = Promise.withResolvers();
  const body = input();
  if (withImage) body.images = [{ fileName: "test.png", dataBase64: "aGVsbG8=" }];
  let submissions = 0, reads = 0;
  const api = {
    intentKeys: new Map([[identity.deviceId, new Set()]]),
    session: async id => ({ sessionId: id, session: {} }),
    images: { available: () => true, import: async () => ({ managedPath: "test.png" }) },
    pruneExpiredReceipts() {},
    reliableMessagesInFlight: new Map(), reliableAdmissions: new Map(), captureActiveMessageBinding: () => null,
    admitReliableMessage: async (id, message, source, trace, release, fresh) => {
      assert.equal(fresh, true);
      assert.equal(message.images?.length ?? 0, withImage ? 1 : 0);
      assert.equal(reads, 0);
      submissions++; admitted.resolve(id);
    },
    messageStore: {
      readReliableMessageIntent: async () => { reads++; return releaseReceipt.promise; },
      pruneExpiredReliableMessageReceipts: async () => {}
    }
  };
  const requests = [1, 2].map(() => acceptReliableMessage(api, identity, "logical:one", body));
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(submissions, 1);
    assert.equal(await admitted.promise, "logical:one");
    assert.equal(reads, 1);
  } finally {
    releaseReceipt.resolve({ receipt: { requestId: body.requestId, status: "accepted" } });
    await Promise.all(requests);
  }
});

test("a timed out writer receipt does not queue a second lookup or dispatch a retry", async () => {
  const cause = Object.assign(new Error("receipt lookup expired"), {
    operation: "admitUserMessage", code: "STORE_UNAVAILABLE", causeCode: "STORE_QUEUE_TIMEOUT"
  });
  let admissions = 0;
  const api = {
    intentKeys: new Map([[identity.deviceId, new Set()]]),
    reliableMessagesInFlight: new Map(), reliableAdmissions: new Map(), captureActiveMessageBinding: () => null,
    admitReliableMessage() { admissions++; throw cause; },
    messageStore: { readReliableMessageIntent() { assert.fail("receipt lookup already exhausted"); } }
  };
  await assert.rejects(acceptReliableMessage(api, identity, "logical:one", input()),
    { code: "COMMAND_OUTCOME_UNCERTAIN", stage: "admission_receipt", cause });
  assert.equal(admissions, 1);
});

test("an earlier attachment holds its Session admission order across devices but receipt publication does not", async t => {
  const f = await fixture();
  t.after(() => f.close());
  const staging = Promise.withResolvers(), releaseImage = Promise.withResolvers();
  const publishing = Promise.withResolvers(), releasePublish = Promise.withResolvers();
  f.api.captureActiveMessageBinding = () => ({ sessionId: "session:reliable", assertCurrent() {} });
  f.api.session = async () => ({ sessionId: "session:reliable", session: {} });
  f.api.images = { available: () => true, import: async () => {
    staging.resolve();
    await releaseImage.promise;
    return { managedPath: "managed:test.png", fileName: "test.png" };
  } };
  const attachment = { ...input(), text: "first", images: [{ fileName: "test.png", dataBase64: "aGVsbG8=" }] };
  f.api.onReceiptChanged = async (device, receipt) => {
    if (device === identity.deviceId && receipt.requestId === attachment.requestId) { publishing.resolve(); await releasePublish.promise; }
  };
  const first = f.api.reliableMessage(identity, "logical", attachment);
  try {
    await staging.promise;
    const second = f.api.reliableMessage({ deviceId: "second-device" }, "session:reliable", { ...input(), text: "second" });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.store.listQueuedAgentTasksForSession("session:reliable").length, 0);
    releaseImage.resolve();
    await publishing.promise;
    await second;
    assert.deepEqual(f.store.listQueuedAgentTasksForSession("session:reliable").map(task => task.text), ["first", "second"]);
  } finally {
    releaseImage.resolve(); releasePublish.resolve(); await first;
  }
  assert.equal(f.api.reliableAdmissions.size, 0);
});

test("changing an active binding during attachment staging cannot deliver to its replacement", async t => {
  const f = await fixture();
  t.after(() => f.close());
  let current = true;
  f.api.captureActiveMessageBinding = sessionId => ({ sessionId, assertCurrent() {
    if (!current) throw Object.assign(new Error("route changed"), { code: "SESSION_BINDING_CHANGED" });
  } });
  f.api.images = { available: () => true, import: () => {
    current = false;
    return { managedPath: "managed:image.png", fileName: "image.png" };
  } };
  const body = { ...input(), images: [{ fileName: "image.png", dataBase64: "aGVsbG8=" }] };
  await assert.rejects(f.api.reliableMessage(identity, "session:reliable", body), { code: "SESSION_BINDING_CHANGED" });
  assert.deepEqual(f.store.listQueuedAgentTasksForSession("session:reliable"), []);
  assert.equal(f.api.reliableAdmissions.size, 0);
});

test("fresh messages return their committed receipt while a single cleanup is outstanding", async t => {
  const f = await fixture();
  t.after(() => f.close());
  const cleanup = Promise.withResolvers();
  let reads = 0, prunes = 0;
  const api = makeAPI(f.store);
  await api.schemaReady;
  api.intentKeys.set(identity.deviceId, new Set());
  const read = api.messageStore.readReliableMessageIntent;
  api.messageStore = { ...api.messageStore,
    readReliableMessageIntent(...args) { reads++; return read(...args); },
    pruneExpiredReliableMessageReceipts() { prunes++; return cleanup.promise; }
  };
  try {
    for (const requestId of ["fresh_message_one", "fresh_message_two"]) {
      const result = await api.reliableMessage(identity, "session:reliable", { ...input(), requestId });
      assert.equal(result.requestId, requestId);
      assert.equal(result.status, "accepted");
    }
    assert.equal(reads, 0);
    assert.equal(prunes, 1);
  } finally { cleanup.resolve({ removed: 0 }); }
});

test("image chunks resume after restart, reject cross-device access and commit once through shared provider admission", async () => {
  const f = await fixture();
  try {
    const imports = [];
    const images = { available: () => true, import: async (_session, image) => {
      imports.push(image); return { managedPath: "managed:image.png", fileName: image.fileName };
    } };
    let api = makeAPI(f.store, { images });
    const data = Buffer.alloc(600 * 1024, 42);
    const uploadId = "image_upload_test";
    const metadata = { schemaVersion: 1, uploadId, fileName: "test.png", byteLength: data.length, sha256: digest(data) };
    assert.equal((await api.capabilities(identity, "session:reliable")).imageUploads.chunkBytes, 512 * 1024);
    assert.equal((await api.imageUploads.begin(identity, "session:reliable", metadata)).offset, 0);
    const first = data.subarray(0, 512 * 1024);
    const chunk = { schemaVersion: 1, offset: 0, dataBase64: first.toString("base64"), sha256: digest(first) };
    await api.imageUploads.append(identity, "session:reliable", uploadId, chunk);
    assert.equal((await api.imageUploads.append(identity, "session:reliable", uploadId, chunk)).offset, first.length);
    await assert.rejects(() => api.imageUploads.status({ deviceId: "other" }, "session:reliable", uploadId), { code: "IMAGE_UPLOAD_NOT_FOUND" });
    await assert.rejects(() => api.imageUploads.status(identity, "other-session", uploadId), { code: "IMAGE_UPLOAD_NOT_FOUND" });
    await assert.rejects(() => api.imageUploads.resolve(identity, "session:reliable", uploadId), { code: "IMAGE_UPLOAD_INCOMPLETE" });
    await f.store.close(); await f.store.initialize();
    api = makeAPI(f.store, { images });
    assert.equal((await api.imageUploads.begin(identity, "session:reliable", metadata)).offset, first.length);
    const last = data.subarray(first.length);
    await api.imageUploads.append(identity, "session:reliable", uploadId, { schemaVersion: 1,
      offset: first.length, dataBase64: last.toString("base64"), sha256: digest(last) });
    const body = { ...input(), text: "", imageUploadIds: [uploadId] };
    const receipt = await api.reliableMessage(identity, "session:reliable", body);
    assert.equal(receipt.status, "accepted");
    assert.equal(imports.length, 1);
    assert.deepEqual(Buffer.from(imports[0].dataBase64, "base64"), data);
    await assert.rejects(() => api.imageUploads.status(identity, "session:reliable", uploadId), { code: "IMAGE_UPLOAD_NOT_FOUND" });
    assert.deepEqual(await api.reliableMessage(identity, "session:reliable", body), receipt);
    await assert.rejects(api.reliableMessage(identity, "session:reliable", { ...body, text: "changed" }), { code: "IDEMPOTENCY_CONFLICT" });
    assert.equal(f.store.listQueuedAgentTasksForSession("session:reliable").length, 1);
  } finally { await f.close(); }
});

for (const kind of ["image", "voice", "mixed", "file", "image+file"]) test(`desktop HTTP ${kind} upload and WebSocket send share ownership and a durable receipt`, async t => {
  const mixed = kind === "mixed", voice = kind === "voice" || mixed;
  const withFile = kind.endsWith("file");
  const f = await fixture();
  t.after(() => f.close());
  const imported = [];
  const resources = new ChatResourceService({ environmentRoot: dirname(f.path.dbPath) });
  await resources.initialize();
  const ref = { sessionId: "session:reliable" };
  const api = makeAPI(f.store, { files: { import: async (id, data, file) => {
    assert.equal(id, ref.sessionId);
    return resources.importFile(ref, data, file);
  } }, audio: {
    available: () => voice,
    read: async (id, clip) => {
      assert.equal(id, ref.sessionId);
      return readVoiceClip(await resources.resolveAudio(ref, clip));
    },
    import: async (id, bytes, upload) => {
      assert.equal(id, ref.sessionId);
      imported.push(bytes);
      return resources.importAudio(ref, bytes, upload);
    }
  }, composer: { read: async () => ({ currentModel: "native", models: [{ id: "native", audioInput: true }] }) },
  images: { available: () => (!voice && kind !== "file") || mixed, import: async (_session, image) => {
    const data = Buffer.from(image.dataBase64, "base64");
    imported.push(data);
    return resources.importImageData(ref, data, image.fileName);
  } } });
  const admin = "a".repeat(43);
  const gateway = new ClientDeviceGateway({
    state: { serverId: "test" }, checkAdmin: token => token === admin,
    authenticate: () => identity
  }, { sessionAPI: api });
  const server = createServer((req, res) => void gateway.handle(req, res));
  server.on("upgrade", (req, socket, head) => gateway.sessionSync.upgrade(req, socket, head));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const host = `127.0.0.1:${server.address().port}`;
  const headers = { authorization: `Bearer ${admin}`, "x-corptie-local-client": "desktop", "content-type": "application/json" };
  const path = `http://${host}/client/v1/sessions/session%3Areliable/image-uploads`;
  const uploadId = voice ? "desktop_voice_1" : "desktop_image_1";
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
  const bytes = voice ? voiceWave() : png;
  const second = voiceWave(36_000);
  const stage = async (uploadId, bytes, fileName) => {
    const sha256 = digest(bytes);
    const metadata = { schemaVersion: 1, uploadId, fileName, byteLength: bytes.length, sha256 };
    assert.equal((await fetch(path, { method: "POST", headers, body: JSON.stringify(metadata) })).status, 200);
    const chunk = { schemaVersion: 1, offset: 0, dataBase64: bytes.toString("base64"), sha256 };
    assert.equal((await fetch(path + "/" + uploadId, { method: "PUT", headers, body: JSON.stringify(chunk) })).status, 200);
  };
  const markdown = Buffer.from("# 计划\n\nSend the original bytes.\n");
  if (kind !== "file") await stage(uploadId, bytes, voice ? "voice.wav" : "test.png");
  if (withFile) await stage("desktop_file_1", markdown, "项目计划.md");
  const other = await fetch(path + "/" + uploadId, { headers: { ...headers, authorization: "Bearer " + "b".repeat(43) } });
  assert.equal(other.status, 404);
  const ws = new WebSocket(`ws://${host}/api/session-sync`, "corptie.session.v1", { headers });
  try {
    await once(ws, "open");
    async function exchange(frame) {
      const response = once(ws, "message");
      ws.send(JSON.stringify(frame));
      return JSON.parse((await response)[0]);
    }
    assert.equal((await exchange({ type: "hello","version":1,"interactionVersion":1 })).type, "ready");
    const frame = { type: "command", operation: "send", commandId: "desktop-image-send", sessionId: "session:reliable",
      params: { clientMessageId: "local-image", createdAt: new Date().toISOString(), text: "", imageUploadIds: [uploadId] } };
    if (withFile) {
      if (kind === "file") delete frame.params.imageUploadIds;
      else frame.params.text = "请查看附件";
      frame.params.fileUploads = [{ uploadId: "desktop_file_1", fileName: "项目计划.md", sha256: digest(markdown) }];
      for (const change of [{ fileName: "../other.md" }, { fileName: "other.md" }, { sha256: "0".repeat(64) },
        { path: "/ignored" }]) {
        const bad = structuredClone(frame);
        delete bad.params.imageUploadIds;
        Object.assign(bad.params.fileUploads[0], change);
        assert.equal((await exchange(bad)).error.code, "INVALID_FILE_ATTACHMENT");
      }
      const duplicate = structuredClone(frame);
      duplicate.params.imageUploadIds = ["desktop_file_1"];
      assert.equal((await exchange(duplicate)).error.code, "INVALID_FILE_ATTACHMENT");
      assert.equal(f.store.listQueuedAgentTasksForSession(frame.sessionId).length, 0);
    }
    if (voice) {
      delete frame.params.imageUploadIds;
      frame.params.audioUpload = [{ uploadId, sha256: digest(bytes), model: "native" }];
      const changed = structuredClone(frame);
      changed.params.audioUpload[0].model = "unsupported";
      assert.equal((await exchange(changed)).error.code, "AUDIO_INPUT_UNSUPPORTED");
      const duplicate = structuredClone(frame);
      duplicate.params.audioUpload.push(duplicate.params.audioUpload[0]);
      assert.equal((await exchange(duplicate)).error.code, "INVALID_AUDIO");
      if (mixed) {
        await stage("desktop_voice_2", second, "second.wav");
        await stage("desktop_image_1", png, "test.png");
        frame.params.audioUpload.push({ uploadId: "desktop_voice_2", sha256: digest(second), model: "native" });
        frame.params.imageUploadIds = ["desktop_image_1"];
        frame.params.text = "请对照图片比较这两段录音";
      }
    }
    const receipt = await exchange(frame);
    assert.equal(receipt.status, "accepted", JSON.stringify(receipt));
    assert.equal((await exchange(frame)).messageId, receipt.messageId);
    assert.deepEqual(imported, mixed ? [bytes, second, png] : kind === "file" ? [] : [bytes]);
    const tasks = f.store.listQueuedAgentTasksForSession(frame.sessionId);
    assert.equal(tasks.length, 1);
    if (withFile) {
      const message = tasks[0].source.messageContent;
      assert.deepEqual(message.files, [{ fileName: "项目计划.md", byteLength: markdown.length, sha256: digest(markdown) }]);
      assert.equal(message.images.length, kind === "file" ? 0 : 1);
      assert.equal(message.text, frame.params.text || "📎 项目计划.md");
      const [resolved] = await resources.resolveFiles(ref, message.files);
      assert.deepEqual(await readFile(resolved.path), markdown);
      startQueueMessage(f.store, tasks[0]);
      const projected = publicClientMessage(f.store.getSessionItem(frame.sessionId, receipt.messageId, false));
      assert.equal(projected.text, [frame.params.text, "📎 项目计划.md"].filter(Boolean).join("\n"));
      assert.ok(!JSON.stringify(projected).includes(resolved.path));
      assert.ok(!JSON.stringify(projected).includes(digest(markdown)));
      const changed = structuredClone(frame);
      changed.params.fileUploads[0].fileName = "changed.md";
      assert.equal((await exchange(changed)).error.code, "IDEMPOTENCY_CONFLICT");
    }
    if (voice) {
      const message = tasks[0].source.messageContent;
      assert.equal(message.text, mixed ? frame.params.text : "🎙 0:01");
      const expected = mixed ? [bytes, second] : [bytes];
      assert.deepEqual(message.audio.map(c => c.sha256), expected.map(digest));
      assert.ok(JSON.stringify(message).length < 1024);
      const audio = await resources.resolveAudio(ref, message.audio);
      const clip = audio[0];
      const images = await Promise.all(message.images.map(async img => {
        const stored = await resources.readImage(ref, img.managedPath);
        return { ...img, absolutePath: stored.path, mimeType: stored.mimeType };
      }));
      const blocks = await acpPromptContent(message.text, images, audio);
      assert.deepEqual(blocks.map(b => b.type), mixed ? ["audio", "audio", "image", "text"] : ["audio"]);
      assert.deepEqual(blocks.slice(0, expected.length).map(b => b.data), expected.map(b => b.toString("base64")));
      if (mixed) assert.equal(blocks.at(-1).text, frame.params.text);
      startQueueMessage(f.store, tasks[0]);
      const item = f.store.getSessionItem(frame.sessionId, receipt.messageId, false);
      const projected = publicClientMessage(item);
      assert.deepEqual(projected.audio, audio.map(({ sampleCount }) => ({ sampleCount })));
      assert.equal(projected.text, frame.params.text);
      assert.ok(!JSON.stringify(projected).includes(clip.sha256));
      const playback = path.replace("image-uploads", "audio") + "?itemId=" + encodeURIComponent(receipt.messageId);
      const response = await fetch(playback, { headers });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-type"), "audio/wav");
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
      for (const extra of ["&itemId=fake", "&path=other", "&sha256=" + clip.sha256]) {
        assert.equal((await fetch(playback + extra, { headers })).status, 404);
      }
      if (mixed) {
        const other = await fetch(playback + "&index=1", { headers });
        assert.equal(other.status, 200);
        assert.deepEqual(Buffer.from(await other.arrayBuffer()), second);
        assert.equal((await fetch(playback + "&index=2", { headers })).status, 404);
        const reordered = structuredClone(frame);
        reordered.params.audioUpload.reverse();
        assert.equal((await exchange(reordered)).error.code, "IDEMPOTENCY_CONFLICT");
      }
      frame.params.audioUpload[0].sha256 = "0".repeat(64);
      assert.equal((await exchange(frame)).error.code, "IDEMPOTENCY_CONFLICT");
    }
  } finally {
    ws.terminate();
  }
});

test("image upload rejects corrupt chunks, oversized inputs and altered immutable metadata", async () => {
  const f = await fixture();
  try {
    const uploads = f.api.imageUploads, data = Buffer.from("image");
    const metadata = { schemaVersion: 1, uploadId: "image_test_2", fileName: "x.png", byteLength: data.length, sha256: digest(data) };
    await uploads.begin(identity, "session:reliable", metadata);
    await assert.rejects(() => uploads.begin(identity, "session:reliable", { ...metadata, sha256: "0".repeat(64) }), { code: "IDEMPOTENCY_CONFLICT" });
    await assert.rejects(() => uploads.begin(identity, "session:reliable", { ...metadata, uploadId: "image_test_3", byteLength: 20 * 1024 * 1024 + 1 }), { code: "INVALID_IMAGE_UPLOAD" });
    const chunk = { schemaVersion: 1, offset: 0, dataBase64: data.toString("base64"), sha256: "0".repeat(64) };
    await assert.rejects(() => uploads.append(identity, "session:reliable", metadata.uploadId, chunk), { code: "INVALID_IMAGE_CHUNK" });
    await uploads.append(identity, "session:reliable", metadata.uploadId, { ...chunk, sha256: digest(data) });
    await assert.rejects(() => uploads.append(identity, "session:reliable", metadata.uploadId,
      { ...chunk, dataBase64: Buffer.from("other").toString("base64"), sha256: digest(Buffer.from("other")) }), { code: "IDEMPOTENCY_CONFLICT" });
    f.store.db.run("UPDATE client_image_uploads SET expires_at=0");
    await assert.rejects(() => uploads.resolve(identity, "session:reliable", metadata.uploadId), { code: "IMAGE_UPLOAD_EXPIRED" });
    await uploads.cleanup();
    assert.equal(f.store.selectOne("SELECT COUNT(*) AS n FROM client_image_chunks").n, 0);
  } finally { await f.close(); }
});

test("device gateway dispatches bounded uploads only after authentication and capability validation", async () => {
  const f = await fixture();
  try {
    const api = makeAPI(f.store, { images: { available: () => true } });
    const gateway = new ClientDeviceGateway({ authenticate: token => {
      if (!token) throw deviceError("DEVICE_AUTH_REQUIRED", 401);
      return identity;
    } }, { sessionAPI: api });
    async function call(method, suffix, value, authorized = true) {
      const request = Readable.from(value ? [Buffer.from(JSON.stringify(value))] : []);
      Object.assign(request, { method, url: `/client/v1/sessions/session%3Areliable/image-uploads${suffix}`,
        headers: { "content-type": "application/json", ...(authorized ? { authorization: `Bearer ${"a".repeat(43)}` } : {}) },
        socket: { encrypted: true, remoteAddress: "192.168.1.2" } });
      const response = { status: 0, writeHead(status) { this.status = status; }, end(data) { this.body = JSON.parse(data); } };
      await gateway.handle(request, response);
      return response;
    }
    const data = Buffer.from("image");
    const metadata = { schemaVersion: 1, uploadId: "gateway_upload_1", fileName: "x.png", byteLength: data.length, sha256: digest(data) };
    assert.equal((await call("POST", "", metadata, false)).status, 401);
    assert.equal((await call("POST", "", metadata)).body.offset, 0);
    assert.equal((await call("PUT", "/gateway_upload_1", { schemaVersion: 1, offset: 0, dataBase64: data.toString("base64"), sha256: digest(data) })).body.offset, data.length);
    assert.equal((await call("GET", "/gateway_upload_1")).body.offset, data.length);
    assert.equal((await call("DELETE", "/gateway_upload_1")).status, 200);
    api.images.available = () => false;
    assert.equal((await call("POST", "", metadata)).status, 409);
  } finally { await f.close(); }
});
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "corptie-reliable-"));
  const path = { dbPath: join(directory, "db.sqlite"), configPath: join(directory, "config.json") };
  const store = new CorptieStore(path); await store.initialize();
  store.createAgent({ id: "agent:reliable", name: "Agent", role: "independentContributor" });
  store.upsertSession({ id: "session:reliable", title: "Reliable", agentId: "agent:reliable", provider: "provider:test", status: "complete" });
  const api = makeAPI(store);
  return { api, store, path, close: async () => { await store.close(); await rm(directory, { recursive: true, force: true }); } };
}
function makeAPI(store, overrides = {}) {
  return new ClientSessionAPI({ store, actions: () => ({ send: { available: true } }),
    admitReliableMessage: (sessionId, input, source) => {
      const message = input.audio || input.files ? normalizeConversationMessage(input) : input;
      return store.createUserMessageDelivery({
        deliveryId: `delivery:${source.messageId}`, messageId: source.messageId, sessionId, binding,
        agentId: "agent:reliable", text: message.text, content: message, source
      });
    }, ...overrides });
}

test("durable receipt, user message and queued work commit once; lost ACK and process restart are safe", async () => {
  const f = await fixture();
  try {
    const body = input();
    const first = await f.api.reliableMessage(identity, "session:reliable", body);
    assert.equal(first.status, "accepted");
    assert.equal(first.messageId, `client:${createHash("sha256").update(`${identity.deviceId}:${body.requestId}`).digest("hex")}`);
    assert.equal(f.store.getSessionItem("session:reliable", first.messageId).id, first.messageId);
    assert.equal((await f.api.receipt(identity, body.requestId)).status, "accepted");
    assert.deepEqual(await f.api.reliableMessage(identity, "session:reliable", body), first);
    const restarted = makeAPI(f.store);
    assert.deepEqual(await restarted.reliableMessage(identity, "session:reliable", body), first);
    assert.equal(f.store.selectOne("SELECT COUNT(*) AS n FROM client_message_receipts").n, 1);
    assert.equal(f.store.listSessionEvents("session:reliable").filter(event => event.type === "SessionUserMessageCreated").length, 1);
    await assert.rejects(restarted.reliableMessage(identity, "session:reliable", { ...body, text: "Changed" }), { code: "IDEMPOTENCY_CONFLICT" });
    // Reopen the actual database, not just another API instance.
    await f.store.close();
    const reopened = new CorptieStore(f.path); await reopened.initialize();
    try { assert.deepEqual(await makeAPI(reopened).reliableMessage(identity, "session:reliable", body), first); }
    finally { await reopened.close(); }
  } finally { await f.close(); }
});

test("receipt identities isolate devices and Sessions; identical text is not deduplicated", async () => {
  const f = await fixture();
  try {
    const body = input();
    const first = await f.api.reliableMessage(identity, "session:reliable", body);
    const other = { deviceId: "device:other" };
    const second = await f.api.reliableMessage(other, "session:reliable", body);
    assert.notEqual(first.messageId, second.messageId);
    const third = await f.api.reliableMessage(identity, "session:reliable", { ...body, requestId: "another_request_1" });
    assert.notEqual(first.messageId, third.messageId);
    assert.equal(f.store.listQueuedAgentTasksForSession("session:reliable").length, 3);
    await assert.rejects(f.api.reliableMessage(identity, "session:other", body), { code: "IDEMPOTENCY_CONFLICT" });
    await assert.rejects(() => f.api.receipt({ deviceId: "device:stranger" }, body.requestId), { code: "COMMAND_NOT_FOUND" });
  } finally { await f.close(); }
});

test("relay-to-LAN retry after a lost receipt retains one durable message and one execution", async () => {
  const f = await fixture();
  try {
    const authority = new ClientDeviceAuthority(join(dirname(f.path.dbPath), "authority"));
    await authority.initialize();
    const cloudDeviceId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    await authority.registerCloudRelayPeer({ cloudDeviceId, name: "Phone" });
    const grant = await authority.issueCloudGrant({ cloudDeviceId, name: "Phone" });
    const gateway = new ClientDeviceGateway(authority);
    const relayRequest = { headers: { authorization: `Bearer ${authority.adminToken}`,
      "x-corptie-relay-cloud-device-id": cloudDeviceId }, socket: { remoteAddress: "127.0.0.1" } };
    const relayIdentity = gateway.authenticateRequest(relayRequest);
    const lanIdentity = gateway.authenticateRequest({ headers: { authorization: `Bearer ${grant.accessToken}` },
      socket: { encrypted: true, remoteAddress: "192.168.1.3" } });
    const body = input();
    const accepted = await f.api.reliableMessage(relayIdentity, "session:reliable", body,
      () => gateway.authenticateRequest(relayRequest));
    const retried = await f.api.reliableMessage(lanIdentity, "session:reliable", body);
    assert.equal(accepted.messageId, retried.messageId);
    assert.equal(retried.messageId, `client:${createHash("sha256").update(`${grant.deviceId}:${body.requestId}`).digest("hex")}`);
    assert.deepEqual(await f.api.receipt(lanIdentity, body.requestId), accepted);
    assert.equal(f.store.listQueuedAgentTasksForSession("session:reliable").length, 1);
    assert.equal(f.store.listSessionEvents("session:reliable").filter(event => event.type === "SessionUserMessageCreated").length, 1);
  } finally { await f.close(); }
});

test("queue write failure rolls back receipt; the exact same request can recover", async () => {
  const f = await fixture();
  try {
    const body = input(), enqueue = f.store.enqueueAgentTaskWithResult;
    f.store.enqueueAgentTaskWithResult = () => { throw new Error("injected crash before commit"); };
    await assert.rejects(f.api.reliableMessage(identity, "session:reliable", body));
    assert.equal(f.store.selectOne("SELECT COUNT(*) AS n FROM client_message_receipts").n, 0);
    assert.equal(f.store.listSessionEvents("session:reliable").length, 0);
    f.store.enqueueAgentTaskWithResult = enqueue;
    assert.equal((await f.api.reliableMessage(identity, "session:reliable", body)).status, "accepted");
  } finally { await f.close(); }
});

test("publication failure after commit returns acceptance, not an uncertain command", async () => {
  const f = await fixture();
  try {
    const admit = f.api.admitReliableMessage;
    f.api.admitReliableMessage = (...args) => { admit(...args); throw new Error("publication failed after commit"); };
    assert.equal((await f.api.reliableMessage(identity, "session:reliable", input())).status, "accepted");
  } finally { await f.close(); }
});

test("same-clock-tick admissions preserve Session instruction order", async () => {
  const f = await fixture();
  try {
    const sameTime = new Date().toISOString();
    f.api.admitReliableMessage = (sessionId, message, source) => f.store.createUserMessageDelivery({
      deliveryId: `delivery:${source.messageId}`, messageId: source.messageId, sessionId, binding,
      agentId: "agent:reliable", text: message.text, content: message, source, createdAt: sameTime
    });
    await f.api.reliableMessage(identity, "session:reliable", { ...input(), text: "first" });
    await f.api.reliableMessage(identity, "session:reliable", { ...input(), requestId: "reliable_request_2", text: "second" });
    const queue = f.store.listQueuedAgentTasksForSession("session:reliable");
    assert.deepEqual(queue.map(task => task.text), ["first", "second"]);
    assert.ok(Date.parse(queue[1].createdAt) > Date.parse(queue[0].createdAt));
  } finally { await f.close(); }
});

test("image import singleflight, conflict checks and revocation occur before durable admission", async () => {
  const f = await fixture();
  try {
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    let imports = 0;
    f.api.images = { available: () => true, import: async () => {
      imports++; started.resolve(); await release.promise;
      return { managedPath: "chat-resources/image.png" };
    } };
    const body = { ...input(), images: [{ fileName: "image.png", dataBase64: "aGVsbG8=" }] };
    const first = f.api.reliableMessage(identity, "session:reliable", body);
    const second = f.api.reliableMessage(identity, "session:reliable", body);
    await assert.rejects(f.api.reliableMessage(identity, "session:reliable", { ...body, text: "Other" }), { code: "IDEMPOTENCY_CONFLICT" });
    await started.promise;
    release.resolve();
    assert.equal((await first).status, "accepted"); assert.equal((await second).status, "accepted"); assert.equal(imports, 1);
    const reordered = { ...body, images: [{ dataBase64: "aGVsbG8=", fileName: "image.png" }] };
    assert.equal((await f.api.reliableMessage(identity, "session:reliable", reordered)).status, "accepted");
    assert.equal(imports, 1);
    const revoked = { ...input(), requestId: "revoked_request_1" };
    await assert.rejects(f.api.reliableMessage(identity, "session:reliable", revoked,
      () => { throw Object.assign(new Error("revoked"), { code: "DEVICE_REVOKED" }); }), { code: "DEVICE_REVOKED" });
    await assert.rejects(() => f.api.receipt(identity, revoked.requestId), { code: "COMMAND_NOT_FOUND" });
  } finally { await f.close(); }
});

test("expired messages cannot be re-admitted after receipt cleanup; unsafe operations are excluded", async () => {
  const f = await fixture();
  try {
    const expired = { ...input(), createdAt: new Date(Date.now() - 8 * 86400000).toISOString() };
    await assert.rejects(f.api.reliableMessage(identity, "session:reliable", expired), { code: "MESSAGE_EXPIRED" });
    for (const extra of [{ text: "/clear" }, { schedule: {} }, { confirmed: true }, { deviceId: "device:forged" }]) {
      await assert.rejects(f.api.reliableMessage(identity, "session:reliable", { ...input(), ...extra }), { code: "INVALID_MESSAGE" });
    }
    assert.equal((await f.api.capabilities(identity, "session:reliable")).reliableMessages.version, 1);
    assert.equal((await makeAPI(f.store, { admitReliableMessage: null }).capabilities(identity, "session:reliable")).reliableMessages, null);
  } finally { await f.close(); }
});

test("a reliable channel decision returns its own receipt without querying a message record", async () => {
  const body = { ...input(), text: "确认" };
  let decisions = 0;
  const api = {
    intentKeys: new Map([[identity.deviceId, new Set()]]),
    reliableMessagesInFlight: new Map(), reliableAdmissions: new Map(), captureActiveMessageBinding: () => null,
    admitReliableMessage() {
      decisions++;
      return { mode: "session-channel-authorization", channelRequest: { requestId: "card-B", status: "confirmed" } };
    },
    messageStore: { readReliableMessageIntent() { assert.fail("confirmation receipt queried as a chat message"); } }
  };
  const first = await acceptReliableMessage(api, identity, "logical:one", body);
  assert.equal(first.requestId, body.requestId);
  assert.equal(first.messageId, "session-channel-authorization:card-B");
  assert.deepEqual(first.confirmation, { requestId: "card-B", status: "confirmed" });
  assert.deepEqual(await acceptReliableMessage(api, identity, "logical:one", body), first);
  assert.equal(decisions, 1);
});

test("an explicit confirmation retry skips chat receipt lookup even after the request becomes known", async () => {
  const body = { ...input(), text: "确认" };
  let attempts = 0;
  const api = {
    reliableMessagesInFlight: new Map(), reliableAdmissions: new Map(), captureActiveMessageBinding: () => null,
    intentKeys: new Map([[identity.deviceId, new Set()]]),
    admitReliableMessage() {
      if (++attempts === 1) throw Object.assign(new Error("unknown"), { confirmationReply: true });
      return { mode: "session-channel-authorization", channelRequest: { requestId: "card-B", status: "confirmed" } };
    },
    messageStore: { readReliableMessageIntent() { assert.fail("manual confirmation retry looked up a chat receipt"); } }
  };
  await assert.rejects(acceptReliableMessage(api, identity, "logical:one", body), /unknown/);
  assert.equal(attempts, 1);
  assert.equal((await acceptReliableMessage(api, identity, "logical:one", body)).confirmation.requestId, "card-B");
  assert.equal(attempts, 2);
});

test("a sync receipt lookup can identify completed work after expiry without extending admission", async t => {
  const f = await fixture();
  t.after(() => f.close());
  const commandId = "old-sync-command", sessionId = "session:reliable", turnId = "completed-turn";
  const body = { ...input(), requestId: digest(JSON.stringify(["session-sync-v1", commandId])) };
  const first = await f.api.reliableMessage(identity, sessionId, body, undefined,
    { clientMessageId: "desktop:original", commandId, createdAt: body.createdAt });
  f.store.db.run("DELETE FROM client_message_receipts");
  const api = makeAPI(f.store);
  const lookup = (device = identity, sync = true) => api.receipt(device, body.requestId, sync);
  await assert.rejects(lookup(), { code: "COMMAND_NOT_FOUND" });
  f.store.updateAgentTask(first.messageId, { status: "completed", targetTurnId: turnId });
  await assert.rejects(lookup(), { code: "COMMAND_NOT_FOUND" });
  f.store.db.run("UPDATE message_deliveries SET status='completed', provider_turn_id=? WHERE message_id=?", [turnId, first.messageId]);
  const receipt = await lookup();
  assert.equal(receipt.messageId, first.messageId);
  assert.equal(receipt.sessionId, sessionId);
  assert.equal(receipt.status, "accepted");
  await assert.rejects(lookup({ deviceId: "other-device" }), { code: "COMMAND_NOT_FOUND" });
  await assert.rejects(lookup(identity, false), { code: "COMMAND_NOT_FOUND" });
  await assert.rejects(api.reliableMessage(identity, sessionId, { ...body, createdAt: "2020-01-01T00:00:00Z" }),
    { code: "MESSAGE_EXPIRED" });
  assert.equal(f.store.selectOne("SELECT COUNT(*) AS n FROM client_message_receipts").n, 0);
  f.store.db.run("UPDATE agent_operations SET source_json=json_set(source_json,'$.syncCommandId','other') WHERE operation_id=?", [first.messageId]);
  await assert.rejects(lookup(), { code: "COMMAND_NOT_FOUND" });
});

test("only a matching manual retry reopens the original binding-rejected delivery", async t => {
  const f = await fixture();
  t.after(() => f.close());
  const {messageDomainHandlers} = await import("../src/store/messageDomainCommands.mjs");
  const body = input(), sessionId = "session:reliable";
  const sync = {clientMessageId:"desktop:original", commandId:body.requestId, createdAt:body.createdAt};
  const first = await f.api.reliableMessage(identity, sessionId, body, undefined, sync);
  const task = f.store.getAgentTask(first.messageId);
  const deliveryId = "delivery:" + task.operationId;
  f.store.updateAgentTask(task.operationId, {status:"failed", source:{...task.source, liveDispatchReserved:true,
    runtimeDispatchAttempted:true, dispatchBlock:{code:"SESSION_BINDING_CHANGED"}}});
  f.store.updateMessageDelivery(deliveryId, {status:"failed", attemptCount:1});
  const receipt = () => messageDomainHandlers.readReliableMessageIntent(f.store, identity.deviceId, body.requestId, true).receipt;
  assert.equal(receipt().status, "rejected");
  const retry = {...sync, retryRejectedAt:receipt().updatedAt};
  f.store.getLogicalSessionByLegacySessionId = () => ({legacySessionId:sessionId,activeBinding:{...binding,state:"active"}});
  f.api.admitReliableMessage = (id, message, source) => f.store.runInTransaction(() =>
    messageDomainHandlers.admitUserMessage(f.store, {sessionId:id, binding, source}));
  const accepted = await f.api.reliableMessage(identity, sessionId, body, undefined, retry);
  assert.equal(accepted.messageId, first.messageId);
  assert.equal(f.store.getMessageDelivery(deliveryId).status, "queued");
  const queued = f.store.getAgentTask(task.operationId).source;
  for (const key of ["liveDispatchReserved","runtimeDispatchAttempted","dispatchBlock"]) assert.ok(!(key in queued));
  assert.deepEqual(f.store.listQueuedAgentTasksForSession(sessionId).map(row => row.operationId), [task.operationId]);
  const claimed = messageDomainHandlers.beginMessageDispatch(f.store, {sessionId, deliveryId, reference:binding,
    startedAt:new Date().toISOString(), auditRecords:[]});
  assert.equal(claimed.allowed, true);
  assert.equal(claimed.delivery.messageId, first.messageId);
  assert.equal(receipt().status, "accepted");
  await assert.rejects(f.api.reliableMessage(identity, sessionId, body, undefined, retry), {code:"MESSAGE_RETRY_STATE_CHANGED"});
});
