import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { Worker } from "node:worker_threads";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AsyncCorptieStore } from "../src/store/asyncCorptieStore.mjs";
import { migrateStoreOffMainThread } from "../src/store/storeMigrationRunner.mjs";
import { clientImageUploadDomainHandlers } from "../src/store/clientImageUploadDomain.mjs";
import { ClientImageUploads, imageUploadPolicy } from "../src/application/clientImageUploads.mjs";
import { maximumImageUploadChunks } from "../src/store/clientImageUploadDomainContract.mjs";

const identity = { deviceId: "device:upload" }, sessionId = "session:upload";
const hash = data => createHash("sha256").update(data).digest("hex");
const metadata = (uploadId, data) => ({ schemaVersion: 1, uploadId, fileName: "fixture.png", byteLength: data.length, sha256: hash(data) });
const chunk = (data, offset = 0) => ({ schemaVersion: 1, offset, dataBase64: data.toString("base64"), sha256: hash(data) });

test("upload facade construction does no IO and domain handlers prohibit main-thread execution", async () => {
  let calls = 0;
  const uploads = new ClientImageUploads({ async initializeClientImageUploadSchema() { calls++; return { ready: true }; } });
  assert.equal(calls, 0);
  await Promise.all([uploads.initialize(), uploads.initialize()]);
  assert.equal(calls, 1);
  const forbidden = new Proxy({}, { get() { assert.fail("main thread must never reach SQLite"); } });
  for (const handler of Object.values(clientImageUploadDomainHandlers)) {
    assert.throws(() => handler(forbidden, {}), { code: "STORE_WORKER_REQUIRED" });
  }
});

for (const code of ["STORE_QUEUE_FULL", "STORE_WRITE_COMMITTED_RESULT_UNAVAILABLE"]) {
  test(`a later user operation retries failed idempotent schema setup after ${code}, without replaying the upload`, async () => {
    let schemaAttempts = 0, cleanupCalls = 0;
    const began = [];
    const uploads = new ClientImageUploads({
      async initializeClientImageUploadSchema() {
        schemaAttempts++;
        if (schemaAttempts === 1) throw Object.assign(new Error(code), {
          code, ...(code === "STORE_QUEUE_FULL" ? { outcome: "not_submitted" } : { committed: true })
        });
        return { ready: true };
      },
      async cleanupClientImageUploads() { cleanupCalls++; },
      async beginClientImageUpload(request) { began.push(request.input.uploadId); return { offset: 0 }; }
    });
    await Promise.all([
      assert.rejects(uploads.begin(identity, sessionId, { uploadId: "original_upload" }), { code }),
      assert.rejects(uploads.begin(identity, sessionId, { uploadId: "coalesced_upload" }), { code })
    ]);
    assert.equal(schemaAttempts, 1);
    assert.equal(cleanupCalls, 0);
    assert.deepEqual(began, []);
    await uploads.begin(identity, sessionId, { uploadId: "next_user_upload" });
    assert.equal(schemaAttempts, 2);
    assert.equal(cleanupCalls, 1);
    assert.deepEqual(began, ["next_user_upload"]);
  });
}

