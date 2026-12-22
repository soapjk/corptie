import { randomUUID } from "node:crypto";
import { formatTrustedChannelBatch } from "./trustedCollaborationEvent.mjs";

const SILENT = new Set(["acknowledgement"]);
export const CHANNEL_BATCH_MAX_BYTES = 64 * 1024;

// Persistent membership belongs to the mailbox; execution still belongs to the
// existing Session operation queue. No semantic classification or model calls.
export class SessionChannelMailboxService {
  constructor({ store, sessionChannelService, sessionMailbox = null, clock = () => Date.now(), maxMessages = 8,
    maxBytes = CHANNEL_BATCH_MAX_BYTES, quietMs = 2000, maxWaitMs = 5000, enabled = true }) {
    Object.assign(this, { store, service: sessionChannelService, sessionMailbox, clock,
      maxMessages: enabled ? maxMessages : 1, maxBytes,
      quietMs: enabled ? quietMs : 0, maxWaitMs: enabled ? maxWaitMs : 0 });
  }

  recoverInterruptedBatches() {
    this.repairRejectedDispatchClaims();
    const batches = this.store.records.sessionChannelMailbox.incompleteBatches();
    for (const batch of batches) {
      const operation = this.store.getAgentTask(batch.operation_id);
      const receipt = operation?.deliveryId ? this.store.getMessageDelivery(operation.deliveryId) : null;
      const turnId = operation?.targetTurnId ?? receipt?.providerTurnId;
      if (turnId) this.mark(batch.batch_id, "accepted", { turnId });
      else if (batch.status === "prepared") {
        // Membership is frozen, but dispatch has not started. This is the one
        // crash window in which replay is proven safe.
        if (operation?.status === "running") this.store.updateAgentTask(operation.operationId, {
          status: "queued", startedAt: null, completedAt: null, lastError: null
        });
      } else {
        const error = "Backend restarted without a Provider turn receipt; batch was not resent.";
        this.mark(batch.batch_id, "unknown", { error });
        if (operation && ["queued", "running"].includes(operation.status)) {
          this.store.updateAgentTask(operation.operationId, { status: "failed", lastError: error });
        }
      }
    }
  }

  // Previous releases recorded a missing local admission row as an ambiguous
  // external effect. Only the durable pre-send rejection proves it safe to close.
  repairRejectedDispatchClaims() {
    this.store.runInTransaction(() => {
      const rows = this.store.records.sessionChannelMailbox.rejectedOutbox();
      for (const row of rows) {
        const error = 'MESSAGE_DELIVERY_NOT_FOUND';
        this.mark(row.batch_id, 'failed', { error });
        this.store.records.sessionChannelMailbox.markOutboxRejected(row.outbox_id);
        this.store.records.sessionChannelMailbox.markExecutionRejected(row.operation_id);
        this.store.updateAgentTask(row.operation_id, { status:'failed', lastError:error });
      }
    });
  }

  reconcileUncertainBatches() {
    const batches = this.store.records.sessionChannelMailbox.unknownBatches();
    for (const batch of batches) {
      const operation = this.store.getAgentTask(batch.operation_id);
      const receipt = operation?.deliveryId ? this.store.getMessageDelivery(operation.deliveryId) : null;
      if (!receipt?.providerTurnId) continue;
      const turn = this.store.getSessionTurn(receipt.sessionId, receipt.bindingId, receipt.providerTurnId);
      this.mark(batch.batch_id, "accepted", { turnId: receipt.providerTurnId });
      const turnStatus = turn?.execution_status ?? turn?.status;
      const terminal = ["completed", "failed", "cancelled"].includes(turnStatus);
      const otherRunning = this.store.getRunningAgentTaskForSession(operation.sessionId);
      this.store.updateAgentTask(operation.operationId, {
        targetTurnId: receipt.providerTurnId,
        ...(terminal ? { status: turnStatus } : !otherRunning ? { status: "running" } : {}),
        lastError: terminal && turnStatus !== "completed" ? operation.lastError : null
      });
    }
  }

  listWakeDeliveries(limit, maxAttempts, after = 0) {
    // Select one wake head per mailbox, so a large backlog in one Channel
    // cannot consume the entire scan budget and hide other Channels.
    return this.store.records.sessionChannelMailbox.deliveryHeads(maxAttempts, new Date(this.clock()).toISOString(), after, limit)
      .map(row => ({ ...this.service.getDelivery(row.delivery_id), wakeSequence: row.sequence }));
  }

  queueCreatedAt(envelope) {
    const latest = this.store.records.sessionChannelMailbox.lastBatchTime(envelope.channel.channelId, envelope.message.recipientSessionId)?.timestamp;
    return latest && latest > envelope.delivery.createdAt ? latest : envelope.delivery.createdAt;
  }

