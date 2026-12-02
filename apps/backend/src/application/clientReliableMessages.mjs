import { createHash } from "node:crypto";
import { deviceError } from "./clientDeviceAuthority.mjs";
import { parseSlashCommand } from "../commands/unifiedCommands.mjs";

export const reliableMessageLifetimeMs = 7 * 86400000;

export async function ensureReliableMessageSchema(store) {
  return store.initializeReliableMessageSchema();
}

export async function reliableReceipt(store, identity, requestId) {
  return receiptFromIntent(await store.readReliableMessageIntent(identity.deviceId, requestId));
}

function receiptFromIntent(intent) {
  if (intent.deleted) throw deviceError("MESSAGE_DELETED", 410);
  return intent.receipt;
}

/** Only ordinary chat: no schedule, slash command, or implicit authorization reply. */
export async function acceptReliableMessage(api, identity, targetId, input, authenticate = () => identity, syncIntent = null) {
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
  if (referenceFingerprint) {
    const intent = await api.messageStore.readReliableMessageIntent(identity.deviceId, input.requestId);
    const committed = intent.record;
    if (committed) {
      if (committed.payload_hash !== referenceFingerprint) throw deviceError("IDEMPOTENCY_CONFLICT", 409);
      return receiptFromIntent(intent);
    }
  }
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
  const intent = await api.messageStore.readReliableMessageIntent(identity.deviceId, input.requestId);
  const { record: existing, commandConflict } = intent;
  if (existing) {
    if (existing.payload_hash !== fingerprint) throw deviceError("IDEMPOTENCY_CONFLICT", 409);
    return receiptFromIntent(intent);
  }
  if (commandConflict) throw deviceError("IDEMPOTENCY_CONFLICT", 409);
  const expiresAt = new Date(createdAt + reliableMessageLifetimeMs).toISOString();
  if (Date.parse(expiresAt) <= Date.now()) throw deviceError("MESSAGE_EXPIRED", 410);
  const key = `${identity.deviceId}:${input.requestId}`;
  console.info(`[client-message] request=${input.requestId} phase=received`);
  const running = api.reliableMessagesInFlight.get(key);
  if (running) {
    if (running.fingerprint !== fingerprint) throw deviceError("IDEMPOTENCY_CONFLICT", 409);
    await running.operation;
    await authenticate();
    return reliableReceipt(api.messageStore, identity, input.requestId);
  }
  const operation = (async () => {
    try {
      const resolved = await api.session(targetId);
      if ((images.length || uploadIds.length) && !(await api.images?.available(resolved.session))) throw deviceError("CAPABILITY_UNSUPPORTED", 409);
      const attachments = [];
      if (uploadIds.length) {
        let imageBytes = 0;
        for (const id of uploadIds) {
          // Upload staging is read only after singleflight owns this intent.
          // Resolve/import one image at a time to bound transient base64 memory.
          const image = await api.imageUploads.resolve(identity, resolved.sessionId, id, { authenticate });
          if (!validImages([image])) throw deviceError("INVALID_MESSAGE", 400);
          imageBytes += Buffer.byteLength(image.dataBase64, "base64");
          if (imageBytes > 20 * 1024 * 1024) throw deviceError("INVALID_MESSAGE", 400);
          attachments.push(await api.images.import(resolved.sessionId, image));
        }
      } else {
        for (const image of images) attachments.push(await api.images.import(resolved.sessionId, image));
      }
      await authenticate();
      if (Date.parse(expiresAt) <= Date.now()) throw deviceError("MESSAGE_EXPIRED", 410);
      const receipt = { deviceId: identity.deviceId, requestId: input.requestId, payloadHash: fingerprint,
        expiresAt, acceptedAt: new Date().toISOString() };
      // Await the atomic receipt/message/work commit before acknowledging admission.
      await api.admitReliableMessage(resolved.sessionId, { text: input.text,
        ...(attachments.length ? { images: attachments } : {}), ...(mentions.length ? { mentions } : {}) },
      { type: "remote-client", deviceId: identity.deviceId,
        messageId: `client:${createHash("sha256").update(key).digest("hex")}`, clientReceipt: receipt,
        ...(syncIntent && {syncCommandId: syncIntent.commandId, syncClientMessageId: syncIntent.clientMessageId}) });
      const result = await reliableReceipt(api.messageStore, identity, input.requestId);
      if (!result) throw new Error("Reliable admission did not commit its receipt");
      console.info(`[client-message] request=${input.requestId} phase=accepted`);
      await api.onReceiptChanged?.(identity.deviceId, result);
      // Only release staging after the durable message owns its imported images.
      for (const id of uploadIds) {
        try { await api.imageUploads.remove(identity, resolved.sessionId, id); }
        catch { console.warn(`[client-image] upload=${id} phase=cleanup-deferred`); }
      }
      // Expired requests can never be admitted again, even after their deduplication key is removed.
      await api.messageStore.pruneExpiredReliableMessageReceipts(new Date(Date.now() - 86400000).toISOString());
    } catch (error) {
      // An admission or projection acknowledgement may be lost after commit.
      // Reconcile by receipt; never replay Provider work or the write command.
      let committed;
      try { ({ record: committed } = await api.messageStore.readReliableMessageIntent(identity.deviceId, input.requestId)); }
      catch (readError) {
        if (error.outcome === "unknown" || error.committed === true) throw error;
        throw readError;
      }
      if (!committed) throw error;
      if (committed.payload_hash !== fingerprint) throw deviceError("IDEMPOTENCY_CONFLICT", 409);
    }
    return reliableReceipt(api.messageStore, identity, input.requestId);
  })();
  // Joiners share the reconciliation as well as the admission operation. A
  // post-commit publication failure cannot produce contradictory HTTP receipts.
  api.reliableMessagesInFlight.set(key, { fingerprint, operation });
  try { return await operation; }
  finally { api.reliableMessagesInFlight.delete(key); }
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
