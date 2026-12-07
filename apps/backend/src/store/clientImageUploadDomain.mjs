import { createHash, randomUUID } from "node:crypto";
import { isMainThread } from "node:worker_threads";
import { imageUploadPolicy, maximumImageUploadChunks } from "./clientImageUploadDomainContract.mjs";

const hash = data => createHash("sha256").update(data).digest("hex");
const fail = (code, statusCode = 409) => { throw Object.assign(new Error(code), { code, statusCode }); };

// Each fixed operation is wrapped by the central executor's read snapshot or
// single-writer transaction. No filesystem effects or nested transactions.
export const clientImageUploadDomainHandlers = Object.freeze({
  initializeClientImageUploadSchema(store) {
    assertWorker();
    store.db.run(`CREATE TABLE IF NOT EXISTS client_image_uploads (
      device_id TEXT NOT NULL, upload_id TEXT NOT NULL, session_id TEXT NOT NULL,
      file_name TEXT NOT NULL, byte_length INTEGER NOT NULL, sha256 TEXT NOT NULL,
      expires_at INTEGER NOT NULL, generation TEXT, removed_at INTEGER,
      PRIMARY KEY(device_id, upload_id))`);
    store.db.run(`CREATE TABLE IF NOT EXISTS client_image_chunks (
      device_id TEXT NOT NULL, upload_id TEXT NOT NULL, offset INTEGER NOT NULL,
      data BLOB NOT NULL, PRIMARY KEY(device_id, upload_id, offset))`);
    const columns = store.selectAll("PRAGMA table_info(client_image_uploads)");
    if (!columns.some(column => column.name === "generation")) store.db.run("ALTER TABLE client_image_uploads ADD COLUMN generation TEXT");
    if (!columns.some(column => column.name === "removed_at")) store.db.run("ALTER TABLE client_image_uploads ADD COLUMN removed_at INTEGER");
    store.db.run("UPDATE client_image_uploads SET generation=lower(hex(randomblob(16))) WHERE generation IS NULL");
    store.db.run("CREATE INDEX IF NOT EXISTS client_image_uploads_expiry ON client_image_uploads(expires_at)");
    return { ready: true };
  },

  beginClientImageUpload(store, request) {
    assertWorker();
    assertScope(request);
    const input = request.input;
    if (!input || Array.isArray(input) || input.schemaVersion !== 1
      || Object.keys(input).some(key => !["schemaVersion", "uploadId", "fileName", "byteLength", "sha256"].includes(key))
      || !validUploadId(input.uploadId) || typeof input.fileName !== "string" || !input.fileName || input.fileName.length > 256
      || !Number.isSafeInteger(input.byteLength) || input.byteLength < 1 || input.byteLength > imageUploadPolicy.maximumBytes
      || !/^[a-f0-9]{64}$/.test(input.sha256 ?? "")) fail("INVALID_IMAGE_UPLOAD", 400);
    const now = Date.now();
    cleanupExpired(store, now);
    const previous = store.selectOne("SELECT * FROM client_image_uploads WHERE device_id=? AND upload_id=?", [request.deviceId, input.uploadId]);
    if (previous) {
      if (previous.session_id !== request.sessionId || previous.file_name !== input.fileName
        || previous.byte_length !== input.byteLength || previous.sha256 !== input.sha256) fail("IDEMPOTENCY_CONFLICT");
      if (previous.removed_at != null) fail("IMAGE_UPLOAD_REMOVED", 410);
      return status(store, { ...request, uploadId: input.uploadId }, now);
    }
    const session = store.getSession(request.sessionId);
    if (!session || session.deletedAt || session.status === "deleted") fail("SESSION_NOT_FOUND", 404);
    const owned = store.selectOne(`SELECT COUNT(*) AS records,
      SUM(CASE WHEN removed_at IS NULL THEN 1 ELSE 0 END) AS n,
      COALESCE(SUM(CASE WHEN removed_at IS NULL THEN byte_length ELSE 0 END),0) AS bytes
      FROM client_image_uploads WHERE device_id=?`, [request.deviceId]);
    const global = store.selectOne(`SELECT COUNT(*) AS records,
      COALESCE(SUM(CASE WHEN removed_at IS NULL THEN byte_length ELSE 0 END),0) AS bytes FROM client_image_uploads`);
    // Tombstones also have a bound; removing data must not permit an unlimited
    // number of deduplication records during the seven-day retention window.
    if (owned.n >= 64 || owned.records >= 4096 || global.records >= 65536
      || owned.bytes + input.byteLength > 40 * 1024 * 1024
      || global.bytes + input.byteLength > 256 * 1024 * 1024) fail("IMAGE_UPLOAD_STORAGE_FULL", 503);
    store.db.run(`INSERT INTO client_image_uploads
      (device_id,upload_id,session_id,file_name,byte_length,sha256,expires_at,generation,removed_at)
      VALUES (?,?,?,?,?,?,?,?,NULL)`, [request.deviceId, input.uploadId, request.sessionId, input.fileName,
      input.byteLength, input.sha256, now + imageUploadPolicy.maximumAgeSeconds * 1000, randomUUID()]);
    return status(store, { ...request, uploadId: input.uploadId }, now);
  },

  readClientImageUploadStatus(store, request) {
    assertWorker();
    return status(store, request, Date.now());
  },

  appendClientImageUpload(store, request) {
    assertWorker();
    const now = Date.now();
    const row = upload(store, request, now);
    const input = request.input;
    const data = Object.hasOwn(request, preparedChunk) ? request[preparedChunk] : decodeChunk(input);
    if (!data || input.offset + data.length > row.byte_length) fail("INVALID_IMAGE_CHUNK", 400);
    const previous = store.selectOne("SELECT data FROM client_image_chunks WHERE device_id=? AND upload_id=? AND offset=?",
      [request.deviceId, request.uploadId, input.offset]);
    if (previous) {
      if (!Buffer.from(previous.data).equals(data)) fail("IDEMPOTENCY_CONFLICT");
    } else {
      const progress = chunkProgress(store, request);
      if (progress.n !== input.offset) fail("IMAGE_UPLOAD_OFFSET_CONFLICT");
      if (progress.chunks >= maximumImageUploadChunks) fail("IMAGE_UPLOAD_TOO_FRAGMENTED", 413);
      store.db.run("INSERT INTO client_image_chunks VALUES (?,?,?,?)", [request.deviceId, request.uploadId, input.offset, data]);
    }
    return status(store, request, now);
  },

  resolveClientImageUpload(store, request) {
    assertWorker();
    const row = upload(store, request, Date.now());
    if (!Number.isSafeInteger(request.offset) || request.offset < 0 || request.offset >= row.byte_length
      || (request.offset > 0 && typeof request.expectedGeneration !== "string")) fail("INVALID_IMAGE_CHUNK", 400);
    if (request.expectedGeneration != null && request.expectedGeneration !== row.generation) fail("IMAGE_UPLOAD_CHANGED");
    const progress = chunkProgress(store, request);
    if (progress.n !== row.byte_length) fail("IMAGE_UPLOAD_INCOMPLETE");
    if (progress.chunks > maximumImageUploadChunks) fail("IMAGE_UPLOAD_TOO_FRAGMENTED", 413);
    const chunk = store.selectOne("SELECT data FROM client_image_chunks WHERE device_id=? AND upload_id=? AND offset=?",
      [request.deviceId, request.uploadId, request.offset]);
    if (!chunk) fail("IMAGE_UPLOAD_INCOMPLETE");
    const data = Buffer.from(chunk.data);
    if (!data.length || data.length > imageUploadPolicy.chunkBytes || request.offset + data.length > row.byte_length) {
      fail("IMAGE_UPLOAD_HASH_MISMATCH", 422);
    }
    return { generation: row.generation, fileName: row.file_name, byteLength: row.byte_length,
      sha256: row.sha256, expiresAt: row.expires_at, offset: request.offset,
      nextOffset: request.offset + data.length, dataBase64: data.toString("base64") };
  },

  removeClientImageUpload(store, request) {
    assertWorker();
    assertScope(request, true);
    const row = store.selectOne("SELECT session_id,removed_at FROM client_image_uploads WHERE device_id=? AND upload_id=?",
      [request.deviceId, request.uploadId]);
    // Idempotent deletion reveals no data about another device's upload.
    if (!row) return { removed: true, uploadId: request.uploadId };
    if (row.session_id !== request.sessionId) fail("IMAGE_UPLOAD_NOT_FOUND", 404);
    if (row.removed_at == null) {
      store.db.run("DELETE FROM client_image_chunks WHERE device_id=? AND upload_id=?", [request.deviceId, request.uploadId]);
      store.db.run("UPDATE client_image_uploads SET removed_at=? WHERE device_id=? AND upload_id=?",
        [Date.now(), request.deviceId, request.uploadId]);
    }
    return { removed: true, uploadId: request.uploadId };
  },

  cleanupClientImageUploads(store) {
    assertWorker();
    return { removed: cleanupExpired(store, Date.now()) };
  }
});

