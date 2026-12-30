import { createCollaborationTimelinePresentation } from "./collaborationTimelinePresentation.mjs";
import { childManagementRelation } from "../application/childManagementRoute.mjs";
import { coordinationDelegation } from "../domain/coordinationDelegation.mjs";
import { requireAccess } from "../domain/sessionAuthorization.mjs";
import { generatedEntityTitle } from "../domain/entityTitlePolicy.mjs";
import { randomUUID } from "node:crypto";

const CHANNEL_STATUSES = new Set(["pending_authorization", "active", "revoked", "legacy_unresolved"]);
const MESSAGE_KINDS = new Set(["message", "question", "update"]);

export class SessionChannelService {
  constructor({ store, collaborationCore, emitEvent, clock = () => new Date().toISOString(), idFactory = randomUUID } = {}) {
    if (!store || !collaborationCore) {
      throw new TypeError("SessionChannelService requires store and collaborationCore.");
    }
    this.store = store;
    this.collaborationCore = collaborationCore;
    this.emitEvent = emitEvent;
    this.clock = clock;
    this.idFactory = idFactory;
  }

  // The authenticated executor owns the actual turn. Only a live request
  // delegation may use the main Session as its durable communication endpoint.
  #sender(sessionId, bindingId) {
    const executor = this.#requireLogicalSession(sessionId, "senderSessionId");
    const session = this.#activeSession(executor);
    if (bindingId && executor.activeBinding.bindingId !== bindingId) {
      throw channelError("STALE_SESSION_ROUTE", "The sending Session binding changed.", 409);
    }
    if (session.superAgentRole !== "request") return { owner: executor, ownerSession: session, executor, session };
    const delegation = coordinationDelegation(this.store, executor.logicalSessionId);
    if (delegation?.kind !== "request-shadow") {
      throw channelError("COORDINATION_DELEGATION_UNAVAILABLE", "Request delegation is no longer active.", 409);
    }
    const owner = this.#requireLogicalSession(delegation.mainSessionId, "mainSessionId");
    return {
      owner, ownerSession: this.#activeSession(owner),
      executor, session, requestId: delegation.requestId
    };
  }

  requestChannel(input = {}) {
    let result;
    this.store.runInTransaction(() => { result = this.#requestChannel(input, false); });
    return result;
  }

  previewChannelRequest(input) {
    // Only creating a missing TaskSession still needs a decision.
    return input.recipientSessionId ? null : this.#requestChannel(input, true);
  }

  #requestChannel(input, preview) {
    const actor = this.#sender(input.requestingSessionId, input.providerBindingId);
    const source = actor.owner.logicalSessionId;
    const target = input.recipientSessionId
      ? this.#requireLogicalSession(input.recipientSessionId, "recipientSessionId")
      : null;
    const recipient = target?.logicalSessionId ?? null;
    if (recipient && (recipient === source || recipient === actor.executor.logicalSessionId)) {
      throw channelError("CHANNEL_SELF_TARGET_FORBIDDEN", "A Session cannot open a Channel to itself.");
    }
    const workerSessionId = optionalText(input.workerSessionId);
    if (recipient && workerSessionId && (recipient !== workerSessionId || this.#activeSession(target).workerSessionId !== workerSessionId)) {
      throw channelError("CHANNEL_TARGET_RESOURCE_MISMATCH", "The exact Channel recipient differs from worker_session_id.", 409);
    }
    const body = requiredText(input.body, "body");
    const idempotencyKey = channelMessageKey(actor, input.idempotencyKey);
    const existing = this.store.records.sessionChannel.requestReceipt(source, idempotencyKey);
    if (existing) {
      const previous = this.#presentRequest(existing);
      if (!sameChannelRequest(previous, input, recipient)) {
        throw channelError("CHANNEL_IDEMPOTENCY_CONFLICT", "This Channel request key was already used with different parameters.", 409);
      }
      if (preview) return null;
      // Never upgrade an old rejected, failed or unresolved request on retry.
      if (previous.status !== "confirmed" || !recipient) return previous;
      const authorization = this.store.records.sessionChannel.authorizationPolicy(previous.requestId);
      if (!authorization) return previous;
      const channel = this.getChannel(previous.channelId);
      if (channel?.status !== "active") throw channelError("CHANNEL_NOT_ACTIVE", "The Channel is no longer active.", 409);
      const row = this.store.records.sessionChannel.messageById(previous.firstMessageId);
      if (!row) throw channelError("CHANNEL_RECEIPT_MISSING", "The original Channel message is unavailable.", 409);
      return { status: "sent", requestId: previous.requestId, routeAuthorization: authorization.policy,
        channel, message: this.#presentMessage(row), delivery: this.getDeliveryByMessage(row.message_id), idempotentReplay: true };
    }

    if (recipient) {
      const active = this.findActiveChannel(source, recipient);
      if (active) {
        const sent = this.#send(active, actor, input, idempotencyKey);
        return { status: "sent", routeAuthorization: "active_channel", ...sent };
      }
    }
    if (optionalText(input.inReplyToMessageId)) {
      throw channelError("CHANNEL_REPLY_REQUIRES_ACTIVE_CHANNEL", "A reply requires an active Channel.", 409);
    }
    const requestId = optionalText(input.requestId) ?? `channel_request:${this.idFactory()}`;
    const createdAt = this.clock();
    const request = {
      body, messageKind: normalizeMessageKind(input.messageKind),
      deliveryIntent: normalizeDeliveryIntent(input.deliveryIntent),
      targetProjectId: optionalText(input.targetProjectId),
      sessionAgentId: optionalText(input.sessionAgentId),
      workerSessionId,
      title: channelTitle(input, recipient),
      summary: optionalText(input.summary) ?? body,
      sourceContext: this.#resourceContext(actor.owner, actor.ownerSession)
    };
    if (preview) {
      if (this.getRequest(requestId)) return null;
      const sessionId = actor.owner.legacySessionId;
      const item = createCollaborationTimelinePresentation({ store: this.store, sessionChannelService: this })
        .sessionChannelAuthorizationTimelineItem({ requestId, request, requestingSessionId: source, createdAt, status: "pending" }, sessionId);
      return { sessionId, item, requestingSessionId: source, createdAt };
    }
    const record = { requestId, requestingSessionId: source, requestedRecipientSessionId: recipient, idempotencyKey, createdAt };
    this.store.records.sessionChannel.insertRequest({ ...record, requestJson: JSON.stringify(request) });
    if (!recipient) {
      this.store.scheduleSave();
      return this.getRequest(requestId);
    }

    const evidence = { type: "direct_session", sourceSessionId: source, recipientSessionId: recipient };
    const sent = this.#activate({ ...record, request }, target, actor, evidence);
    return { status: "sent", routeAuthorization: evidence.type, requestId, ...sent };
  }

  getRequest(requestId, ownerSessionId = null) {
    const row = this.store.records.sessionChannel.requestById(requiredText(requestId, "requestId"));
    if (row && ownerSessionId && row.requesting_session_id !== this.#requireLogicalSession(ownerSessionId, "sessionId").logicalSessionId) return null;
    return row ? this.#presentRequest(row) : null;
  }

  listPendingRequestRoutes() {
    return this.store.records.sessionChannel.pendingRequestRoutes();
  }

  pendingRequestForSession(sessionId) {
    const logical = this.#requireLogicalSession(sessionId, "sessionId");
    const row = this.store.records.sessionChannel.pendingRequests(logical.logicalSessionId);
    return row ? this.#presentRequest(row) : null;
  }

  confirmRequest(requestId, target = {}, evidence = {}) {
    this.store.runInTransaction(() => {
      const request = this.getRequest(requestId);
      if (!request) throw channelError("CHANNEL_REQUEST_NOT_FOUND", `Channel request ${requestId} was not found.`, 404);
      if (request.status !== "pending") return;
      if (request.requestedRecipientSessionId) {
        throw channelError("CHANNEL_CONFIRMATION_RETIRED", "First-message confirmation has been retired.", 409);
      }
      const actor = this.#sender(request.requestingSessionId);
      const recipient = this.#requireLogicalSession(target.recipientSessionId, "recipientSessionId");
      const reserved = request.request.workerSessionId ?? request.request.reservedWorkerSessionId;
      const session = recipient.legacySessionId && this.store.getSession(recipient.legacySessionId);
      if (!reserved || recipient.logicalSessionId !== reserved || session?.workerSessionId !== reserved
        || session.sessionKind !== "worker" || session.projectId !== request.request.targetProjectId
        || session.agentId !== request.request.sessionAgentId || recipient.activeBinding?.state !== "active") {
        throw channelError("CHANNEL_TARGET_RESOURCE_MISMATCH", "The confirmed Session differs from the reserved recipient.", 409);
      }
      this.#activate(request, recipient, actor, evidence);
    });
    return this.getRequest(requestId);
  }

  #activate(record, target, actor, evidence) {
    const { request, requestId, requestingSessionId: source, idempotencyKey } = record;
    const recipient = target.logicalSessionId;
    const [sessionAId, sessionBId] = canonicalPair(source, recipient);
    const timestamp = this.clock();
    const records = this.store.records.sessionChannel;
    // A new target may have acquired a Channel while creation was pending.
    let channel = record.requestedRecipientSessionId ? null : this.findActiveChannel(source, recipient);
    if (!channel) {
      if (records.revokedPair(sessionAId, sessionBId)) {
        throw channelError("CHANNEL_REVOKED", "The Channel between these Sessions was revoked.", 409);
      }
      const channelId = `channel:${this.idFactory()}`;
      records.insertChannel({ channelId, sessionAId, sessionBId, requestedBySessionId: source,
        authorizedAt: timestamp, createdAt: timestamp, updatedAt: timestamp });
      channel = this.getChannel(channelId);
    }
    records.insertAuthorization({ authorizationId: `channel_authorization:${this.idFactory()}`,
      requestId, channelId: channel.channelId, requestingSessionId: source,
      evidenceJson: JSON.stringify(evidence), decidedAt: timestamp });
    const sent = this.#insertMessage(channel, actor, { ...request, idempotencyKey }, timestamp, {
      target, showSentCard: Boolean(record.requestedRecipientSessionId)
    });
    records.acceptRequest(channel.channelId, recipient, sent.message.messageId, timestamp, requestId);
    this.store.scheduleSave();
    return sent;
  }

  rejectRequest(requestId, evidence = {}) {
    this.store.runInTransaction(() => {
      const request = this.getRequest(requestId);
      if (!request) throw channelError("CHANNEL_REQUEST_NOT_FOUND", `Channel request ${requestId} was not found.`, 404);
      if (request.status !== "pending") return;
      const timestamp = this.clock();
      this.store.records.sessionChannel.rejectRequest(JSON.stringify(evidence ?? {}), timestamp, requestId);
      this.store.records.sessionChannel.recordRejectedAuthorization(`channel_authorization:${this.idFactory()}`, request.requestId, request.requestingSessionId, JSON.stringify(evidence ?? {}), timestamp);
    });
    this.store.scheduleSave();
    return this.getRequest(requestId);
  }

  failRequest(requestId, error) {
    const request = this.getRequest(requestId);
    if (!request || request.status !== "pending") return request;
    this.store.records.sessionChannel.failRequest(JSON.stringify({ code: error?.code ?? "CHANNEL_TARGET_PREPARATION_FAILED", message: error?.message ?? String(error) }), this.clock(), requestId);
    this.store.scheduleSave();
    return this.getRequest(requestId);
  }

  findActiveChannel(firstSessionId, secondSessionId) {
    const [sessionAId, sessionBId] = canonicalPair(firstSessionId, secondSessionId);
    const row = this.store.records.sessionChannel.activeChannel(sessionAId, sessionBId);
    return row ? this.#presentChannel(row) : null;
  }

  hasChannelHistory(firstSessionId, secondSessionId) {
    const [sessionAId, sessionBId] = canonicalPair(firstSessionId, secondSessionId);
    return Boolean(this.store.records.sessionChannel.channelForPair(sessionAId, sessionBId));
  }

  getChannel(channelId) {
    const row = this.store.records.sessionChannel.channelById(requiredText(channelId, "channelId"));
    return row ? this.#presentChannel(row) : null;
  }

  listChannels(sessionId, options = {}) {
    this.#requireLogicalSession(sessionId, "sessionId");
    if (options.memberOnly === true) {
      const size = boundedLimit(options.limit, 100);
      const rows = this.store.records.sessionChannel.memberPage(sessionId, options.after, size + 1);
      return { channels: rows.slice(0, size).map(row => this.#presentChannel(row)),
        next: rows.length > size ? rows[size - 1].channel_id : null };
    }
    const statuses = Array.isArray(options.statuses) && options.statuses.length
      ? options.statuses.map((status) => {
        if (!CHANNEL_STATUSES.has(status)) throw channelError("INVALID_CHANNEL_STATUS", `Unsupported Channel status: ${status}.`);
        return status;
      })
      : ["active"];
    return this.store.records.sessionChannel.channelsWithStatuses(statuses, boundedLimit(options.limit)).map((row) => this.#presentChannel(row));
  }

  sendMessage(input = {}) {
    let result;
    this.store.runInTransaction(() => {
      const actor = this.#sender(input.senderSessionId, input.providerBindingId);
      const channel = this.getChannel(input.channelId);
      if (!channel) throw channelError("CHANNEL_NOT_FOUND", `Channel ${input.channelId} was not found.`, 404);
      result = this.#send(channel, actor, input, channelMessageKey(actor, input.idempotencyKey));
    });
    return result;
  }

  #send(channel, actor, input, idempotencyKey) {
    if (channel.status !== "active") throw channelError("CHANNEL_NOT_ACTIVE", `Channel ${channel.channelId} is ${channel.status}.`, 409);
    const sender = actor.owner.logicalSessionId;
    requireAccess({ session: { id: sender } }, "write_channel", channel);
    const existing = this.store.records.sessionChannel.messageReceipt(sender, idempotencyKey);
    if (existing) {
      if (existing.channel_id !== channel.channelId || existing.body !== requiredText(input.body, "body")
        || existing.message_kind !== normalizeMessageKind(input.messageKind)
        || existing.delivery_intent !== normalizeDeliveryIntent(input.deliveryIntent)
        || (existing.in_reply_to_message_id ?? null) !== optionalText(input.inReplyToMessageId)) {
        throw channelError("CHANNEL_IDEMPOTENCY_CONFLICT", "This Channel message key was already used with different parameters.", 409);
      }
      return { channel, message: this.#presentMessage(existing), delivery: this.getDeliveryByMessage(existing.message_id), idempotentReplay: true };
    }
    const sent = this.#insertMessage(channel, actor, { ...input, idempotencyKey }, this.clock());
    this.store.scheduleSave();
    return sent;
  }

  listMessages(channelId, actorSessionId, options = {}) {
    return this.listMessagePage(channelId, actorSessionId, options).messages;
  }

  listMessagePage(channelId, actorSessionId, options = {}) {
    const channel = this.#requireChannelAccess(channelId, actorSessionId,"read_channel");
    if (options.beforeCursor && options.afterCursor) throw channelError("INVALID_CHANNEL_CURSOR", "Use one cursor direction.");
    const cursor = options.beforeCursor ?? options.afterCursor;
    if (cursor != null && !/^[1-9][0-9]*$/.test(String(cursor))) throw channelError("INVALID_CHANNEL_CURSOR", "Invalid message cursor.");
    const ascending = Boolean(options.afterCursor);
    const limit = boundedLimit(options.limit, 100);
    const rows = this.store.records.sessionChannel.messagePage(channel.channelId, cursor, ascending, limit + 1);
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    if (!ascending) page.reverse();
    const deliveries = page.length ? this.store.records.sessionChannel.deliveriesForMessages(page.map(row => row.message_id)) : [];
    const receipts = new Map(deliveries.map(row => [row.message_id, presentDelivery(row)]));
    const pendingCount = Number(this.store.records.sessionChannel.messageCount(channel.channelId)?.count ?? 0);
    return {
      pendingCount,
      messages: page.map(row => ({ ...this.#presentMessage(row), cursor: String(row.sequence),
        delivery: receipts.get(row.message_id) ?? null })),
      hasMore,
      beforeCursor: page.length ? String(page[0].sequence) : null,
      afterCursor: page.length ? String(page.at(-1).sequence) : null
    };
  }

  revokeChannel(channelId, actorSessionId, reason, evidence = {}, bindingId = null) {
    actorSessionId = this.#sender(actorSessionId, bindingId).owner.logicalSessionId;
    const channel = this.#requireChannelAccess(channelId, actorSessionId,"write_channel");
    if (channel.status === "revoked") return channel;
    if (channel.status !== "active") throw channelError("CHANNEL_NOT_ACTIVE", `Channel ${channel.channelId} is ${channel.status}.`, 409);
    const timestamp = this.clock();
    this.store.runInTransaction(() => {
      this.store.records.sessionChannel.revoke(timestamp, requiredText(reason, "reason"), timestamp, channel.channelId);
      this.store.records.sessionChannel.recordRevokedAuthorization({
        authorizationId: `channel_authorization:${this.idFactory()}`,
        requestId: this.store.records.sessionChannel.latestRequest(channel.channelId)?.request_id,
        channelId: channel.channelId,
        requestingSessionId: this.#requireLogicalSession(actorSessionId, "actorSessionId").logicalSessionId,
        evidenceJson: JSON.stringify(evidence ?? {}),
        decidedAt: timestamp
      });
    });
    this.store.scheduleSave();
    return this.getChannel(channel.channelId);
  }

  listPendingDeliveries(limit = 100) {
    return this.store.records.sessionChannel.pendingDeliveries(this.clock(), boundedLimit(limit)).map(presentDelivery);
  }

  listQueuedDeliveries(limit = 100) {
    return this.store.records.sessionChannel.queuedDeliveries(boundedLimit(limit)).map(presentDelivery);
  }

  getDelivery(deliveryId) {
    const row = this.store.records.sessionChannel.deliveryState(deliveryId);
    return row ? presentDelivery(row) : null;
  }

  getDeliveryByMessage(messageId) {
    const row = this.store.records.sessionChannel.deliveryForMessage(messageId);
    return row ? this.getDelivery(row.delivery_id) : null;
  }

  updateDelivery(deliveryId, patch = {}) {
    const current = this.getDelivery(deliveryId);
    if (!current) return null;
    const status = patch.status ?? current.status;
    if (!["pending", "queued", "delivering", "delivered", "failed"].includes(status)) {
      throw channelError("INVALID_DELIVERY_STATUS", `Unsupported delivery status: ${status}.`);
    }
    this.store.records.sessionChannel.updateDelivery({
      status,
      attemptCount: current.attemptCount + (patch.incrementAttempt ? 1 : 0),
      nextAttemptAt: patch.nextAttemptAt !== undefined ? patch.nextAttemptAt : current.nextAttemptAt,
      deliveredAt: patch.deliveredAt !== undefined ? patch.deliveredAt : current.deliveredAt,
      targetTurnId: patch.targetTurnId !== undefined ? patch.targetTurnId : current.targetTurnId,
      lastError: patch.lastError !== undefined ? patch.lastError : current.lastError,
      updatedAt: this.clock(),
      deliveryId
    });
    this.store.scheduleSave();
    return this.getDelivery(deliveryId);
  }

  claimDelivery(deliveryId) {
    const changed = this.store.records.sessionChannel.claimDelivery(this.clock(), deliveryId);
    if (changed === 0) return null;
    this.store.scheduleSave();
    return this.getDelivery(deliveryId);
  }

  getDeliveryEnvelope(deliveryId) {
    const row = this.store.records.sessionChannel.deliveryRoute(deliveryId);
    if (!row) return null;
    const senderAgent = this.collaborationCore.getAgentForSession(row.sender_session_id);
    const recipientAgent = this.collaborationCore.getAgentForSession(row.message_recipient_session_id);
    return {
      delivery: presentDelivery(row),
      executionResults: this.store.records.sessionChannel.finalMessages(row.message_recipient_session_id, row.sender_provider_session_id, row.sender_turn_id, row.message_id),
      channel: this.#presentChannel(row),
      message: {
        messageId: row.message_id,
      execution: { operationId: row.sender_operation_id ?? null, turnId: row.sender_turn_id ?? null,
        sessionId: row.sender_provider_session_id ?? null, bindingId: row.sender_binding_id ?? null },
        channelId: row.channel_id,
        senderSessionId: row.sender_session_id,
        recipientSessionId: row.message_recipient_session_id,
        senderAgentId: senderAgent?.agentId ?? null,
        senderAgentName: senderAgent?.name ?? null,
        recipientAgentId: recipientAgent?.agentId ?? null,
        recipientAgentName: recipientAgent?.name ?? null,
        messageKind: row.message_kind,
        deliveryIntent: row.delivery_intent ?? "action_required",
        body: row.body,
        inReplyToMessageId: row.in_reply_to_message_id ?? null,
        resourceContext: parseJson(row.resource_context_json, {}),
        createdAt: row.message_created_at
      }
    };
  }

  resolveDeliveryRoute(deliveryId) {
    const envelope = this.getDeliveryEnvelope(deliveryId);
    if (!envelope) throw channelError("CHANNEL_DELIVERY_ENVELOPE_MISSING", "Channel delivery envelope is unavailable.", 404);
    if (envelope.channel.status !== "active") {
      throw channelError("CHANNEL_NOT_ACTIVE", `Channel ${envelope.channel.channelId} is ${envelope.channel.status}.`, 409);
    }
    if (!this.resolveDelegatedRecipient && childManagementRelation(this.store, envelope.message.senderSessionId, envelope.message.recipientSessionId)) {
      throw channelError("SHADOW_OWNER_UNAVAILABLE", "Parent and child messages require the summary Session.", 409);
    }
    const delegatedRecipient = this.resolveDelegatedRecipient?.(envelope);
    const logical = this.#requireActiveLogicalSession(delegatedRecipient ?? envelope.message.recipientSessionId, "recipientSessionId");
    return {
      sessionId: logical.logicalSessionId,
      providerSessionId: logical.legacySessionId,
      routingVersion: Number(logical.routingVersion ?? 0),
      bindingId: logical.activeBinding?.bindingId ?? null
    };
  }

  #insertMessage(channel, actor, input, timestamp, { target, showSentCard = true } = {}) {
    const senderSessionId = actor.owner.logicalSessionId;
    const recipientSessionId = peerSessionId(channel, senderSessionId);
    const inReplyToMessageId = optionalText(input.inReplyToMessageId);
    if (inReplyToMessageId) {
      const replyTarget = this.store.records.sessionChannel.channelForMessage(inReplyToMessageId);
      if (!replyTarget) {
        throw channelError("CHANNEL_REPLY_MESSAGE_NOT_FOUND", `Channel message ${inReplyToMessageId} was not found.`, 404);
      }
      if (replyTarget.channel_id !== channel.channelId) {
        throw channelError(
          "CHANNEL_REPLY_SCOPE_MISMATCH",
          "A Channel message may only reply to another message in the same Channel.",
          409
        );
      }
    }
    const messageId = `channel_message:${this.idFactory()}`;
    const deliveryId = `channel_delivery:${this.idFactory()}`;
    // Capture execution identity from the authenticated route, never caller metadata.
    const senderRoute = actor.executor;
    const senderOperation = this.store.getRunningAgentTaskForSession(senderRoute.legacySessionId);
    const senderTurnId = senderOperation?.targetTurnId ?? actor.session.external?.activeTurnId ?? null;
    const resourceContext = {
      sender: this.#resourceContext(actor.owner, actor.ownerSession),
      recipient: this.#resourceContext(target ?? this.#requireLogicalSession(recipientSessionId, "recipientSessionId"))
    };
    this.store.records.sessionChannel.insertMessage({
      messageId,
      channelId: channel.channelId,
      senderSessionId,
      recipientSessionId,
      messageKind: normalizeMessageKind(input.messageKind),
      deliveryIntent: normalizeDeliveryIntent(input.deliveryIntent),
      body: requiredText(input.body, "body"),
      inReplyToMessageId,
      resourceContextJson: JSON.stringify(resourceContext),
      idempotencyKey: requiredText(input.idempotencyKey, "idempotencyKey"),
      createdAt: timestamp
    });
    this.store.records.sessionChannel.attachSenderOperation(senderOperation?.operationId ?? null, senderTurnId, senderRoute.legacySessionId, senderRoute.activeBinding?.bindingId ?? null, messageId);
    this.store.records.sessionChannel.insertDelivery(deliveryId, messageId, recipientSessionId, timestamp, timestamp);
    if(normalizeDeliveryIntent(input.deliveryIntent)==="acknowledgement") {
      this.store.records.sessionChannel.markDelivered(timestamp, timestamp, deliveryId);
      this.store.records.sessionChannel.markAdopted(timestamp, timestamp, deliveryId);
      if(inReplyToMessageId) this.store.records.sessionChannel.markRead(timestamp, timestamp, channel.channelId, `mailbox:${inReplyToMessageId}`);
    }
    this.store.records.sessionChannel.updateChannelTime(timestamp, channel.channelId);
    const message = this.#presentMessage(this.store.records.sessionChannel.messageById(messageId));
    const delivery = this.getDelivery(deliveryId);
    const updated = { ...channel, updatedAt: timestamp };
    // Use the existing product-event outbox inside the message transaction.
    // A target-creation decision already has its own card.
    if (showSentCard) {
      this.emitEvent?.("SessionChannelMessageSent", {
        sessionId: senderSessionId, channel: updated, message, delivery, requestId: actor.requestId
      }, {
        eventId: `session-channel-message-sent:${messageId}`, sessionId: senderSessionId,
        source: { type: "session_channel", channelId: channel.channelId, messageId }
      });
    }
    return { channel: updated, message, delivery, idempotentReplay: false };
  }

  #resourceContext(logical, session = logical.legacySessionId && this.store.getSession(logical.legacySessionId)) {
    if (!session || session.deletedAt || session.archived || logical.archived || logical.deletedAt || session.superAgentRole === "request") {
      throw channelError("SESSION_UNAVAILABLE", `Session ${logical.logicalSessionId} is not a durable Channel endpoint.`, 409);
    }
    return {
      sessionId: logical.logicalSessionId,
      projectId: session?.projectId ?? null,
      workerSessionId: session?.workerSessionId ?? null,
      agentId: session?.agentId ?? this.collaborationCore.getAgentForSession(logical.logicalSessionId)?.agentId ?? null,
      repositoryId: logical.repositoryId ?? null,
      worktreeId: logical.activeWorkspaceId ?? null,
      routingVersion: Number(logical.routingVersion ?? 0)
    };
  }

  #requireChannelAccess(channelId, actorSessionId, action) {
    const channel = this.getChannel(channelId);
    if (!channel) throw channelError("CHANNEL_NOT_FOUND", `Channel ${channelId} was not found.`, 404);
    const actor = this.#requireLogicalSession(actorSessionId, "actorSessionId");
    requireAccess({session:{id:actor.logicalSessionId,projectId:actor.projectId}},action,channel,this.store);
    return channel;
  }

  #requireLogicalSession(sessionId, field) {
    const normalized = requiredText(sessionId, field);
    const logical = this.store.getLogicalSession(normalized)
      ?? this.store.getLogicalSessionByLegacySessionId(normalized);
    if (!logical) throw channelError("SESSION_NOT_FOUND", `Session ${normalized} was not found.`, 404);
    return logical;
  }

  #requireActiveLogicalSession(sessionId, field) {
    const logical = this.#requireLogicalSession(sessionId, field);
    this.#activeSession(logical);
    return logical;
  }

  #activeSession(logical) {
    const session = logical.legacySessionId ? this.store.getSession(logical.legacySessionId) : null;
    if (!session || session.deletedAt || session.archived || logical.archived || logical.activeBinding?.state !== "active") {
      throw channelError("SESSION_UNAVAILABLE", `Session ${logical.logicalSessionId} is not an active Channel endpoint.`, 409);
    }
    return session;
  }

  #presentChannel(row) {
    return {
      channelId: row.channel_id,
      sessionAId: row.session_a_id,
      sessionBId: row.session_b_id,
      status: row.channel_status ?? row.status,
      requestedBySessionId: row.requested_by_session_id,
      authorizedAt: row.authorized_at ?? null,
      revokedAt: row.revoked_at ?? null,
      revocationReason: row.revocation_reason ?? null,
      resourceVersion: Number(row.resource_version ?? 1),
      createdAt: row.created_at ?? null,
      updatedAt: row.updated_at ?? null
    };
  }

  #presentMessage(row) {
    return {
      messageId: row.message_id,
      channelId: row.channel_id,
      senderSessionId: row.sender_session_id,
      recipientSessionId: row.recipient_session_id,
      messageKind: row.message_kind,
      deliveryIntent: row.delivery_intent ?? "action_required",
      body: row.body,
      inReplyToMessageId: row.in_reply_to_message_id ?? null,
      resourceContext: parseJson(row.resource_context_json, {}),
      idempotencyKey: row.idempotency_key,
      createdAt: row.created_at
    };
  }

  #presentRequest(row) {
    const request = parseJson(row.request_json, {});
    if (!row.requested_recipient_session_id && row.status === "pending") request.title = channelTitle(request);
    return {
      requestId: row.request_id,
      channelId: row.channel_id ?? null,
      requestingSessionId: row.requesting_session_id,
      requestedRecipientSessionId: row.requested_recipient_session_id ?? null,
      request,
      status: row.status,
      idempotencyKey: row.idempotency_key,
      firstMessageId: row.first_message_id ?? null,
      failure: parseJson(row.failure_json, null),
      createdAt: row.created_at,
      resolvedAt: row.resolved_at ?? null
    };
  }
}