test("real writer serializes upload quota, offsets and immutable retries; tombstones prevent reuse", { timeout: 30000 }, async () => {
  const f = await fixture();
  try {
    const largeMetadata = { schemaVersion: 1, fileName: "large.png", byteLength: imageUploadPolicy.maximumBytes, sha256: "a".repeat(64) };
    const admitted = await Promise.allSettled(["quota_upload_1", "quota_upload_2", "quota_upload_3"].map(uploadId =>
      f.uploads.begin(identity, sessionId, { ...largeMetadata, uploadId })));
    assert.equal(admitted.filter(result => result.status === "fulfilled").length, 2);
    assert.equal(admitted.find(result => result.status === "rejected").reason.code, "IMAGE_UPLOAD_STORAGE_FULL");
    for (const result of admitted) if (result.status === "fulfilled") await f.uploads.remove(identity, sessionId, result.value.uploadId);
    const uploadId = "chunk_upload_1", data = Buffer.alloc(600 * 1024, 42);
    const first = data.subarray(0, imageUploadPolicy.chunkBytes), last = data.subarray(first.length);
    await f.uploads.begin(identity, sessionId, metadata(uploadId, data));
    await assert.rejects(f.uploads.append(identity, sessionId, uploadId, chunk(last, first.length)), { code: "IMAGE_UPLOAD_OFFSET_CONFLICT" });
    const results = await Promise.all([1, 2].map(() => f.uploads.append(identity, sessionId, uploadId, chunk(first))));
    assert.deepEqual(results.map(result => result.offset), [first.length, first.length]);
    await assert.rejects(f.uploads.append(identity, sessionId, uploadId, chunk(Buffer.alloc(first.length, 43))), { code: "IDEMPOTENCY_CONFLICT" });
    await assert.rejects(f.uploads.resolve(identity, sessionId, uploadId), { code: "IMAGE_UPLOAD_INCOMPLETE" });
    await assert.rejects(f.uploads.status({ deviceId: "other-device" }, sessionId, uploadId), { code: "IMAGE_UPLOAD_NOT_FOUND" });
    await assert.rejects(f.uploads.status(identity, "other-session", uploadId), { code: "IMAGE_UPLOAD_NOT_FOUND" });
    await f.uploads.append(identity, sessionId, uploadId, chunk(last, first.length));
    assert.equal((await f.uploads.resolve(identity, sessionId, uploadId)).dataBase64, data.toString("base64"));
    await f.uploads.remove(identity, sessionId, uploadId);
    await f.uploads.remove(identity, sessionId, uploadId);
    await assert.rejects(f.uploads.begin(identity, sessionId, metadata(uploadId, data)), { code: "IMAGE_UPLOAD_REMOVED" });
    await assert.rejects(f.uploads.begin(identity, sessionId, { ...metadata(uploadId, data), fileName: "changed.png" }), { code: "IDEMPOTENCY_CONFLICT" });
    const persisted = await inspect(f, "inspect", uploadId);
    assert.equal(persisted.chunks, 0);
    assert.ok(persisted.row.removed_at);
  } finally { await f.close(); }
});

test("20 MiB resolves through bounded chunks with the unchanged generic RPC limits and survives restart", { timeout: 60000 }, async () => {
  const f = await fixture();
  try {
    const uploadId = "large_upload_1", data = Buffer.alloc(imageUploadPolicy.maximumBytes, 73);
    await f.uploads.begin(identity, sessionId, metadata(uploadId, data));
    for (let offset = 0; offset < data.length; offset += imageUploadPolicy.chunkBytes) {
      await f.uploads.append(identity, sessionId, uploadId, chunk(data.subarray(offset, offset + imageUploadPolicy.chunkBytes), offset));
    }
    await f.reopen();
    const uploads = new ClientImageUploads(f.store);
    assert.equal((await uploads.begin(identity, sessionId, metadata(uploadId, data))).offset, data.length);
    let reads = 0;
    const port = {
      initializeClientImageUploadSchema: () => f.store.initializeClientImageUploadSchema(),
      async resolveClientImageUpload(input) {
        reads++;
        const result = await f.store.resolveClientImageUpload(input);
        assert.ok(Buffer.byteLength(JSON.stringify(result)) < 1024 * 1024);
        return result;
      }
    };
    const resolved = await new ClientImageUploads(port).resolve(identity, sessionId, uploadId);
    assert.equal(reads, 40);
    assert.equal(hash(Buffer.from(resolved.dataBase64, "base64")), hash(data));
    await inspect(f, "corrupt", uploadId);
    await assert.rejects(uploads.resolve(identity, sessionId, uploadId), { code: "IMAGE_UPLOAD_HASH_MISMATCH" });
  } finally { await f.close(); }
});

test("schema migration retains existing upload bytes and assigns a stable generation", { timeout: 30000 }, async () => {
  const f = await fixture({ legacy: true });
  try {
    const uploadId = "legacy_upload_1";
    assert.equal((await f.uploads.resolve(identity, sessionId, uploadId)).dataBase64, Buffer.from("legacy image").toString("base64"));
    const first = await inspect(f, "inspect", uploadId);
    assert.equal(typeof first.row.generation, "string");
    await f.store.initializeClientImageUploadSchema();
    assert.equal((await inspect(f, "inspect", uploadId)).row.generation, first.row.generation);
  } finally { await f.close(); }
});

