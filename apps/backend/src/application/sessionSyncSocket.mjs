import { onlyKeys } from "../domain/messageInteraction.mjs";
import { isDecisionItemType } from "../domain/timelineItemContract.mjs";
import { logError } from "../utils/errorDiagnostics.mjs";
import { sessionSyncRequestId, supportsBatchParts } from "../contracts/sessionSyncWire.mjs";
import { publicClientMessage } from "./publicClientMessage.mjs";
import { compactSyncChanges, turnOperation } from "../store/sessionSyncRead.mjs";
import { createHash, randomUUID } from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";
import { hasSessionRequestHeaders } from "../utils/sessionRequestHeaders.mjs";

export const sessionSyncPath = "/api/session-sync";
const protocol = "corptie.session.v1";
const fragmentSize = 256 * 1024;
const batchLimit = 8 * 1024 * 1024;
const frameLimit = supportsBatchParts ? fragmentSize : batchLimit;
const heartbeatMs = 15_000;
const isId = id => typeof id === "string" && id.length > 0 && id.length <= 512;
const validRevision = value => typeof value === "string" && /^(0|[1-9][0-9]{0,31})$/.test(value);
const fail = code => { throw Object.assign(new Error(code), { code }); };
function publicError(error) {
  if (error?.code === "SESSION_NOT_AVAILABLE") return {code: "SESSION_NOT_FOUND", message: "会话已删除或不可访问。", retryable: false};
  const code = /^[A-Z][A-Z_0-9]{0,79}$/.test(error?.code) ? error.code : "SYNC_UNAVAILABLE";
  if (code === "COMMAND_OUTCOME_UNCERTAIN" && error.stage === "admission_receipt") {
    const timedOut = ["STORE_QUEUE_TIMEOUT", "STORE_READ_TIMEOUT"].includes(error.cause?.causeCode);
    return { code, message: timedOut ? "本地数据库查询发送回执超时，送达状态待确认。" : "本地数据库无法读取发送回执，送达状态待确认。", retryable: false };
  }
  const messages = {
    REVISION_CONFLICT:"另一台设备已更新这份记录。", SOURCE_CHANGED:"原计划已变化，请查看最新卡片。",
    SOURCE_REMOVED:"原计划不再可用。", ALREADY_SUBMITTED:"这份记录已经提交。",
    INVALID_VALUES:"记录数据不符合计划，请检查范围和必填项。", ACCESS_DENIED:"当前连接无权访问私人记录。",
    QUEUE_PAUSE_UNCONFIRMED: "未能确认消息队列已暂停，尚未发送停止请求。",
    SESSION_INTERRUPT_TIMEOUT: "停止回执超时，当前执行是否停止尚未确认。",
    PROVIDER_TURN_STATE_UNKNOWN: "暂时无法确认这一轮是否仍在执行，请稍后再试。",
    NO_ACTIVE_RUN: "目标轮次已结束。",
    SESSION_NOT_AVAILABLE: "会话已删除或不可访问。", PROTOCOL_UNSUPPORTED: "请升级客户端。",
    IDEMPOTENCY_CONFLICT: "此命令 ID 已用于另一项操作。", SESSION_INTERRUPT_TARGET_CHANGED: "目标轮次已结束。",
    AUDIO_INPUT_UNSUPPORTED: "当前模型不支持语音输入，或发送前模型已切换。请检查模型后重试。",
    INVALID_AUDIO: "录音损坏或超出时长限制，请重新录音。",
    CAPABILITY_UNSUPPORTED: "当前会话不支持此操作。", INVALID_COMMAND: "命令参数无效。",
    STORE_WRITE_NOT_COMMITTED: "本地数据库写入未提交。", STORE_QUEUE_TIMEOUT: "等待本地数据库处理超时。",
    STORE_UNAVAILABLE: "本地数据库暂时不可用，无法确认操作结果。",
    COMMAND_OUTCOME_UNCERTAIN: "未收到确认回执，操作结果仍未知。", SYNC_UNAVAILABLE: "同步暂时不可用，请重新连接。"
  };
  return { code, message: messages[code] ?? `操作未完成（${code}）。`, retryable: ["SYNC_UNAVAILABLE","RATE_LIMITED"].includes(code) };
}

export { sessionSyncRequestId };

