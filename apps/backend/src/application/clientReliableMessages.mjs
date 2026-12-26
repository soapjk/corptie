import { voiceClips, validateAudioUpload, unsupportedAudio, invalidAudio, maximumVoiceBytes } from "./voiceClip.mjs";
import { uploadPins } from "./attachmentPin.mjs";
import { fileUploads, invalidFile } from "./conversationFile.mjs";
import { logSessionMessageLatency } from "../utils/sessionMessageLatency.mjs";
import { createHash } from "node:crypto";
import { deviceError } from "./clientDeviceAuthority.mjs";
import { parseSlashCommand } from "../commands/unifiedCommands.mjs";

const confirmationRetriesByAPI = new WeakMap();

export const reliableMessageLifetimeMs = 7 * 86400000;

export async function ensureReliableMessageSchema(store) {
  return store.initializeReliableMessageSchema();
}

export async function reliableReceipt(store, identity, requestId, syncTarget = false, options = {}) {
  const intent = await store.readReliableMessageIntent(identity.deviceId, requestId, syncTarget, options);
  return receiptFromIntent(intent);
}

function receiptFromIntent(intent) {
  if (intent.deleted) throw deviceError("MESSAGE_DELETED", 410);
  return intent.receipt;
}

/** Accept chat messages and Session Channel confirmation replies. */
export async function acceptReliableMessage(api, identity, targetId, input, authenticate = () => identity, syncIntent = null) {
  const receivedAt = Date.now();
  const card = syncIntent?.interaction;
  if (!api.admitReliableMessage) throw deviceError("CAPABILITY_UNSUPPORTED", 409);
  if (!input || Array.isArray(input) || input.schemaVersion !== 1
      || Object.keys(input).some(key => !["schemaVersion", "requestId", "createdAt", "text", "images", "imageUploadIds", "imagePins", "audioUpload", "fileUploads", "mentions"].includes(key))
      || !/^[A-Za-z0-9_-]{8,128}$/.test(input.requestId ?? "")
      || typeof input.text !== "string" || input.text.length > 16000 || parseSlashCommand(input.text)) {
    throw deviceError("INVALID_MESSAGE", 400);
  }
  const uploadIds = input.imageUploadIds ?? [];
  if (!Array.isArray(uploadIds) || uploadIds.length > 8 || new Set(uploadIds).size !== uploadIds.length
      || uploadIds.some(id => typeof id !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(id))
      || (uploadIds.length && (input.images?.length ?? 0))) throw deviceError("INVALID_MESSAGE", 400);
  const pins = uploadPins(input.imagePins, uploadIds.length);
  const audio = voiceClips(input.audioUpload);
  for (const upload of audio) validateAudioUpload(upload);
  const files = fileUploads(input.fileUploads);
  const allIds = [...uploadIds, ...audio.map(clip => clip.uploadId), ...files.map(file => file.uploadId)];
  if (allIds.length + (input.images?.length ?? 0) > 8 || new Set(allIds).size !== allIds.length) {
    if (files.length) throw invalidFile();
    if (audio.length) throw invalidAudio();
    throw deviceError("INVALID_MESSAGE", 400);
  }
  // Accepted requests reconcile before staging is read: clients can release
  // uploads after the durable receipt without making a lost-ACK retry fail.
  const intentTime = syncIntent ? [syncIntent.clientMessageId, syncIntent.createdAt ?? null] : input.createdAt;
  const images = input.images ?? [];
  const mentions = input.mentions ?? [];
  if (!validImages(images) || (!input.text.trim() && !images.length && !allIds.length)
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
  const imageIntent = uploadIds.length ? ["uploads", uploadIds, ...(pins ? [pins] : [])]
    : images.map(image => [image.fileName, image.dataBase64]);
  const sounds = audio.map(clip => ["audio", clip.uploadId, clip.sha256, clip.model]);
  const media = files.length ? ["attachments", imageIntent, sounds,
    files.map(file => [file.uploadId, file.fileName, file.sha256])]
    : !sounds.length ? imageIntent : sounds.length === 1 && !imageIntent.length ? sounds[0]
    : ["attachments", imageIntent, sounds];
  const fingerprint = createHash("sha256").update(JSON.stringify([targetId, intentTime, input.text, media,
    ...(card ? [[card.messageId,card.definitionKey,card.expectedRevision,card.values]] : []),
    mentions.map(mention => [mention.targetType, mention.targetId, mention.displayName])])).digest("hex");
  const expiresAt = new Date(createdAt + reliableMessageLifetimeMs).toISOString();
  const trace = syncIntent && { traceId: syncIntent.clientMessageId, sessionId: targetId,
    clientClickedAtMs: Date.parse(syncIntent.createdAt), serverReceivedAtMs: receivedAt };
  logSessionMessageLatency(trace, "server_request_received", {}, { atMs: receivedAt });
  const key = `${identity.deviceId}:${input.requestId}`;
  let confirmationRetries = confirmationRetriesByAPI.get(api);
  if (!confirmationRetries) confirmationRetriesByAPI.set(api, confirmationRetries = new Map());
  const confirmationRetry = confirmationRetries.get(key);
  if (confirmationRetry && confirmationRetry !== fingerprint) throw deviceError("IDEMPOTENCY_CONFLICT", 409);
  console.info(`[client-message] request=${input.requestId} phase=received`);
  const recent = api.reliableMessagesInFlight.get(key);
  if (recent?.expiresAt <= Date.now()) api.reliableMessagesInFlight.delete(key);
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
    if (!api.intentKeys?.has(identity.deviceId))
      await api.prepareMessageIntents?.(identity.deviceId);
    const known = api.intentKeys?.get(identity.deviceId);
    if (card || syncIntent?.retryRejectedAt || (!confirmationRetry && (!known || known.has(input.requestId))) || Date.parse(expiresAt) <= Date.now()) {
      const intent = await api.messageStore.readReliableMessageIntent(identity.deviceId, input.requestId, Boolean(syncIntent));
      const { record: existing, commandConflict } = intent;
      if (existing) {
        if (existing.payload_hash !== fingerprint) throw deviceError("IDEMPOTENCY_CONFLICT", 409);
        if (!syncIntent?.retryRejectedAt) {
          if (intent.receipt?.status === "rejected") throw deviceError(intent.receipt.errorCode, 409);
          return receiptFromIntent(intent);
        }
        if (intent.deleted || intent.receipt?.status !== "rejected" || intent.receipt.updatedAt !== syncIntent.retryRejectedAt)
          throw deviceError("MESSAGE_RETRY_STATE_CHANGED", 409);
      }
      if (!existing && syncIntent?.retryRejectedAt) throw deviceError("MESSAGE_RETRY_STATE_CHANGED", 409);
      if (commandConflict) throw deviceError("IDEMPOTENCY_CONFLICT", 409);
    }
    try {
      let sessionId = targetId;
      const clips = [];
      let mediaBytes = 0;
      if (hasImages || audio.length || files.length) {
        binding?.assertCurrent();
        const resolved = binding?.reference ? { sessionId: binding.sessionId, session: binding.reference.metadata.session } : await api.session(targetId);
        sessionId = resolved.sessionId;
        if (files.length && !api.files?.import) throw deviceError("FILE_CAPABILITY_UNSUPPORTED", 409);
        if (hasImages && !(await api.images?.available(resolved.session))) throw deviceError("CAPABILITY_UNSUPPORTED", 409);
        if (audio.length) {
          if (!(await api.audio?.available(resolved.session))) throw unsupportedAudio();
          const catalog = await api.composer.read(sessionId);
          const model = audio[0].model;
          if (catalog?.currentModel !== model || !catalog.models?.some(m => m.id === model && m.audioInput === true)) {
            throw unsupportedAudio();
          }
          for (const upload of audio) {
            const staged = await api.imageUploads.resolve(identity, sessionId, upload.uploadId, { authenticate, audioMaxBytes: maximumVoiceBytes });
            binding?.assertCurrent();
            const clip = await api.audio.import(sessionId, staged, upload, binding?.reference);
            if (!clip || clip.sha256 !== upload.sha256 || clip.model !== model) throw invalidAudio();
            mediaBytes += 44 + 2 * clip.sampleCount;
            clips.push(clip);
          }
        }
      }
      const attachments = [];
      if (uploadIds.length) {
        for (const id of uploadIds) {
          // Upload staging is read only after singleflight owns this intent.
          // Resolve/import one image at a time to bound transient base64 memory.
          const image = await api.imageUploads.resolve(identity, sessionId, id, { authenticate });
          if (!validImages([image])) throw deviceError("INVALID_MESSAGE", 400);
          mediaBytes += Buffer.byteLength(image.dataBase64, "base64");
          if (mediaBytes > 20 * 1024 * 1024) throw deviceError("INVALID_MESSAGE", 400);
          const pin = pins?.[attachments.length];
          // importImageData verifies the digest on its one decoded buffer.
          const imported = await api.images.import(sessionId, image, binding?.reference, pin);
          if (pin && Object.keys(pin).some(key => pin[key] !== imported?.[key])) throw deviceError("INVALID_MESSAGE", 400);
          attachments.push(imported);
        }
      } else {
        for (const image of images) {
          mediaBytes += Buffer.byteLength(image.dataBase64, "base64");
          if (mediaBytes > 20 * 1024 * 1024) throw deviceError("INVALID_MESSAGE", 400);
          attachments.push(await api.images.import(sessionId, image, binding?.reference));
        }
      }
      const documents = [];
      for (const file of files) {
        const bytes = await api.imageUploads.resolve(identity, sessionId, file.uploadId, { authenticate, file });
        mediaBytes += bytes.length;
        if (mediaBytes > 20 * 1024 * 1024) throw invalidFile();
        binding?.assertCurrent();
        documents.push(await api.files.import(sessionId, bytes, file, binding?.reference));
      }
      await authenticate();
      if (Date.parse(expiresAt) <= Date.now()) throw deviceError("MESSAGE_EXPIRED", 410);
      const receipt = { deviceId: identity.deviceId, requestId: input.requestId, payloadHash: fingerprint,
        expiresAt, acceptedAt: new Date().toISOString(), ...(syncIntent?.retryRejectedAt && {retryRejectedAt:syncIntent.retryRejectedAt}) };
      binding?.assertCurrent();
      const live = !card && !syncIntent?.retryRejectedAt && !!known && !known.has(input.requestId);
      known?.add(input.requestId);
      // A live receipt acknowledges ownership by the backend's in-memory queue.
      const admitted = await api.admitReliableMessage(sessionId, { text: input.text,
        ...(documents.length && { files: documents }),
        ...(clips.length && { audio: clips }), ...(attachments.length ? { images: attachments } : {}), ...(mentions.length ? { mentions } : {}) },
      { type: "remote-client", deviceId: identity.deviceId,
        ...(card && {interactionOrigin:card.messageId}),
        messageId: `client:${createHash("sha256").update(key).digest("hex")}`, clientReceipt: receipt,
        ...(syncIntent && {syncCommandId: syncIntent.commandId, syncClientMessageId: syncIntent.clientMessageId, syncSessionId: targetId}) }, trace || null, releaseAdmission, live, card);
      logSessionMessageLatency(trace, "reliable_admission_completed");
      releaseAdmission();
      if (admitted?.mode === "session-channel-authorization") {
        confirmationRetries.delete(key);
        const request = admitted.channelRequest;
        const entry = api.reliableMessagesInFlight.get(key);
        if (entry) entry.expiresAt = Date.parse(expiresAt);
        return { schemaVersion: 1, requestId: input.requestId, sessionId: targetId,
          kind: "send", status: "accepted", errorCode: null, updatedAt: receipt.acceptedAt,
          messageId: `session-channel-authorization:${request.requestId}`,
          confirmation: { requestId: request.requestId, status: request.status } };
      }
      const result = admitted?.inserted && admitted.task
        ? { schemaVersion: 1, requestId: input.requestId, sessionId: syncIntent ? targetId : admitted.task.sessionId,
          kind: "send", status: "accepted", errorCode: null, updatedAt: receipt.acceptedAt, messageId: admitted.task.operationId }
        : await reliableReceipt(api.messageStore, identity, input.requestId, Boolean(syncIntent));
      if (!result) throw new Error("Reliable admission did not commit its receipt");
      console.info(`[client-message] request=${input.requestId} phase=accepted`);
      void Promise.resolve().then(() => api.onReceiptChanged?.(identity.deviceId, result))
        .catch(error => console.warn("[client-message] receipt notification deferred", error?.code));
      // Release staging only after the durable message owns its attachments.
      for (const id of allIds) {
        void Promise.resolve(admitted?.projection).then(() => api.imageUploads.remove(identity, sessionId, id))
          .catch(() => console.warn(`[client-image] upload=${id} phase=cleanup-deferred`));
      }
      // Expired requests can never be admitted again, even after their deduplication key is removed.
      if (admitted?.memoryAccepted) setImmediate(() => api.pruneExpiredReceipts());
      else api.pruneExpiredReceipts();
      if (admitted?.memoryAccepted) {
        const entry = api.reliableMessagesInFlight.get(key);
        if (entry) {
          entry.expiresAt = Date.parse(expiresAt);
          admitted.projection?.then(() => {
            clearTimeout(entry.timer);
            if (api.reliableMessagesInFlight.get(key) === entry) api.reliableMessagesInFlight.delete(key);
          }, () => {});
        }
      }
      return result;
    } catch (error) {
      releaseAdmission();
      if (error.confirmationReply) {
        if (!confirmationRetries.has(key)) {
          confirmationRetries.set(key, fingerprint);
          setTimeout(() => confirmationRetries.delete(key), Math.max(1, Date.parse(expiresAt) - Date.now())).unref();
        }
        throw error;
      }
      if (syncIntent?.retryRejectedAt) throw error;
      if (error.operation === "admitUserMessage") {
        if (error.outcome === "not_submitted" || error.code === "STORE_WRITE_NOT_COMMITTED") throw error;
        // The writer already stopped and its receipt lookup failed. Enqueuing a
        // second lookup against the same saturated readers stalls the reply again.
        if (error.code === "STORE_UNAVAILABLE" && error.causeCode) {
          throw Object.assign(new Error("Local database could not confirm the admission receipt.", { cause: error }),
            { code: "COMMAND_OUTCOME_UNCERTAIN", stage: "admission_receipt", outcome: "unknown", statusCode: 503 });
        }
      }
      // An admission or projection acknowledgement may be lost after commit.
      // Reconcile by receipt; never replay Provider work or the write command.
      let committed;
      try { committed = await api.messageStore.readReliableMessageIntent(identity.deviceId, input.requestId, Boolean(syncIntent)); }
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
  api.reliableMessagesInFlight.set(key, { fingerprint, operation, syncSessionId: syncIntent ? targetId : null });
  try {
    const result = await operation;
    const entry = api.reliableMessagesInFlight.get(key);
    if (entry?.expiresAt) {
      entry.timer = setTimeout(() => { if (api.reliableMessagesInFlight.get(key) === entry) api.reliableMessagesInFlight.delete(key); },
        Math.max(1, entry.expiresAt - Date.now())).unref();
    } else api.reliableMessagesInFlight.delete(key);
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

export function validImages(images) {
  return Array.isArray(images) && images.length <= 8 && images.every(image => image
    && Object.keys(image).every(key => ["fileName", "dataBase64"].includes(key))
    && typeof image.fileName === "string" && image.fileName.length <= 256
    && typeof image.dataBase64 === "string" && image.dataBase64.length <= 28 * 1024 * 1024
    && image.dataBase64.length > 0 && image.dataBase64.length % 4 === 0
    && /^[A-Za-z0-9+/]*={0,2}$/.test(image.dataBase64))
    && images.reduce((sum, image) => sum + Buffer.byteLength(image.dataBase64, "base64"), 0) <= 20 * 1024 * 1024;
}