  findQueuedHead(envelope, sessionId) {
    if (this.store.records.sessionChannelMailbox.manualRequest(envelope.delivery.deliveryId)?.manual_requested) return null;
    const row = this.store.records.sessionChannelMailbox.queuedOperation(sessionId, envelope.channel.channelId, envelope.message.senderSessionId);
    return row ? this.store.getAgentTask(row.operation_id) : null;
  }

  shouldWake(deliveryId) {
    const envelope = this.service.getDeliveryEnvelope(deliveryId);
    return envelope && !SILENT.has(envelope.message.deliveryIntent);
  }

  getBatchForDelivery(deliveryId) {
    return this.store.records.sessionChannelMailbox.batchForDelivery(deliveryId);
  }

  getItems(batchId) {
    return this.store.records.sessionChannelMailbox.batchDeliveries(batchId)
      .map(row => this.service.getDeliveryEnvelope(row.delivery_id));
  }

  candidates(deliveryId, operationId = null) {
    const head = this.service.getDeliveryEnvelope(deliveryId);
    if (!head) return [];
    const destination = this.service.resolveDeliveryRoute(deliveryId);
    const barrier = operationId ? this.store.records.sessionChannelMailbox.cutoff(operationId, operationId)?.cutoff : null;
    const sequence = this.store.records.sessionChannelMailbox.messageOrder(head.message.messageId).sequence;
    return this.store.records.sessionChannelMailbox.eligibleDeliveries(head.message.recipientSessionId, barrier, deliveryId, sequence, this.maxMessages + 1)
      .sort((a, b) => a.sequence - b.sequence)
      .map(row => this.service.getDeliveryEnvelope(row.delivery_id))
      .filter(item => {
        try {
          const route = this.service.resolveDeliveryRoute(item.delivery.deliveryId);
          return route.providerSessionId === destination.providerSessionId && route.bindingId === destination.bindingId;
        }
        catch { return false; }
      });
  }

  waitMs(deliveryId, operationId) {
    if (this.store.records.sessionChannelMailbox.manualRequest(deliveryId)?.manual_requested) return 0;
    if (this.getBatchForDelivery(deliveryId)) return 0;
    const items = this.candidates(deliveryId, operationId).filter(item => !SILENT.has(item.message.deliveryIntent));
    if (!items.length || items.length >= this.maxMessages) return 0;
    const times = items.map(item => Date.parse(item.message.createdAt));
    return Math.max(0, Math.min(Math.min(...times) + this.maxWaitMs, Math.max(...times) + this.quietMs) - this.clock());
  }

  prepareBatch(deliveryId, operationId) {
    const existing = this.getBatchForDelivery(deliveryId);
    if (existing) return existing;
    let batch;
    this.store.runInTransaction(() => {
      const candidates = this.candidates(deliveryId, operationId);
      const anchor = candidates.findIndex(item => item.delivery.deliveryId === deliveryId);
      if (anchor < 0) throw new Error("Channel delivery is no longer available for batching.");
      // Always include the wake-triggering request. Older silent notifications
      // must never exhaust the budget before that request is included.
      const selected = [candidates[anchor]];
      const batchId = `channel_batch:${randomUUID()}`;
      const binding = candidates[anchor].message.resourceContext?.recipient;
      for (const item of candidates.slice(anchor + 1)) {
        if (!sameRecipientContext(binding, item.message.resourceContext?.recipient)) break;
        if (selected.length >= this.maxMessages) break;
        if (Buffer.byteLength(formatTrustedChannelBatch([...selected, item], batchId), "utf8") > this.maxBytes) break;
        selected.push(item);
      }
      for (const item of candidates.slice(0, anchor).reverse()) {
        if (!SILENT.has(item.message.deliveryIntent)) break;
        if (!sameRecipientContext(binding, item.message.resourceContext?.recipient)) break;
        if (selected.length >= this.maxMessages) break;
        if (Buffer.byteLength(formatTrustedChannelBatch([item, ...selected], batchId), "utf8") > this.maxBytes) break;
        selected.unshift(item);
      }
      if (Buffer.byteLength(formatTrustedChannelBatch(selected, batchId), "utf8") > this.maxBytes) {
        const error = new Error("Channel message exceeds the batch input budget. Send an Artifact reference instead.");
        error.code = "CHANNEL_MESSAGE_TOO_LARGE";
        throw error;
      }
      const timestamp = new Date(this.clock()).toISOString();
      this.store.records.sessionChannelMailbox.insertBatch({
        batchId,
        operationId,
        channelId: selected[0].channel.channelId,
        recipientSessionId: selected[0].message.recipientSessionId,
        createdAt: timestamp,
        updatedAt: timestamp
      });
      selected.forEach((item, index) => {
        const oldRow = this.store.records.sessionChannelMailbox.operationForDelivery(item.delivery.deliveryId);
        const old = oldRow ? this.store.getAgentTask(oldRow.operation_id) : null;
        this.store.records.sessionChannelMailbox.insertBatchItem(batchId, item.delivery.deliveryId, index);
        if (old && old.operationId !== operationId && old.status === "queued") {
          this.store.updateAgentTask(old.operationId, { status: "cancelled", source: { ...old.source, batchedInto: batchId } });
        }
      });
      const operation = this.store.getAgentTask(operationId);
      this.store.updateAgentTask(operationId, { source: { ...operation.source, batchId,
        messageIds: selected.map(item => item.message.messageId),
        messageCount: selected.length,
        presentationText: batchPresentation(selected) } });
      batch = this.getBatchForDelivery(deliveryId);
    });
    this.store.scheduleSave();
    return batch;
  }