async function runCommand(gateway, identity, frame, authenticate, stopping) {
  const {commandId, sessionId, operation, params} = frame;
  if (!isId(commandId) || !isId(sessionId) || !params || typeof params !== "object" || Array.isArray(params)) fail("INVALID_COMMAND");
  if (!gateway.resourceWritesAllowed) fail("CAPABILITY_UNSUPPORTED");
  const api = gateway.sessionAPI;
  // The domain receipt identifiers have a narrower grammar than protocol IDs.
  const requestId = sessionSyncRequestId(commandId);
  if (operation === "send" && Object.hasOwn(params,"interaction")) {
    const {clientMessageId, createdAt, interaction} = params;
    if (!isId(clientMessageId) || typeof createdAt !== "string" ||
        !onlyKeys(params,["clientMessageId","createdAt","interaction"])) fail("INVALID_COMMAND");
    const target = await api.interactionTarget(identity,sessionId,authenticate);
    const {text,card} = await api.messageStore.prepareInteractionSubmission(target,interaction);
    authenticate();
    const result = await api.reliableMessage(identity,sessionId,{schemaVersion:1,requestId,createdAt,text},
      authenticate,{clientMessageId,createdAt,commandId,interaction:card});
    return {messageId:result.messageId,clientMessageId};
  }
  if (operation === "send") {
    const {clientMessageId, createdAt, text, mentions, imageUploadIds, imagePins, audioUpload, fileUploads} = params;
    if ((params.retryRejectedAt !== undefined && (typeof params.retryRejectedAt !== "string" || !Number.isFinite(Date.parse(params.retryRejectedAt)))) || !isId(clientMessageId) || Object.keys(params).some(key => !["clientMessageId","createdAt","text","mentions","imageUploadIds","imagePins","audioUpload","fileUploads","retryRejectedAt"].includes(key))) fail("INVALID_COMMAND");
    const result = await api.reliableMessage(identity, sessionId, {
      schemaVersion: 1, requestId, createdAt: createdAt ?? new Date().toISOString(), text, mentions, imageUploadIds,
      ...(fileUploads !== undefined && { fileUploads }), ...(audioUpload !== undefined && { audioUpload }), ...(imagePins !== undefined && { imagePins })
    }, authenticate, { clientMessageId, createdAt, commandId, retryRejectedAt:params.retryRejectedAt });
    return { messageId: result.messageId, clientMessageId, ...(result.confirmation && { confirmation: result.confirmation }) };
  }
  if (operation !== "interrupt" || !isId(params.turnId) || (params.bindingId !== undefined && !isId(params.bindingId))
      || Object.keys(params).some(key => key !== "turnId" && key !== "bindingId")) fail("INVALID_COMMAND");
  const hold = await api.holdLiveInterrupt?.(sessionId, params.turnId, params.bindingId);
  try {
    return await runStop(api, identity, sessionId, params, requestId, authenticate, stopping, hold);
  } finally {
    hold?.release();
  }
}

async function runStop(api, identity, sessionId, {turnId, bindingId}, requestId, authenticate, stopping, hold) {
  const resolved = await api.session(sessionId);
  const target = [resolved.sessionId, turnId];
  if (bindingId) target.push(bindingId);
  const fingerprint = createHash("sha256").update(JSON.stringify(target)).digest("hex");
  const principal = identity.deviceId;
  await api.schemaReady;
  api.intentKeys?.get(principal)?.add(requestId);
  const claim = await api.messageStore.claimClientCommandReceipt({principal, requestId, sessionId: resolved.sessionId, kind: "stop", fingerprint});
  const key = JSON.stringify([principal, requestId]);
  if (claim.inserted) {
    const dispatch = async () => {
      try {
        const action = (await api.actions(resolved.session)).interrupt;
        // A matching lane can finish while the command receipt is being
        // claimed. No native interrupt remains in that case, only the same
        // authorized queue pause. Capability/permission denial still wins.
        const endedInFlight = action?.reason === "NO_ACTIVE_TURN" && await hold?.finished()
          && api.setMessageQueuePausedHandler;
        if (!action?.available && !endedInFlight) fail("SESSION_INTERRUPT_TARGET_CHANGED");
        authenticate();
        const result = await api.stop(resolved.sessionId, {type: "remote-client", deviceId: principal},
          {expectedTurnId: turnId, expectedBindingId: bindingId, ackOnly: true, returnQueueState: true, liveHold: hold});
        await api.update(principal, requestId, result?.alreadyEnded ? "completed" : "stop_requested", null,
          result?.messageQueue ? {messageQueue: result.messageQueue, alreadyEnded: result.alreadyEnded === true} : null);
      } catch (error) {
        if (!error.messageQueue && ["SESSION_INTERRUPT_TARGET_CHANGED", "NO_ACTIVE_RUN"].includes(error.code)) {
          const terminal = await api.store.readSessionSyncTerminal(resolved.sessionId, turnId);
          if (terminal) {
            await api.update(principal, requestId, "completed", null, {turn: terminal});
            return;
          }
        }
        await api.update(principal, requestId, "rejected", publicError(error).code,
          error.messageQueue ? {messageQueue: error.messageQueue} : null);
      }
    };
    stopping.set(key, dispatch().finally(() => stopping.delete(key)));
  }
  await stopping.get(key);
  const result = await api.messageStore.readClientCommandReceipt(principal, requestId);
  const details = result?.result_json ? (JSON.parse(result.result_json) ?? {}) : {};
  if (!["completed", "stop_requested"].includes(result?.status)) {
    const code = result?.error_code ?? "COMMAND_OUTCOME_UNCERTAIN";
    throw Object.assign(new Error(code), {code, messageQueue: details.messageQueue});
  }
  return { turnId, ...details };
}

