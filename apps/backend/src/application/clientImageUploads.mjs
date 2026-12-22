import { createHash } from "node:crypto";
import { imageUploadPolicy, maximumImageUploadChunks } from "../store/clientImageUploadDomainContract.mjs";

export { imageUploadPolicy };

const fail = (code, statusCode = 409) => { throw Object.assign(new Error(code), { code, statusCode }); };

/** Send-time, device/Session-scoped staging. Construction never opens SQLite.
 * Fixed commands use the central writer; no SQL or transaction callbacks cross
 * the boundary. Stable upload ids/chunk offsets reconcile explicit retries. */
export class ClientImageUploads {
  #store;
  #ready;
  #removing = new Map();

  constructor(store) {
    if (typeof store?.initializeClientImageUploadSchema !== "function") {
      throw new TypeError("ClientImageUploads requires an asynchronous image-upload Store.");
    }
    this.#store = store;
  }

  initialize() {
    if (!this.#ready) {
      const ready = Promise.resolve().then(() => this.#store.initializeClientImageUploadSchema());
      this.#ready = ready;
      // Schema setup is idempotent, including a committed setup whose ACK was
      // lost. A later caller may retry this setup; the failed caller's actual
      // begin/append/remove command is never submitted or replayed here.
      ready.catch(() => { if (this.#ready === ready) this.#ready = null; });
    }
    return this.#ready;
  }

  async cleanup() {
    await this.initialize();
    return this.#store.cleanupClientImageUploads();
  }

  async begin(identity, sessionId, input) {
    await this.initialize();
    const removal = this.#removing.get(JSON.stringify([identity.deviceId, sessionId, input.uploadId]));
    if (removal) await removal;
    // Commit bounded collection independently: a later quota/conflict refusal
    // must not roll back all progress removing expired staging data.
    await this.#store.cleanupClientImageUploads();
    return this.#store.beginClientImageUpload({ deviceId: identity.deviceId, sessionId, input });
  }

  async status(identity, sessionId, uploadId) {
    if (this.#removing.has(JSON.stringify([identity.deviceId, sessionId, uploadId]))) fail("IMAGE_UPLOAD_NOT_FOUND", 404);
    await this.initialize();
    return this.#store.readClientImageUploadStatus({ deviceId: identity.deviceId, sessionId, uploadId });
  }

  async append(identity, sessionId, uploadId, input) {
    if (this.#removing.has(JSON.stringify([identity.deviceId, sessionId, uploadId]))) fail("IMAGE_UPLOAD_NOT_FOUND", 404);
    await this.initialize();
    return this.#store.appendClientImageUpload({ deviceId: identity.deviceId, sessionId, uploadId, input });
  }

  async remove(identity, sessionId, uploadId) {
    const key = JSON.stringify([identity.deviceId, sessionId, uploadId]);
    const pending = this.#removing.get(key);
    if (pending) return pending;
    const remove = this.initialize().then(() => this.#store.removeClientImageUpload({ deviceId: identity.deviceId, sessionId, uploadId }));
    this.#removing.set(key, remove);
    try { return await remove; } finally { this.#removing.delete(key); }
  }

  // Only the send path calls this operation. Every RPC result contains at most
  // 512 KiB of attachment bytes. Return the verified buffer directly for audio
  // so it does not make another base64 round trip before WAV validation.
  async resolve(identity, sessionId, uploadId, { authenticate = () => identity, signal, audioMaxBytes, file } = {}) {
    if (this.#removing.has(JSON.stringify([identity.deviceId, sessionId, uploadId]))) fail("IMAGE_UPLOAD_NOT_FOUND", 404);
    const deviceId = identity?.deviceId;
    await this.initialize();
    let manifest, bytes, offset = 0, chunkCount = 0;
    const digest = createHash("sha256");
    do {
      if (signal?.aborted) fail("STORE_CANCELLED", 499);
      if (++chunkCount > maximumImageUploadChunks) fail("IMAGE_UPLOAD_TOO_FRAGMENTED", 413);
      const currentIdentity = await authenticate();
      if (currentIdentity?.deviceId !== deviceId) fail("DEVICE_AUTH_REQUIRED", 401);
      const chunk = await this.#store.resolveClientImageUpload({ deviceId, sessionId, uploadId,
        offset, expectedGeneration: manifest?.generation ?? null });
      assertChunk(chunk, offset);
      if (!manifest) {
        manifest = { generation: chunk.generation, fileName: chunk.fileName,
          byteLength: chunk.byteLength, sha256: chunk.sha256, expiresAt: chunk.expiresAt };
        if (file && (file.fileName !== manifest.fileName || file.sha256 !== manifest.sha256)) fail("INVALID_FILE_ATTACHMENT", 400);
        if (audioMaxBytes != null && manifest.byteLength > audioMaxBytes) fail("INVALID_AUDIO", 413);
        bytes = Buffer.alloc(manifest.byteLength);
      } else if (["generation", "fileName", "byteLength", "sha256", "expiresAt"].some(key => chunk[key] !== manifest[key])) {
        fail("IMAGE_UPLOAD_CHANGED");
      }
      const data = Buffer.from(chunk.dataBase64, "base64");
      if (data.length !== chunk.nextOffset - offset || data.toString("base64") !== chunk.dataBase64) {
        fail("IMAGE_UPLOAD_HASH_MISMATCH", 422);
      }
      digest.update(data);
      data.copy(bytes, offset);
      offset = chunk.nextOffset;
    } while (offset < manifest.byteLength);
    if (signal?.aborted) fail("STORE_CANCELLED", 499);
    if ((await authenticate())?.deviceId !== deviceId) fail("DEVICE_AUTH_REQUIRED", 401);
    if (manifest.expiresAt <= Date.now()) fail("IMAGE_UPLOAD_EXPIRED", 410);
    if (digest.digest("hex") !== manifest.sha256) fail("IMAGE_UPLOAD_HASH_MISMATCH", 422);
    if (audioMaxBytes != null || file) return bytes;
    return { fileName: manifest.fileName, dataBase64: bytes.toString("base64") };
  }
}

function assertChunk(chunk, offset) {
  if (!chunk || typeof chunk.generation !== "string" || !chunk.generation || chunk.generation.length > 128
    || typeof chunk.fileName !== "string" || !chunk.fileName || chunk.fileName.length > 256
    || !Number.isSafeInteger(chunk.byteLength) || chunk.byteLength < 1 || chunk.byteLength > imageUploadPolicy.maximumBytes
    || !/^[a-f0-9]{64}$/.test(chunk.sha256 ?? "") || !Number.isSafeInteger(chunk.expiresAt)
    || chunk.offset !== offset || !Number.isSafeInteger(chunk.nextOffset) || chunk.nextOffset <= offset
    || chunk.nextOffset > chunk.byteLength || chunk.nextOffset - offset > imageUploadPolicy.chunkBytes
    || typeof chunk.dataBase64 !== "string" || chunk.dataBase64.length > Math.ceil(imageUploadPolicy.chunkBytes / 3) * 4
    || chunk.dataBase64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(chunk.dataBase64)) {
    fail("IMAGE_UPLOAD_HASH_MISMATCH", 422);
  }
}