test("every chunk rechecks expiry and generation; cleanup atomically removes expired data", { timeout: 30000 }, async () => {
  const f = await fixture();
  try {
    const uploadId = "expiry_upload_1", data = Buffer.alloc(600 * 1024, 9);
    await f.uploads.begin(identity, sessionId, metadata(uploadId, data));
    await f.uploads.append(identity, sessionId, uploadId, chunk(data.subarray(0, imageUploadPolicy.chunkBytes)));
    await f.uploads.append(identity, sessionId, uploadId, chunk(data.subarray(imageUploadPolicy.chunkBytes), imageUploadPolicy.chunkBytes));
    const request = { deviceId: identity.deviceId, sessionId, uploadId, offset: 0 };
    const first = await f.store.resolveClientImageUpload(request);
    await inspect(f, "changeGeneration", uploadId);
    await assert.rejects(f.store.resolveClientImageUpload({ ...request, offset: first.nextOffset, expectedGeneration: first.generation }), { code: "IMAGE_UPLOAD_CHANGED" });
    await inspect(f, "expire", uploadId);
    await assert.rejects(f.uploads.append(identity, sessionId, uploadId, chunk(data.subarray(0, 10))), { code: "IMAGE_UPLOAD_EXPIRED" });
    await assert.rejects(f.store.resolveClientImageUpload({ ...request, offset: first.nextOffset, expectedGeneration: "fixture-new-generation" }), { code: "IMAGE_UPLOAD_EXPIRED" });
    assert.equal((await f.uploads.cleanup()).removed, 1);
    const persisted = await inspect(f, "inspect", uploadId);
    assert.equal(persisted.row, null);
    assert.equal(persisted.chunks, 0);
  } finally { await f.close(); }
});

test("a failed chunk transaction rolls back and a write timeout is decided by its receipt without duplicate chunks", { timeout: 30000 }, async () => {
  const f = await fixture();
  let locker;
  try {
    const uploadId = "fault_upload_1", data = Buffer.from("immutable image");
    await f.uploads.begin(identity, sessionId, metadata(uploadId, data));
    await inspect(f, "abortAppend", uploadId);
    await assert.rejects(f.uploads.append(identity, sessionId, uploadId, chunk(data)), /injected append failure/);
    assert.equal((await f.uploads.status(identity, sessionId, uploadId)).offset, 0);
    await inspect(f, "clearFailure", uploadId);
    locker = new Worker(new URL("./fixtures/toolsetDatabaseLockWorker.mjs", import.meta.url), { workerData: { databasePath: f.paths.dbPath } });
    await once(locker, "message");
    // The writer was stopped mid-transaction, so the receipt is the only truth:
    // SQLite rolled the transaction back, which makes the retry below safe.
    await assert.rejects(f.store.command("appendClientImageUpload", [{ deviceId: identity.deviceId, sessionId, uploadId, input: chunk(data) }], { timeoutMs: 50 }),
      { code: "STORE_WRITE_NOT_COMMITTED", retryable: true });
    assert.equal((await f.uploads.status(identity, sessionId, uploadId)).offset, 0, "reader remains available while writer waits");
    const released = once(locker, "exit");
    locker.postMessage({ release: true });
    await released;
    assert.equal((await f.uploads.append(identity, sessionId, uploadId, chunk(data))).offset, data.length);
    assert.equal((await inspect(f, "inspect", uploadId)).chunks, 1);
  } finally { await locker?.terminate(); await f.close(); }
});

test("SQLite automatic rollback retires the uncertain writer and a later explicit operation uses a new connection", { timeout: 30000 }, async () => {
  const f = await fixture();
  try {
    const uploadId = "rollback_upload_1", data = Buffer.from("write after replacing failed connection");
    await f.uploads.begin(identity, sessionId, metadata(uploadId, data));
    await inspect(f, "rollbackAppend", uploadId);
    // RAISE(ROLLBACK) discards the mutation and its receipt together, so the
    // caller is told the write did not commit instead of being left guessing.
    await assert.rejects(f.uploads.append(identity, sessionId, uploadId, chunk(data)), {
      code: "STORE_WRITE_NOT_COMMITTED", retryable: true
    });
    assert.equal((await f.uploads.status(identity, sessionId, uploadId)).offset, 0);
    assert.equal((await inspect(f, "inspect", uploadId)).chunks, 0);
    await inspect(f, "clearFailure", uploadId);
    assert.equal((await f.uploads.append(identity, sessionId, uploadId, chunk(data))).offset, data.length);
    assert.equal((await inspect(f, "inspect", uploadId)).chunks, 1);
    assert.deepEqual(await f.uploads.resolve(identity, sessionId, uploadId), {
      fileName: "fixture.png", dataBase64: data.toString("base64")
    });
  } finally { await f.close(); }
});