const preparedChunk = Symbol("prepared upload chunk");

export function prepareClientImageChunk(request) {
  if (request && typeof request === "object") request[preparedChunk] = decodeChunk(request.input);
}

// A malformed chunk is rejected after the transaction checks the upload owner
// and expiry, preserving the existing error precedence.
function decodeChunk(input) {
  if (!input || Array.isArray(input) || input.schemaVersion !== 1
    || Object.keys(input).some(key => !["schemaVersion", "offset", "dataBase64", "sha256"].includes(key))
    || !Number.isSafeInteger(input.offset) || input.offset < 0 || typeof input.dataBase64 !== "string"
    || !input.dataBase64.length || input.dataBase64.length > Math.ceil(imageUploadPolicy.chunkBytes / 3) * 4
    || input.dataBase64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(input.dataBase64)) return null;
  const data = Buffer.from(input.dataBase64, "base64");
  if (!data.length || data.length > imageUploadPolicy.chunkBytes || data.toString("base64") !== input.dataBase64
    || hash(data) !== input.sha256) return null;
  return data;
}

function assertWorker() {
  if (isMainThread) fail("STORE_WORKER_REQUIRED", 500);
}

function validUploadId(value) { return typeof value === "string" && /^[A-Za-z0-9_-]{8,128}$/.test(value); }