// A request can be retried on another executor. Concurrent requests may
// independently choose the same tool key.
function channelMessageKey(actor, key) {
  key = requiredText(key, "idempotencyKey");
  return actor.requestId ? JSON.stringify([actor.requestId, key]) : key;
}

function canonicalPair(first, second) {
  const left = requiredText(first, "firstSessionId");
  const right = requiredText(second, "secondSessionId");
  if (left === right) throw channelError("CHANNEL_SELF_TARGET_FORBIDDEN", "A Session cannot open a Channel to itself.");
  return left < right ? [left, right] : [right, left];
}

function peerSessionId(channel, senderSessionId) {
  if (senderSessionId === channel.sessionAId) return channel.sessionBId;
  if (senderSessionId === channel.sessionBId) return channel.sessionAId;
  throw channelError("CHANNEL_PARTICIPANT_REQUIRED", "The sender is not a Channel participant.", 403);
}

function normalizeMessageKind(value) {
  const kind = optionalText(value) ?? "message";
  if (!MESSAGE_KINDS.has(kind)) throw channelError("INVALID_MESSAGE_KIND", `Unsupported Channel message kind: ${kind}.`);
  return kind;
}

function channelTitle(input, recipientSessionId) {
  const title = optionalText(input.title);
  if (recipientSessionId) return title;
  const description = optionalText(input.summary) ?? optionalText(input.body) ?? "";
  const fromDescription = generatedEntityTitle(Array.from(description).slice(0, 32).join(""), "新任务");
  return title ? generatedEntityTitle(title.replace(/\p{Dash_Punctuation}/gu, "-"), fromDescription) : fromDescription;
}