function liveOperation(event) {
  const item = event.payload?.item;
  const turnStatus = { "turn.started": "running", "turn.completed": "completed",
    "turn.cancelled": "cancelled", "turn.failed": "failed" }[event.type];
  let operation;
  if (turnStatus) {
    operation = turnOperation({turn_id: event.turnId, execution_status: turnStatus,
      failure_json: JSON.stringify(event.payload?.error ?? null)});
    if (turnStatus === "completed") operation.outcomeSummary = "本轮已结束。";
  } else if (item?.id && (isDecisionItemType(item.type) || item.type === "userInput" || ["assistant.message.started","assistant.message.delta","assistant.message.completed",
    "tool.started","tool.progress","tool.completed","tool.failed","interaction.requested","interaction.resolved","interaction.submitted"].includes(event.type)) && item.type !== "userMessage") {
    operation = { op: "timeline.upsert", itemId: item.id,
      item: publicClientMessage({...item, turnId: event.turnId}) };
  }
  return operation;
}

export class SessionSyncSocketServer {
  constructor(gateway) {
    this.gateway = gateway;
    this.listeners = new Set();
    this.liveListeners = new Set();
    this.itemListeners = new Set();
    this.interactionListeners = new Set();
    this.stopping = new Map();
    this.connections = new Set();
    this.deviceRoutes = new Map();
    this.wss = new WebSocketServer({noServer: true, perMessageDeflate: false, maxPayload: frameLimit,
      clientTracking: false, handleProtocols: protocols => protocols.has(protocol) && protocol});
  }

  upgrade(request, socket, head) {
    const reject = (status, reason) => {
      logError("session-sync.upgrade", reason, { status: Number.parseInt(status), stage: "upgrade" });
      socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    };
    if (request.url !== sessionSyncPath) return reject("403 Forbidden", "WRONG_SYNC_PATH");
    if (request.headers.origin) return reject("403 Forbidden", "ORIGIN_NOT_ALLOWED");
    if (hasSessionRequestHeaders(request)) return reject("403 Forbidden", "SESSION_HEADERS_NOT_ALLOWED");
    if (!(request.headers["sec-websocket-protocol"] ?? "").split(",").some(p => p.trim() === protocol)) {
      return reject("426 Upgrade Required", "PROTOCOL_UNSUPPORTED");
    }
    const gateway = this.gateway;
    const authenticate = () => gateway.authenticateRequest(request);
    try {
      const identity = authenticate();
      if (!gateway.sessionAPI) return reject("503 Service Unavailable", "SESSION_API_UNAVAILABLE");
      this.wss.handleUpgrade(request, socket, head, ws => {
        this.deviceRoutes.set(ws, { deviceId: identity.deviceId, route: request.headers["x-corptie-relay-cloud-device-id"] ? "cloud" : "lan" });
        ws.once("close", () => this.deviceRoutes.delete(ws));
        gateway.sockets.set(socket, identity.deviceId);
        socket.once("close", () => gateway.sockets.delete(socket));
        this.attach(ws, identity, () => {
          const fresh = authenticate();
          if (fresh.deviceId !== identity.deviceId || fresh.serverId !== identity.serverId) fail("INVALID_CREDENTIAL");
          return fresh;
        });
      });
    } catch (error) {
      reject("401 Unauthorized", error);
    }
  }