function assertScope(request, withUpload = false) {
  if (!request || typeof request.deviceId !== "string" || !request.deviceId || request.deviceId.length > 512
    || typeof request.sessionId !== "string" || !request.sessionId || request.sessionId.length > 512
    || (withUpload && !validUploadId(request.uploadId))) fail("INVALID_IMAGE_UPLOAD", 400);
}

function upload(store, request, now) {
  assertScope(request, true);
  const row = store.selectOne("SELECT * FROM client_image_uploads WHERE device_id=? AND upload_id=? AND session_id=?",
    [request.deviceId, request.uploadId, request.sessionId]);
  if (!row || row.removed_at != null) fail("IMAGE_UPLOAD_NOT_FOUND", 404);
  if (row.expires_at <= now) fail("IMAGE_UPLOAD_EXPIRED", 410);
  return row;
}

function chunkProgress(store, request) {
  return store.selectOne("SELECT COALESCE(SUM(length(data)),0) AS n,COUNT(*) AS chunks FROM client_image_chunks WHERE device_id=? AND upload_id=?",
    [request.deviceId, request.uploadId]);
}

function status(store, request, now) {
  const row = upload(store, request, now);
  return { schemaVersion: 1, uploadId: request.uploadId, offset: chunkProgress(store, request).n, byteLength: row.byte_length, sha256: row.sha256 };
}

function cleanupExpired(store, now) {
  const rows = store.selectAll("SELECT device_id,upload_id FROM client_image_uploads WHERE expires_at<=? LIMIT 100", [now]);
  for (const row of rows) {
    store.db.run("DELETE FROM client_image_chunks WHERE device_id=? AND upload_id=?", [row.device_id, row.upload_id]);
    store.db.run("DELETE FROM client_image_uploads WHERE device_id=? AND upload_id=?", [row.device_id, row.upload_id]);
  }
  return rows.length;
}