function sameChannelRequest(existing, input, recipientSessionId) {
  const stored = existing.request ?? {};
  return existing.requestedRecipientSessionId === recipientSessionId
    && stored.body === requiredText(input.body, "body")
    && stored.messageKind === normalizeMessageKind(input.messageKind)
    && (stored.deliveryIntent ?? "action_required") === normalizeDeliveryIntent(input.deliveryIntent)
    && (stored.inReplyToMessageId ?? null) === optionalText(input.inReplyToMessageId)
    && (stored.targetProjectId ?? null) === optionalText(input.targetProjectId)
    && (stored.sessionAgentId ?? null) === optionalText(input.sessionAgentId)
    && (stored.workerSessionId ?? null) === optionalText(input.workerSessionId)
    && channelTitle(stored, recipientSessionId) === channelTitle(input, recipientSessionId)
    && (stored.summary ?? stored.body) === (optionalText(input.summary) ?? requiredText(input.body, "body"));
}

function presentDelivery(row) {
  return {
    deliveryId: row.delivery_id,
    messageId: row.message_id,
    recipientSessionId: row.recipient_session_id,
    status: row.status,
    attemptCount: Number(row.attempt_count ?? 0),
    nextAttemptAt: row.next_attempt_at ?? null,
    deliveredAt: row.delivered_at ?? null,
    targetTurnId: row.target_turn_id ?? null,
    lastError: row.last_error ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    batchId: row.batch_id ?? null,
    batchStatus: row.batch_status ?? null,
    executionStatus: row.execution_status ?? null,
    messageCount: Number(row.message_count ?? 0)
  };
}

function boundedLimit(value, fallback = 100) {
  const parsed = Number(value ?? fallback);
  if (!Number.isInteger(parsed) || parsed < 1) return fallback;
  return Math.min(parsed, 500);
}

function requiredText(value, field) {
  if (typeof value !== "string" || !value.trim()) throw channelError("INVALID_CHANNEL_INPUT", `${field} is required.`);
  return value.trim();
}

function optionalText(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function parseJson(value, fallback) {
  if (value == null) return fallback;
  if (typeof value !== "string") return value;
  try { return JSON.parse(value); } catch { return fallback; }
}

function channelError(code, message, statusCode = 400) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  return error;
}

function normalizeDeliveryIntent(value) {
  const intent = optionalText(value) ?? "action_required";
  if (!["action_required", "response_required", "notification", "acknowledgement"].includes(intent)) {
    throw channelError("INVALID_DELIVERY_INTENT", `Unsupported delivery intent: ${intent}.`);
  }
  return intent;
}
