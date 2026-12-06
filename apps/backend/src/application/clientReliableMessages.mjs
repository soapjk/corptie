import { logSessionMessageLatency } from "../utils/sessionMessageLatency.mjs";
import { createHash } from "node:crypto";
import { deviceError } from "./clientDeviceAuthority.mjs";
import { parseSlashCommand } from "../commands/unifiedCommands.mjs";

export const reliableMessageLifetimeMs = 7 * 86400000;

export async function ensureReliableMessageSchema(store) {
  return store.initializeReliableMessageSchema();
}

export async function reliableReceipt(store, identity, requestId, syncTarget = false) {
  const intent = await store.readReliableMessageIntent(identity.deviceId, requestId, syncTarget);
  return receiptFromIntent(intent);
}

function receiptFromIntent(intent) {
  if (intent.deleted) throw deviceError("MESSAGE_DELETED", 410);
  return intent.receipt;
}

/** Only ordinary chat: no schedule, slash command, or implicit authorization reply. */
export async function acceptReliableMessage(api, identity, targetId, input, authenticate = () => identity, syncIntent = null) {
  const receivedAt = Date.now();
  if (!api.admitReliableMessage) throw deviceError("CAPABILITY_UNSUPPORTED", 409);
  if (!input || Array.isArray(input) || input.schemaVersion !== 1
      || Object.keys(input).some(key => !["schemaVersion", "requestId", "createdAt", "text", "images", "imageUploadIds", "mentions"].includes(key))
      || !/^[A-Za-z0-9_-]{8,128}$/.test(input.requestId ?? "")
      || typeof input.text !== "string" || input.text.length > 16000 || parseSlashCommand(input.text)) {
    throw deviceError("INVALID_MESSAGE", 400);
  }
  const uploadIds = input.imageUploadIds ?? [];
  if (!Array.isArray(uploadIds) || uploadIds.length > 8 || new Set(uploadIds).size !== uploadIds.length
      || uploadIds.some(id => typeof id !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(id))
      || (uploadIds.length && (input.images?.length ?? 0))) throw deviceError("INVALID_MESSAGE", 400);
  // Accepted requests reconcile before staging is read: clients can release
  // uploads after the durable receipt without making a lost-ACK retry fail.
  const intentTime = syncIntent ? [syncIntent.clientMessageId, syncIntent.createdAt ?? null] : input.createdAt;
  const referenceFingerprint = uploadIds.length && Array.isArray(input.mentions ?? [])
    ? createHash("sha256").update(JSON.stringify([targetId, intentTime, input.text,
      ["uploads", uploadIds], (input.mentions ?? []).map(mention => [mention?.targetType, mention?.targetId, mention?.displayName])])).digest("hex") : null;
  const images = input.images ?? [];
  const mentions = input.mentions ?? [];
  if (!validImages(images) || (!input.text.trim() && !images.length && !uploadIds.length)
      || !Array.isArray(mentions) || mentions.length > 8 || mentions.some(mention => !mention
        || Object.keys(mention).some(key => !["targetType", "targetId", "displayName"].includes(key))
        || !["project", "session", "skill", "mcp"].includes(mention.targetType)
        || typeof mention.targetId !== "string" || !mention.targetId.trim() || mention.targetId.length > 200
        || typeof mention.displayName !== "string" || !mention.displayName || mention.displayName.length > 200)) {
    throw deviceError("INVALID_MESSAGE", 400);
  }
  const createdAt = Date.parse(input.createdAt);
  if (typeof input.createdAt !== "string" || !Number.isFinite(createdAt) || createdAt > Date.now() + 300000) {
    throw deviceError("INVALID_MESSAGE_TIME", 400);
  }
  // JSON object key order is not intent. Swift encoders may reorder keys on a
  // retry, so fingerprint ordered field tuples rather than raw decoded objects.
  const fingerprint = referenceFingerprint ?? createHash("sha256").update(JSON.stringify([targetId, intentTime, input.text,
    images.map(image => [image.fileName, image.dataBase64]),
    mentions.map(mention => [mention.targetType, mention.targetId, mention.displayName])])).digest("hex");
  const expiresAt = new Date(createdAt + reliableMessageLifetimeMs).toISOString();
  const trace = syncIntent && { traceId: syncIntent.clientMessageId, sessionId: targetId,
    clientClickedAtMs: Date.parse(syncIntent.createdAt), serverReceivedAtMs: receivedAt };
  logSessionMessageLatency(trace, "server_request_received", {}, { atMs: receivedAt });
  const key = `${identity.deviceId}:${input.requestId}`;
  console.info(`[client-message] request=${input.requestId} phase=received`);
  const running = api.reliableMessagesInFlight.get(key);
  if (running) {
    if (running.fingerprint !== fingerprint) throw deviceError("IDEMPOTENCY_CONFLICT", 409);
    const result = await running.operation;
    await authenticate();
    return result;
  }
  // Reserve arrival order before attachment staging or authentication can yield.
  const binding = api.captureActiveMessageBinding(targetId, identity);
  const sessionKey = binding?.sessionId ?? targetId;
  const previous = api.reliableAdmissions.get(sessionKey);
  const admission = Promise.withResolvers();
  api.reliableAdmissions.set(sessionKey, admission.promise);
  function releaseAdmission() {
    admission.resolve();
    if (api.reliableAdmissions.get(sessionKey) === admission.promise) api.reliableAdmissions.delete(sessionKey);
  }
  const operation = (async () => {
    if (previous) await previous;
    const hasImages = Boolean(images.length || uploadIds.length);
    if (hasImages || Date.parse(expiresAt) <= Date.now()) {
      const intent = await api.messageStore.readReliableMessageIntent(identity.deviceId, input.requestId);
      const { record: existing, commandConflict } = intent;
      if (existing) {
        if (existing.payload_hash !== fingerprint) throw deviceError("IDEMPOTENCY_CONFLICT", 409);
        return receiptFromIntent(intent);
      }
      if (commandConflict) throw deviceError("IDEMPOTENCY_CONFLICT", 409);
    }
    try {
      let sessionId = targetId;
      if (hasImages) {
        const resolved = await api.session(targetId);
        if (!(await api.images?.available(resolved.session))) throw deviceError("CAPABILITY_UNSUPPORTED", 409);
        sessionId = resolved.sessionId;
      }
      const attachments = [];
      if (uploadIds.length) {
        let imageBytes = 0;
        for (const id of uploadIds) {
          // Upload staging is read only after singleflight owns this intent.
          // Resolve/import one image at a time to bound transient base64 memory.
          const image = await api.imageUploads.resolve(identity, sessionId, id, { authenticate });
          if (!validImages([image])) throw deviceError("INVALID_MESSAGE", 400);
          imageBytes += Buffer.byteLength(image.dataBase64, "base64");
          if (imageBytes > 20 * 1024 * 1024) throw deviceError("INVALID_MESSAGE", 400);
          attachments.push(await api.images.import(sessionId, image));
        }
      } else {
        for (const image of images) attachments.push(await api.images.import(sessionId, image));
      }
      await authenticate();
      if (Date.parse(expiresAt) <= Date.now()) throw deviceError("MESSAGE_EXPIRED", 410);
      const receipt = { deviceId: identity.deviceId, requestId: input.requestId, payloadHash: fingerprint,
        expiresAt, acceptedAt: new Date().toISOString() };
      binding?.assertCurrent();
      // Await the atomic receipt/message/work commit before acknowledging admission.
      const admitted = await api.admitReliableMessage(sessionId, { text: input.text,
        ...(attachments.length ? { images: attachments } : {}), ...(mentions.length ? { mentions } : {}) },
      { type: "remote-client", deviceId: identity.deviceId,
        messageId: `client:${createHash("sha256").update(key).digest("hex")}`, clientReceipt: receipt,
        ...(syncIntent && {syncCommandId: syncIntent.commandId, syncClientMessageId: syncIntent.clientMessageId, syncSessionId: targetId}) });
      logSessionMessageLatency(trace, "reliable_admission_completed");
      releaseAdmission();
      const result = admitted?.inserted && admitted.task
        ? { schemaVersion: 1, requestId: input.requestId, sessionId: admitted.task.sessionId,
          kind: "send", status: "accepted", errorCode: null, updatedAt: receipt.acceptedAt, messageId: admitted.task.taskId }
        : await reliableReceipt(api.messageStore, identity, input.requestId);
      if (!result) throw new Error("Reliable admission did not commit its receipt");
      console.info(`[client-message] request=${input.requestId} phase=accepted`);
      void Promise.resolve().then(() => api.onReceiptChanged?.(identity.deviceId, result))
        .catch(error => console.warn("[client-message] receipt notification deferred", error?.code));
      // Only release staging after the durable message owns its imported images.
      for (const id of uploadIds) {
        void Promise.resolve().then(() => api.imageUploads.remove(identity, sessionId, id))
          .catch(() => console.warn(`[client-image] upload=${id} phase=cleanup-deferred`));
      }
      // Expired requests can never be admitted again, even after their deduplication key is removed.
      api.pruneExpiredReceipts();
      return result;
    } catch (error) {
      releaseAdmission();
      // An admission or projection acknowledgement may be lost after commit.
      // Reconcile by receipt; never replay Provider work or the write command.
      let committed;
      try { committed = await api.messageStore.readReliableMessageIntent(identity.deviceId, input.requestId); }
      catch (readError) {
        if (error.dispatchState === "unknown" || error.outcome === "unknown" || error.committed === true) throw error;
        throw readError;
      }
      if (!committed.record) throw error;
      if (committed.record.payload_hash !== fingerprint) throw deviceError("IDEMPOTENCY_CONFLICT", 409);
      return receiptFromIntent(committed);
    }
  })();
  // Joiners share the reconciliation as well as the admission operation. A
  // post-commit publication failure cannot produce contradictory HTTP receipts.
  api.reliableMessagesInFlight.set(key, { fingerprint, operation });
  try {
    const result = await operation;
    api.reliableMessagesInFlight.delete(key);
    return result;
  }
  catch (error) {
    // A writer rollback can follow native submission. Keep this exact intent
    // quarantined even if the Session changes routes before a duplicate arrives.
    if (error.dispatchState === "unknown") {
      const ttl = Math.max(1, Date.parse(expiresAt) - Date.now());
      setTimeout(() => api.reliableMessagesInFlight.delete(key), ttl).unref();
      throw error;
    }
    api.reliableMessagesInFlight.delete(key);
    throw error;
  } finally { releaseAdmission(); }
}

function validImages(images) {
  return Array.isArray(images) && images.length <= 8 && images.every(image => image
    && Object.keys(image).every(key => ["fileName", "dataBase64"].includes(key))
    && typeof image.fileName === "string" && image.fileName.length <= 256
    && typeof image.dataBase64 === "string" && image.dataBase64.length <= 28 * 1024 * 1024
    && image.dataBase64.length > 0 && image.dataBase64.length % 4 === 0
    && /^[A-Za-z0-9+/]*={0,2}$/.test(image.dataBase64))
    && images.reduce((sum, image) => sum + Buffer.byteLength(image.dataBase64, "base64"), 0) <= 20 * 1024 * 1024;
}