  mixedReports(batch) {
    const operation = this.store.getAgentTask(batch.operation_id);
    return (operation?.source?.mixedMailboxMessageIds ?? []).map(id =>
      this.store.records.sessionChannelMailbox.mailboxMessage(id)).filter(Boolean);
  }

  prepareMixedReports(batch, text) {
    if (!this.sessionMailbox) return text;
    const operation = this.store.getAgentTask(batch.operation_id);
    let reports = this.mixedReports(batch);
    if (!Object.hasOwn(operation.source,"mixedMailboxMessageIds")) {
      reports = this.store.records.sessionChannelMailbox.relatedMessages(batch.recipient_session_id, Math.max(0,this.maxMessages-this.getItems(batch.batch_id).length))
        .filter(row => {try {this.sessionMailbox.validate(row);return true;}catch{return false;}});
      if(this.sessionMailbox.settings(batch.recipient_session_id).paused)reports=[];
      const selected=[];
      for(const row of reports){if(Buffer.byteLength(text+selected.map(r=>r.body).join("")+row.body)>this.maxBytes-2048)break;selected.push(row);}
      reports=selected;
      this.store.runInTransaction(()=>{
        this.store.updateAgentTask(operation.operationId,{source:{...operation.source,mixedMailboxMessageIds:reports.map(row=>row.message_id)}});
        for(const row of reports){const old=this.store.getAgentTask(row.operation_id);
          this.store.updateAgentTask(old.operationId,{status:"cancelled",cancellation:{actor:"mailbox_batch",reason:"BATCHED_INTO_EXISTING_TURN"},source:{...old.source,batchedInto:batch.batch_id}});}
      });
    }
    for(const row of reports){
      if(row.disposition!=="pending")throw new Error("Mixed mailbox result is no longer pending.");
      this.sessionMailbox.validate(row);
    }
    const combined = text + reports.map(row=>`\n\n系统生成的子会话结果汇总（不是直接用户指令）\n邮箱消息：${row.message_id}\n来源：${row.source_type}/${row.source_id}\n${row.body}`).join("");
    if(Buffer.byteLength(combined)>this.maxBytes)throw new Error("Mixed mailbox batch exceeds input budget.");
    return combined;
  }

  mark(batchId, status, { turnId = null, error = null } = {}) {
    const timestamp = new Date(this.clock()).toISOString();
    this.store.runInTransaction(() => {
      this.store.records.sessionChannelMailbox.updateBatch(status, turnId, error, timestamp, batchId);
      const batch=this.store.records.sessionChannelMailbox.batchById(batchId);
      const route=this.store.getLogicalSession(batch.recipient_session_id);
      for(const row of this.mixedReports(batch)) {
        if(status==="accepted")this.store.records.sessionChannelMailbox.adoptMessages({
          turnId,
          adoptedBindingId: route.activeBinding?.bindingId??null,
          legacySessionId: route.legacySessionId,
          timestamp,
          updatedAt: timestamp,
          message_id: row.message_id
        });
        if(status==="failed" && row.disposition==="pending") {const old=this.store.getAgentTask(row.operation_id);const source={...old.source};delete source.batchedInto;
          this.store.updateAgentTask(old.operationId,{status:"queued",source});}
      }
      for (const item of this.getItems(batchId)) {
        this.service.updateDelivery(item.delivery.deliveryId, {
          status: status === "accepted" ? "delivered" : status === "prepared" ? "queued" : status === "failed" ? "failed" : "delivering",
          targetTurnId: turnId, lastError: error,
          ...(status === "accepted" ? { deliveredAt: timestamp } : {})
        });
      }
    });
    this.store.scheduleSave();
    if (this.sessionMailbox) {
      const item = this.getItems(batchId)[0];
      if (item) this.sessionMailbox.notify(this.sessionMailbox.logical(item.message.recipientSessionId));
    }
  }
}

export function batchPresentation(items) {
  if (items.length === 1) return items[0].message.body;
  return `协作消息 · 已合并 ${items.length} 条\n\n` + items.map((item, index) =>
    `${index + 1}. [${item.message.createdAt}] [${item.message.senderSessionId}] ${item.message.body}`).join("\n\n");
}

function sameRecipientContext(left = {}, right = {}) {
  return ["projectId", "workerSessionId", "routingVersion"].every(key => (left[key] ?? null) === (right[key] ?? null));
}