test("send-time resolution stops on revocation, changed manifests or cancellation before allocating oversized results", async () => {
  const data = Buffer.from("ab"), generation = "fixture";
  const result = offset => ({ generation, fileName: "x.png", byteLength: 2, sha256: hash(data),
    expiresAt: Date.now() + 10000, offset, nextOffset: offset + 1, dataBase64: data.subarray(offset, offset + 1).toString("base64") });
  let reads = 0, expiresAt = Date.now() + 10000;
  const port = { async initializeClientImageUploadSchema() {}, async resolveClientImageUpload(input) {
    reads++; return { ...result(input.offset), expiresAt };
  } };
  const uploads = new ClientImageUploads(port);
  await assert.rejects(uploads.resolve(identity, sessionId, "fake_upload_1", { authenticate: () => reads ? { deviceId: "revoked" } : identity }), { code: "DEVICE_AUTH_REQUIRED" });
  assert.equal(reads, 1);
  port.resolveClientImageUpload = async input => ({ ...result(input.offset), expiresAt, generation: input.offset ? "changed" : generation });
  await assert.rejects(uploads.resolve(identity, sessionId, "fake_upload_1"), { code: "IMAGE_UPLOAD_CHANGED" });
  port.resolveClientImageUpload = async input => ({ ...result(input.offset), byteLength: imageUploadPolicy.maximumBytes + 1 });
  await assert.rejects(uploads.resolve(identity, sessionId, "fake_upload_1"), { code: "IMAGE_UPLOAD_HASH_MISMATCH" });
  await assert.rejects(uploads.resolve(identity, sessionId, "fake_upload_1", { signal: AbortSignal.abort() }), { code: "STORE_CANCELLED" });
});

test("tiny chunks cannot force an unbounded number of send-time RPC reads", async () => {
  const data = Buffer.alloc(maximumImageUploadChunks + 1, 1), expiresAt = Date.now() + 10000;
  let reads = 0;
  const uploads = new ClientImageUploads({ async initializeClientImageUploadSchema() {},
    async resolveClientImageUpload({ offset }) {
      reads++;
      return { generation: "fragmented", fileName: "x.png", byteLength: data.length, sha256: hash(data), expiresAt,
        offset, nextOffset: offset + 1, dataBase64: data.subarray(offset, offset + 1).toString("base64") };
    } });
  await assert.rejects(uploads.resolve(identity, sessionId, "fragmented_upload"), { code: "IMAGE_UPLOAD_TOO_FRAGMENTED" });
  assert.equal(reads, maximumImageUploadChunks);
});

async function fixture({ legacy = false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "corptie-image-domain-"));
  const paths = { dataRoot: directory, dbPath: join(directory, "corptie.sqlite"), configPath: join(directory, "config.json") };
  let store;
  const reopen = async () => {
    await store?.close();
    store = new AsyncCorptieStore({ ...paths, readConcurrency: 1, startupTimeoutMs: 10000 });
    await store.initialize();
  };
  try {
    await migrateStoreOffMainThread(paths);
    await reopen();
    await store.createSession({ id: sessionId, provider: "test-provider", title: "Upload fixture", status: "idle" });
    if (legacy) await inspect({ paths }, "createLegacySchema", "legacy_upload_1");
    const uploads = new ClientImageUploads(store);
    await uploads.initialize();
    return { paths, get store() { return store; }, uploads, reopen,
      close: async () => { await store.close(); await rm(directory, { recursive: true, force: true }); } };
  } catch (error) { await store?.close(); await rm(directory, { recursive: true, force: true }); throw error; }
}

function inspect(fixture, operation, uploadId) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./fixtures/clientImageUploadFaultWorker.mjs", import.meta.url), {
      workerData: { dbPath: fixture.paths.dbPath, operation, deviceId: identity.deviceId, uploadId }
    });
    let result;
    worker.once("message", message => { result = message; });
    worker.once("error", reject);
    worker.once("exit", code => {
      if (code || !result?.ok) reject(new Error(result?.error ?? `Fault fixture exited: ${code}`));
      else resolve(result);
    });
  });
}