  hasLiveSubscription(sessionId, logicalId) {
    for (const subscriptions of this.connections) {
      for (const sub of subscriptions.values()) {
        if (sub.live && (sub.canonicalId === sessionId || sub.sessionId === sessionId || sub.sessionId === logicalId)) return true;
      }
    }
    return false;
  }

  publishItem(sessionId, item) {
    if (!item?.id) return;
    const operation = {op:"timeline.upsert", itemId:item.id, item:publicClientMessage(item)};
    for (const listener of this.itemListeners) listener(sessionId, operation);
  }

  publishLive(providerId, physicalId, envelopeFor, activeReference) {
    for (const listener of this.liveListeners) listener(providerId, physicalId, envelopeFor, activeReference);
  }

  wake(ids, summaries = false) {
    for (const listener of this.listeners) listener(ids, summaries);
  }

  attach(ws, identity, authenticate) {
    const gateway = this.gateway;
    const subscriptions = new Map();
    this.connections.add(subscriptions);
    const connectionId = randomUUID();
    let ready = false, initializing = null;
    const authExpired = error => {
      logError("session-sync.revalidate", error, { operationId: connectionId });
      if (ws.readyState !== WebSocket.OPEN) return;
      ws.send(JSON.stringify({type: "error", error: {code: "AUTH_EXPIRED", message: "请重新连接账户。", retryable: false}}));
      ws.close(1008, "AUTH_REQUIRED");
    };
    const send = frame => {
      if (ws.readyState !== WebSocket.OPEN) return;
      try { authenticate(); } catch (error) { authExpired(error); return; }
      const body = JSON.stringify(frame);
      const bytes = Buffer.byteLength(body);
      if (bytes > batchLimit || ws.bufferedAmount + bytes * 1.4 > batchLimit * 2) { logError("session-sync.close", "SYNC_BACKPRESSURE", { operationId: connectionId }); ws.close(1013, "SYNC_BACKPRESSURE"); return; }
      if (bytes <= fragmentSize) { ws.send(body); return; }
      if (!supportsBatchParts) {
        // RFC 6455 continuations are one UTF-8 JSON message to the receiver.
        // A connection lost mid-message never exposes a partially applied batch.
        const payload = Buffer.from(body);
        for (let offset = 0; offset < bytes; offset += fragmentSize) {
          ws.send(payload.subarray(offset, offset + fragmentSize), {binary: false, fin: offset + fragmentSize >= bytes});
        }
        return;
      }
      const data = Buffer.from(body), batchId = randomUUID(), size = 160 * 1024;
      const partCount = Math.ceil(bytes / size);
      for (let partIndex = 0; partIndex < partCount; partIndex++) {
        ws.send(JSON.stringify({ type: "batchPart", subscriptionId: frame.subscriptionId, batchId, partIndex, partCount,
          data: data.subarray(size * partIndex, size * (partIndex + 1)).toString("base64") }));
      }
    };
    const current = sub => subscriptions.get(sub.subscriptionId) === sub && ws.readyState === WebSocket.OPEN;
    const read = async sub => {
      if (sub.scope === "summaries") {
        return gateway.sessionAPI.store.readSessionSyncSummaries(sub.projectId, sub.revision);
      }
      const { canonicalId, ...result } = await gateway.sessionAPI.store.readSessionSync(sub.canonicalId ?? sub.sessionId, sub.revision, !sub.canonicalId);
      sub.canonicalId ??= canonicalId ?? sub.sessionId;
      return result;
    };
    // Only remember source addresses, never private values. Withdrawal and deletion
    // already arrive through the durable cursor, even if another client initiated them.
    const trackSubmission = (sub,state) => {
      if (state.submittedMessageId && Object.keys(state.values.items).length) {
        (sub.submittedCards ??= new Map()).set(state.submittedMessageId,
          {messageId:state.messageId,definitionKey:state.definitionKey});
      }
    };
    const refreshRemovedSummary = async (sub, id) => {
      const card = sub.submittedCards.get(id);
      if (!card) return;
      const api = gateway.sessionAPI;
      const target = await api.interactionTarget(identity,sub.sessionId,authenticate);
      if (!current(sub) || target !== sub.canonicalId) return;
      const [state] = await api.messageStore.readMessageInteractions(target,[card]);
      if (state?.submittedMessageId !== id || !current(sub)) return;
      authenticate();
      sub.submittedCards.delete(id);
      send({type:"interaction.updated",sessionId:sub.sessionId,subscriptionId:sub.subscriptionId,state});
    };
    const pump = async sub => {
      sub.dirty = true;
      if (sub.running) return;
      sub.running = true;
      const address = { subscriptionId: sub.subscriptionId, ...(sub.sessionId && {sessionId: sub.sessionId}) };
      try {
        while (current(sub) && sub.dirty) {
          sub.dirty = false;
          const result = await read(sub);
          if (!current(sub)) return;
          if (sub.revision != null && BigInt(result.revision) < BigInt(sub.revision)) {
            subscriptions.delete(sub.subscriptionId);
            send({type: "resyncRequired", ...address, reason: "CURSOR_AHEAD"});
            return;
          }
          // Older clients do not recognize queue operations. Rebase them
          // on a bounded page rather than rejecting their whole subscription.
          if (result.cursorExpired || (!sub.messageQueue && result.changes?.some(change =>
            change.ops.some(op => op.op === "queue.update")))) {
            subscriptions.delete(sub.subscriptionId);
            send({type: "resyncRequired", ...address, reason: "CURSOR_EXPIRED"});
            return;
          }
          if (result.page) sub.baseline = {};
          if (result.changes) compactSyncChanges(result.changes, sub.baseline ??= {});
          if (result.page) send({type: "page", ...address, ...result});
          else if (result.snapshot) send({type: "snapshot", ...address, ...result});
          else if (result.changes) {
            let baseRevision = result.baseRevision;
            let changes = [], size = 0;
            const flush = () => {
              const revision = changes.at(-1).revision;
              send({type: "delta", ...address, baseRevision, revision, changes});
              baseRevision = revision;
              changes = [];
              size = 0;
            };
            for (const change of result.changes) {
              if (sub.submittedCards?.size) for (const op of change.ops) {
                const hidden = op.op === "timeline.delete" ? op.itemId : op.item?.withdrawn ? op.messageId : null;
                if (hidden && sub.submittedCards.has(hidden)) {
                  await refreshRemovedSummary(sub,hidden);
                  if (!current(sub)) return;
                }
              }
              const bytes = Buffer.byteLength(JSON.stringify(change));
              if (changes.length && size + bytes > 16 * 1024) {
                flush();
                await new Promise(resolve => setImmediate(resolve));
                if (!current(sub)) return;
              }
              changes.push(change);
              size += bytes;
            }
            if (changes.length) flush();
          }
          sub.revision = result.revision;
          if (!sub.caughtUp) {
            send({ type: "caughtUp", ...address, revision: sub.revision });
            sub.caughtUp = true;
            // Restore uncommitted items after the authorized baseline. Never
            // invent a durable revision or include them in a checkpoint.
            if (sub.live) for (const {item, event} of gateway.sessionAPI.store.conversationPersistence?.live(sub.canonicalId) ?? []) {
              const operation = item ? {op:"timeline.upsert", itemId:item.id, item:publicClientMessage(item)} : liveOperation(event);
              const turnId = item?.turnId ?? event?.turnId;
              if (operation && turnId) send({type:"live", ...address, turnId, operation});
            }
            // Live activity has no durable cursor. Reapply it synchronously
            // after the authorized baseline, including on an unchanged resume.
            if (sub.live) for (const item of gateway.sessionAPI.liveToolItems?.(sub.canonicalId) ?? []) {
              send({ type: "live", ...address, turnId: item.turnId,
                operation: { op: "timeline.upsert", itemId: item.id, item: publicClientMessage(item) } });
            }
          }
        }
      } catch (error) {
        if (current(sub)) {
          logError("session-sync.read", error, { operationId: connectionId, sessionId: sub.sessionId });
          subscriptions.delete(sub.subscriptionId);
          const failure = publicError(error);
          if (["STORE_QUEUE_TIMEOUT", "STORE_READ_TIMEOUT", "STORE_QUEUE_FULL"].includes(failure.code)) failure.retryable = true;
          send({ type: "error", ...address, error: failure });
        }
      } finally { sub.running = false; }
    };
    const wake = (ids, summaries) => {
      for (const sub of subscriptions.values()) {
        if (!(sub.scope === "summaries" ? summaries : ids?.includes(sub.sessionId) || ids?.includes(sub.canonicalId))) continue;
        if (!sub.timer) sub.timer = setTimeout(() => { sub.timer = null; void pump(sub); }, 40);
      }
    };
    const live = (providerId, physicalId, envelopeFor, activeReference) => {
      for (const sub of subscriptions.values()) {
        if (!sub.live || !sub.caughtUp || !sub.canonicalId) continue;
        const route = activeReference(sub.canonicalId);
        if (!route || route.providerId !== providerId || route.providerSessionId !== physicalId) continue;
        const event = envelopeFor(route);
        if (!event?.turnId) continue;
        const operation = liveOperation(event);
        if (operation) send({type: "live", subscriptionId: sub.subscriptionId, sessionId: sub.sessionId,
          operation, turnId: event.turnId});
      }
    };
    const pushItem = (sessionId, operation) => {
      for (const sub of subscriptions.values()) {
        if (sub.live && sub.caughtUp && [sub.sessionId, sub.canonicalId].includes(sessionId)) {
          send({type:"live", subscriptionId:sub.subscriptionId, sessionId:sub.sessionId, operation});
        }
      }
    };
    const pushInteraction = (sessionId, state) => {
      for (const sub of subscriptions.values()) {
        if (!sub.caughtUp || sub.scope !== "session" || sub.canonicalId !== sessionId || !sub.interactionAccess) continue;
        try {
          const fresh = authenticate();
          if (!fresh.desktopOwner && !fresh.pairedDevice && !fresh.sshWorkspace) continue;
          trackSubmission(sub,state);
          send({type:"interaction.updated",sessionId:sub.sessionId,subscriptionId:sub.subscriptionId,state});
        } catch (error) { authExpired(error); }
      }
    };
    const publishInteraction = (target,state) => {
      for (const listener of this.interactionListeners) if (state.submittedMessageId || listener !== pushInteraction) listener(target,state);
    };
    this.interactionListeners.add(pushInteraction);
    this.itemListeners.add(pushItem);
    this.liveListeners.add(live);
    this.listeners.add(wake);
    const timer = setInterval(async () => {
      if (!ready) { logError("session-sync.close", "HELLO_REQUIRED", { operationId: connectionId }); ws.close(1008, "HELLO_REQUIRED"); return; }
      try {
        try { authenticate(); } catch (error) { authExpired(error); return; }
        send({ type: "heartbeat", subscriptions: [...subscriptions.values()].filter(s => s.caughtUp)
          .map(({subscriptionId, revision}) => ({subscriptionId, revision})) });
      } catch (error) { logError("session-sync.heartbeat", error, {operationId: connectionId, stage: "heartbeat"}); }
    }, heartbeatMs);
    timer.unref();
    ws.on("error", error => {
      logError("session-sync.socket", error, { operationId: connectionId });
      ws.terminate();
    });
    ws.on("close", () => {
      clearInterval(timer);
      this.interactionListeners.delete(pushInteraction);
      this.itemListeners.delete(pushItem);
      this.liveListeners.delete(live);
      this.listeners.delete(wake);
      for (const sub of subscriptions.values()) clearTimeout(sub.timer);
      subscriptions.clear();
      this.connections.delete(subscriptions);
    });
    ws.on("message", async (data, binary) => {
      let frame;
      try {
        authenticate();
        if (binary) fail("PROTOCOL_UNSUPPORTED");
        frame = JSON.parse(data.toString());
        if (initializing) await initializing;
        if (!ready) {
          if (frame.type !== "hello" || frame.version !== 1 || frame.interactionVersion !== 1) fail("PROTOCOL_UNSUPPORTED");
          if (gateway.sessionAPI.prepareMessageIntents && gateway.resourceWritesAllowed) {
            initializing = gateway.sessionAPI.prepareMessageIntents(identity.deviceId);
            try { await initializing; } finally { initializing = null; }
          }
          ready = true;
          return send({ type: "ready", connectionId, heartbeatMs, maxFrameBytes: frameLimit, version: 1, interactionVersion:1 });
        }
        if (frame.type === "command") {
          const result = await runCommand(gateway, identity, frame, authenticate, this.stopping);
          send({ type: "receipt", commandId: frame.commandId, sessionId: frame.sessionId, status: "accepted", ...result });
          if (frame.operation === "send" && frame.params.interaction) {
            // Publish only committed data. A notification failure must not reject a durable command.
            const {messageId,definitionKey} = frame.params.interaction;
            try {
              const api = gateway.sessionAPI;
              const target = await api.interactionTarget(identity,frame.sessionId,authenticate);
              const [state] = await api.messageStore.readMessageInteractions(target,[{messageId,definitionKey}]);
              if (state?.submittedMessageId) publishInteraction(target,state);
            } catch (error) { logError("session-sync.interaction-notify",error,{operationId:connectionId}); }
          }
          return;
        }
        const id = frame.subscriptionId;
        if (!isId(id)) fail("INVALID_SUBSCRIPTION");
        if (frame.type === "interaction.read" || frame.type === "interaction.save") {
          const sub = subscriptions.get(id), save = frame.type === "interaction.save";
          if (!sub?.caughtUp || sub.scope !== "session" || !sub.canonicalId || sub.sessionId !== frame.sessionId
            || !isId(frame.requestId) || !onlyKeys(frame,["type","subscriptionId","sessionId","requestId",save ? "card" : "cards"]))
            fail("INVALID_SUBSCRIPTION");
          if (save && !gateway.resourceWritesAllowed) fail("ACCESS_DENIED");
          const api = gateway.sessionAPI;
          const target = await api.interactionTarget(identity,frame.sessionId,authenticate);
          if (!current(sub) || target !== sub.canonicalId) fail("SESSION_NOT_AVAILABLE");
          authenticate();
          sub.interactionAccess = true;
          const states = save ? [await api.messageStore.saveMessageInteraction(target,frame.card)]
            : await api.messageStore.readMessageInteractions(target,frame.cards);
          if (save) publishInteraction(target,states[0]);
          if (!current(sub)) return;
          authenticate();
          for (const state of states) trackSubmission(sub,state);
          return send({type:"interaction.state",sessionId:frame.sessionId,subscriptionId:id,
            requestId:frame.requestId,states,canEdit:Boolean(gateway.resourceWritesAllowed)});
        }
        if (frame.type === "catchUp") {
          const sub = subscriptions.get(id);
          if (!sub) fail("INVALID_SUBSCRIPTION");
          await pump(sub);
          return;
        }
        if (frame.type === "unsubscribe") {
          clearTimeout(subscriptions.get(id)?.timer);
          subscriptions.delete(id);
          return;
        }
        if (frame.type !== "subscribe") fail("PROTOCOL_UNSUPPORTED");
        if (frame.scope === "session" ? !isId(frame.sessionId) : frame.scope !== "summaries" || !isId(frame.projectId)) fail("INVALID_SUBSCRIPTION");
        if (frame.afterRevision != null && !validRevision(frame.afterRevision)) fail("INVALID_REVISION");
        clearTimeout(subscriptions.get(id)?.timer);
        const sub = {subscriptionId: id, sessionId: frame.sessionId, projectId: frame.projectId, scope: frame.scope, messageQueue: frame.messageQueue === true, live: frame.live === true && frame.scope === "session", revision: frame.afterRevision ?? null};
        subscriptions.set(id, sub);
        if (sub.live && gateway.resourceWritesAllowed && gateway.sessionAPI.warmMessageSession) {
          void gateway.sessionAPI.warmMessageSession(sub.sessionId).catch(error =>
            logError("session-sync.prepare-message", error, { sessionId: sub.sessionId, stage: "subscribe" }));
        }
        await pump(sub);
      } catch (error) {
        logError("session-sync.frame", error, { operationId: connectionId,
          ...(frame?.type === "command" && isId(frame.commandId) && {
            requestId: /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(frame.commandId)
              ? frame.commandId : sessionSyncRequestId(frame.commandId),
            stage: frame.operation === "send" ? "send" : "command"
          }) });
        send(frame?.type === "command" && isId(frame.commandId)
          ? {type: "receipt", commandId: frame.commandId, sessionId: frame.sessionId, status: "rejected", error: publicError(error),
              ...(frame.operation === "interrupt" && error.messageQueue && {messageQueue: error.messageQueue})}
          : {type: "error", ...(isId(frame?.requestId) && {requestId:frame.requestId}), ...(isId(frame?.subscriptionId) && {subscriptionId: frame.subscriptionId}), error: publicError(error)});
        if (!ready) ws.close(1002, "PROTOCOL_UNSUPPORTED");
      }
    });
  }
}
